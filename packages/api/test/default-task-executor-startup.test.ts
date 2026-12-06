import { existsSync, mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import type { Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Duplex } from "node:stream";
import { expect, it, vi } from "vitest";
import type * as Ant from "@codant/core/ant";
import { AntRegistry } from "@codant/core/ant";
import { BusStorageError } from "@codant/core/bus";
import { CommandRuleStore } from "@codant/core/command-rules";
import type * as Platform from "@codant/core/platform";
import { acceptConnection } from "../src/connection.js";
import { createDefaultSwarm } from "../src/default-swarm.js";
import { DefaultSwarmOwner } from "../src/default-swarm-owner.js";
import {
  type TaskEvidenceResponse,
  taskEvidenceResponseSchema,
} from "../src/scheduler-protocol.js";
import { ScoutRuntime } from "../src/scout.js";
import { SessionQueueRuntime } from "../src/session-queue-runtime.js";

const io = vi.hoisted(() => ({
  denied: vi.fn((): never => {
    throw new Error("Unexpected external startup-fixture IO");
  }),
  workerConstruction: vi.fn<() => void>(),
  artifactDataRoot: undefined as string | undefined,
}));
vi.mock("../../core/dist/platform.js", async (original) => {
  const { windowsFixtureArtifactPlatform } =
    await import("./default-executor-artifact-platform.js");
  return windowsFixtureArtifactPlatform(
    await original<typeof Platform>(),
    () => io.artifactDataRoot,
  );
});
vi.mock("node:child_process", () => ({
  spawn: io.denied,
  spawnSync: io.denied,
  exec: io.denied,
  execSync: io.denied,
  execFile: io.denied,
  execFileSync: io.denied,
  fork: io.denied,
}));
vi.mock("@codant/core/ant", async (original) => {
  const ant = await original<typeof Ant>();
  return {
    ...ant,
    WorkerAnt: class extends ant.WorkerAnt {
      constructor(...args: ConstructorParameters<typeof ant.WorkerAnt>) {
        io.workerConstruction();
        super(...args);
      }
    },
  };
});

type Phase = "registry" | "worker" | "journal";
type Frame = { id?: string; error?: { code: number; message: string }; result?: unknown };
function peer(swarm: Awaited<ReturnType<typeof createDefaultSwarm>>["swarm"]) {
  const frames = new Map<string, Frame>();
  const socket = new Duplex({
    read() {},
    write(chunk: Buffer, _enc, done) {
      const frame = JSON.parse(chunk.toString("utf8")) as Frame;
      if (frame.id !== undefined) frames.set(frame.id, frame);
      done();
    },
  });
  acceptConnection(socket as Socket, "default-executor-fixture", swarm);
  const request = async (id: string, method: string, params: unknown) => {
    socket.push(Buffer.from(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n"));
    return vi.waitFor(
      () => {
        const frame = frames.get(id);
        if (frame === undefined) throw new Error(`Missing response for ${method}`);
        expect(frame.error).toBeUndefined();
        return frame.result;
      },
      { timeout: 4_000 },
    );
  };
  return { socket, request };
}

function startupFact(text: string): { source?: string; error?: string } {
  try {
    return JSON.parse(text) as { source?: string; error?: string };
  } catch {
    return {};
  }
}

// Only user-owned fixture files and one controlled SQLite trigger are created.
// Registry and worker faults happen at the original boundary; sockets/model/network never leave the fixture.
it.each<Phase>(["registry", "worker", "journal"])(
  "default executor preserves original startup ownership: %s",
  async (phase) => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "codant-default-executor-startup-")));
    const data = join(root, "data"),
      workspace = join(root, "workspace"),
      config = join(root, "config.toml");
    mkdirSync(data);
    mkdirSync(workspace);
    writeFileSync(
      config,
      [
        'default_model="fixture"',
        "[providers.fixture]",
        'type="openai-chat-completions"',
        'base_url="http://127.0.0.1:11434/v1"',
        'auth="none"',
        "request_max_retries=0",
        "[models.fixture]",
        'provider="fixture"',
        'model="fixture"',
        "context_window=32768",
        "[scheduler]",
        "enabled=false",
        "[web_search]",
        "enabled=false",
        'mode="off"',
      ].join("\n"),
      { flag: "wx" },
    );
    const dbPath = join(data, "task-state.sqlite");
    vi.stubEnv("CODANT_CONFIG_FILE", config);
    vi.stubEnv("CODANT_DATA_DIR", data);
    vi.stubEnv("CODANT_AUTH_FILE", join(root, "no-auth.toml"));
    vi.stubEnv("CODANT_MEMORY", "off");
    vi.stubGlobal("fetch", io.denied);
    io.denied.mockClear();
    io.workerConstruction.mockReset();
    io.artifactDataRoot = data;
    if (process.platform === "win32") {
      // Unrelated native stores require an installed broker. Keep their fixture owners local.
      vi.spyOn(CommandRuleStore, "open").mockImplementation(async (path, _retain, check) => {
        expect(path).toBe(join(data, "permissions", "command-rules.sqlite"));
        check();
        return new CommandRuleStore(":memory:");
      });
      vi.spyOn(SessionQueueRuntime.prototype, "open").mockResolvedValue(undefined);
    }
    let sockets: ReturnType<typeof peer> | undefined;
    let factory: Awaited<ReturnType<typeof createDefaultSwarm>> | undefined;
    const owners = vi.spyOn(DefaultSwarmOwner.prototype, "close").mock
      .contexts as DefaultSwarmOwner[];
    const reason = `Controlled ${phase} startup failure`;
    const startupFailure = new Error(
      phase === "registry" ? reason + "x".repeat(800) + "OMITTED_FIXTURE_TAIL" : reason,
    );
    const fatal = vi.fn();
    try {
      factory = await createDefaultSwarm(data, fatal);
      const swarm = factory.swarm,
        bus = swarm.bus,
        runtime = swarm.scoutRuntime;
      if (!(runtime instanceof ScoutRuntime)) throw new Error("Default executor runtime absent");
      const title = `Original accepted work (${phase})`;
      const claim = vi.spyOn(bus, "claim"),
        fail = vi.spyOn(bus, "fail"),
        cancel = vi.spyOn(bus, "cancel");
      const append = vi.spyOn(bus, "appendEvidence");
      let workerLease: ReturnType<typeof bus.executionSnapshot>["lease"];
      if (phase === "worker") {
        io.workerConstruction.mockImplementation(() => {
          const card = bus.state().tasks.find((candidate) => candidate.title === title);
          if (card === undefined) throw new Error("Worker has no original accepted card");
          workerLease = bus.executionSnapshot(card.id).lease;
          throw startupFailure;
        });
      } else {
        const register = AntRegistry.prototype.register;
        vi.spyOn(AntRegistry.prototype, "register").mockImplementation(function (
          this: AntRegistry,
          ...args
        ) {
          if (args[0] === "worker") throw startupFailure;
          return register.apply(this, args);
        });
      }
      if (phase === "journal") {
        const db = new DatabaseSync(dbPath);
        try {
          db.exec(`CREATE TRIGGER reject_startup_evidence BEFORE INSERT ON journal
          WHEN NEW.command = 'task.appendEvidence'
          BEGIN SELECT RAISE(ABORT, 'Original startup SQLite append denied'); END;`);
        } finally {
          db.close();
        }
      }

      sockets = peer(swarm);
      await sockets.request("init", "daemon/initialize", { protocolVersion: "0.13" });
      const accepted = (await sockets.request("submit", "task/submit", {
        title,
        cwd: workspace,
        real: true,
        deliverable: "answer",
      })) as { taskId: string; rootTaskId: string };
      const { taskId } = accepted;
      expect(taskId).toMatch(/^[a-f0-9-]{36}$/u);
      expect(accepted.rootTaskId).toBe(taskId);
      if (phase === "journal") {
        await vi.waitFor(() => expect(fatal).toHaveBeenCalledOnce());
        expect(fatal.mock.calls[0]?.[0]).toBeInstanceOf(BusStorageError);
        await expect(runtime.drain()).rejects.toBeInstanceOf(Error);
        await expect(factory.close()).rejects.toBeInstanceOf(Error);
        expect(factory.resourcesConfirmed).toBe(false);
        expect(runtime.hasActiveWork()).toBe(true);
        expect(owners[0]?.taskStore?.isOpen).toBe(true);
        expect(claim.mock.calls.filter(([id]) => id === taskId)).toHaveLength(0);
        expect(cancel.mock.calls.filter(([id]) => id === taskId)).toHaveLength(0);
        expect(fail.mock.calls.filter(([id]) => id === taskId)).toHaveLength(0);
        expect(append.mock.calls.filter(([id]) => id === taskId)).toHaveLength(1);
        const db = new DatabaseSync(dbPath, { readOnly: true });
        try {
          const card = db.prepare("SELECT payload FROM tasks WHERE id=?").get(taskId);
          const state: unknown = JSON.parse(String(card?.payload));
          expect(state).toMatchObject({ id: taskId, status: "pending" });
          expect(
            db
              .prepare("SELECT COUNT(*) AS count FROM journal WHERE command='task.appendEvidence'")
              .get(),
          ).toEqual({ count: 0 });
        } finally {
          db.close();
        }
      } else {
        const inWorker = phase === "worker";
        const status = inWorker ? "failed" : "cancelled";
        await vi.waitFor(() => expect(bus.taskGet(taskId).task.status).toBe(status));
        expect(await sockets.request("inspect", "task/inspect", { taskId })).toMatchObject({
          status: "found",
          task: { id: taskId, rootTaskId: taskId, status },
        });
        const confirmed: Extract<TaskEvidenceResponse, { status: "found" }>["data"] = [];
        let cursor: string | undefined;
        for (let page = 0; page < 30; page++) {
          const queried = taskEvidenceResponseSchema.parse(
            await sockets.request(`evidence-${page}`, "task/evidence", {
              taskId,
              limit: 5,
              ...(cursor === undefined ? {} : { cursor }),
            }),
          );
          expect(queried).toMatchObject({ status: "found", taskId, rootId: taskId });
          if (queried.status !== "found") throw new Error("Original evidence query is unavailable");
          confirmed.push(...queried.data.filter((row) => row.source === "appendEvidence"));
          cursor = queried.nextCursor;
          if (cursor === undefined) break;
        }
        expect(cursor).toBeUndefined();
        const facts = confirmed.filter(
          (row) => startupFact(row.text).source === "task-startup-failure",
        );
        expect(facts).toHaveLength(1);
        const [record] = facts;
        expect(record).toMatchObject({
          ownerTaskId: taskId,
          observedGeneration: inWorker ? 1 : 0,
          complete: true,
          fragmentComplete: true,
        });
        const fact = startupFact(record?.text ?? "");
        expect(fact).toMatchObject({
          taskId,
          rootTaskId: taskId,
          workspaceRoot: workspace,
          errorTruncated: !inWorker,
        });
        expect(fact.error).toContain(reason);
        expect(fact.error).not.toContain("OMITTED_FIXTURE_TAIL");
        expect(
          confirmed.some(
            (row) => row.text.includes(`任务完整ID：${taskId}`) && row.text.includes(dbPath),
          ),
        ).toBe(true);
        if (inWorker) {
          expect(io.workerConstruction).toHaveBeenCalledOnce();
          expect(workerLease).toMatchObject({ generation: 1 });
          expect(fact).toMatchObject({
            agentId: workerLease?.agentId,
            generation: workerLease?.generation,
          });
          expect(claim.mock.calls.filter(([id]) => id === taskId)).toHaveLength(1);
          expect(fail).toHaveBeenCalledWith(
            taskId,
            workerLease?.agentId,
            workerLease?.generation,
            expect.stringContaining(reason),
          );
          expect(cancel.mock.calls.filter(([id]) => id === taskId)).toHaveLength(0);
        } else {
          expect(io.workerConstruction).not.toHaveBeenCalled();
          expect(bus.taskGet(taskId).lease).toBeUndefined();
          expect(claim.mock.calls.filter(([id]) => id === taskId)).toHaveLength(0);
          expect(fail.mock.calls.filter(([id]) => id === taskId)).toHaveLength(0);
          expect(cancel).toHaveBeenCalledWith(taskId, expect.stringContaining(reason));
        }
        expect(fatal).not.toHaveBeenCalled();
      }
      expect(existsSync(join(data, "task-history", `${taskId}.jsonl`))).toBe(false);
    } finally {
      try {
        sockets?.socket.destroy();
        if (factory !== undefined) {
          if (phase === "journal" && fatal.mock.calls.length === 1) {
            await expect(factory.close()).rejects.toBeInstanceOf(Error);
            // Dispose the fixture's original physical stores only after checking the retained receipt.
            // This does not certify the intentionally unconfirmed business owner or complete its task.
            const owner = owners[0];
            await owner?.inputQueue?.close();
            owner?.jobQueue?.close();
            owner?.compactionAudit?.close();
            owner?.memory?.close();
            owner?.taskStore?.close();
            owner?.commandRules?.close();
          } else {
            await factory.close();
            expect(factory.resourcesConfirmed).toBe(true);
            expect(owners[0]?.taskStore?.isOpen).toBe(false);
          }
        }
        expect(io.denied).not.toHaveBeenCalled();
      } finally {
        io.workerConstruction.mockReset();
        io.artifactDataRoot = undefined;
        vi.restoreAllMocks();
        vi.unstubAllGlobals();
        vi.unstubAllEnvs();
      }
    }
  },
);
