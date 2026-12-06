/** DDD22 S7: actual current Root/Hook/client routing through a bounded RAM wire peer. */
import type { EventEmitter } from "node:events";
import { mkdtemp, writeFile } from "node:fs/promises";
import type * as Net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import stringWidth from "string-width";
import * as Protocol from "@codant/api/protocol";
import type * as ApiClient from "@codant/api/client";
import { LocalClipboard } from "@codant/api/local-clipboard";
import type * as RootInput from "../../src/tui/root-input.js";
import { runTui } from "../../src/tui/session.js";
import { fakeStdin, GateTarget } from "./streams.js";
import type { RawRecorder } from "./streams.js";

type Request = { id: string; method: string; params: Record<string, unknown> };
type Socket = EventEmitter & { readonly destroyed: boolean };
interface FinitePeer {
  state: {
    requests: Request[];
    responses: { id: string; result?: unknown; error?: unknown }[];
    errors: unknown[];
    held: Map<unknown, unknown>;
    plans: Map<string, unknown[]>;
  };
  connect(endpoint: string): Socket;
  plan(method: string, reply: (request: Request) => unknown): void;
  close(success: boolean): void;
}
const observed = vi.hoisted(() => ({
  input: undefined as Parameters<typeof RootInput.useRootInput>[0] | undefined,
  peer: undefined as FinitePeer | undefined,
  closes: [] as { socket: Socket; original: Promise<undefined>; closed: boolean }[],
  probes: [] as Promise<{ instanceId: string }>[],
  failures: [] as unknown[],
  deny: (): never => {
    const error = new Error("External skill-command fixture IO or process control forbidden");
    observed.failures.push(error);
    throw error;
  },
}));
vi.mock("node:child_process", () => ({
  spawn: observed.deny,
  spawnSync: observed.deny,
  exec: observed.deny,
  execSync: observed.deny,
  execFile: observed.deny,
  execFileSync: observed.deny,
  fork: observed.deny,
}));
vi.mock("node:net", async (original) => ({
  ...(await original<typeof Net>()),
  connect: observed.deny,
  createServer: observed.deny,
  createConnection: (endpoint: unknown) => {
    if (endpoint !== "finite-skill-endpoint" || !observed.peer) return observed.deny();
    const socket = observed.peer.connect(endpoint);
    const state = { socket, closed: false };
    const original = new Promise<undefined>((resolve) => {
      socket.once("close", () => {
        state.closed = true;
        resolve(undefined);
      });
    });
    socket.on("error", (reason: unknown) => observed.failures.push(reason));
    observed.closes.push(Object.assign(state, { original }));
    return socket;
  },
}));
vi.mock("@codant/api/client", async (original) => ({
  ...(await original<typeof ApiClient>()),
  daemonEndpoint: () => "finite-skill-endpoint",
  // The health probe is a separate RAM port, not a negotiated daemon connection.
  pingDaemon: () => {
    const original = Promise.resolve({ instanceId: "fixture-daemon" });
    observed.probes.push(original);
    void original.catch((reason: unknown) => observed.failures.push(reason));
    return original;
  },
}));
vi.mock("../../src/daemon-spawn.js", () => ({ ensureDaemon: observed.deny }));
vi.mock("../../src/tui/root-input.js", async (original) => {
  const actual = await original<typeof RootInput>();
  return {
    ...actual,
    useRootInput: (...args: Parameters<typeof actual.useRootInput>) => {
      observed.input = args[0];
      return actual.useRootInput(...args);
    },
  };
});

describe("W-K7 /skill 命令族", () => {
  it("真实 Root 路由完整词、多行指令与用法提示；有限 IPC，无 daemon 或模型", async () => {
    // Only the pure finite peer is reused; the sealed S6 loader/profile is not loaded.
    const { finiteSkillTuiPeer } = (await import(
      new URL("../../../../scripts/test/fixtures/skills-management-root-ports.mjs", import.meta.url)
        .href
    )) as { finiteSkillTuiPeer(protocol: typeof Protocol): FinitePeer };
    const peer = finiteSkillTuiPeer(Protocol);
    observed.peer = peer;
    const root = await mkdtemp(
      join(process.env.CODANT_ACCEPTANCE_FIXTURE ?? tmpdir(), "c22skills-"),
    );
    for (const name of ["TEMP", "TMP", "USERPROFILE", "CODANT_DATA_DIR"]) vi.stubEnv(name, root);
    vi.stubEnv("CODANT_CONFIG_FILE", join(root, "config.toml"));
    vi.stubEnv("CODANT_AUTH_FILE", join(root, "auth.toml"));
    vi.stubEnv("NO_COLOR", "1");
    vi.stubGlobal("fetch", observed.deny);
    vi.spyOn(process, "cwd").mockReturnValue(root);
    vi.spyOn(process, "kill").mockImplementation(observed.deny);
    vi.spyOn(process, "exit").mockImplementation(observed.deny);
    vi.spyOn(LocalClipboard.prototype, "copy").mockImplementation(observed.deny);
    const target = new GateTarget(120, 36);
    const input = fakeStdin() as ReturnType<typeof fakeStdin> & { readonly recorder: RawRecorder };
    const closes = [input, target].map((stream) => {
      const state = { stream, closed: false };
      const original = new Promise<undefined>((resolve) => {
        stream.once("close", () => {
          state.closed = true;
          resolve(undefined);
        });
      });
      stream.on("error", (reason: unknown) => observed.failures.push(reason));
      return Object.assign(state, { original });
    });
    peer.plan("mode/set", (request) => ({ result: { ok: true, mode: request.params.mode } }));
    const running = runTui({ animation: false, ascii: false, mode: "confirm" }, "0.0.1", {
      stdin: input,
      stdout: target as unknown as NodeJS.WriteStream,
      cwd: () => root,
    });
    const run = { settled: false, rejected: false, reason: undefined as unknown };
    void running.then(
      () => {
        run.settled = true;
      },
      (reason: unknown) => {
        run.settled = true;
        run.rejected = true;
        run.reason = reason;
      },
    );
    const draft = (): string => observed.input?.composerRef.current.text ?? "";
    const screen = (): string =>
      observed.input?.modelRef.current?.lines
        .map((line) => line.map((seg) => seg.text).join(""))
        .join("\n") ?? "";
    const sends = (): Request[] =>
      peer.state.requests.filter((request) => request.method === "session/send");
    const wait = async (predicate: () => boolean): Promise<void> => {
      await vi.waitFor(
        () => {
          if (observed.failures.length) throw observed.failures[0];
          if (peer.state.errors.length) throw peer.state.errors[0];
          if (run.settled)
            throw new Error("Original runTui ended before skill assertions", { cause: run });
          expect(
            predicate(),
            "等待未完成；已见请求：" +
              peer.state.requests.map((request) => request.method).join(","),
          ).toBe(true);
        },
        { timeout: 4000, interval: 20 },
      );
    };
    const command = async (text: string): Promise<void> => {
      input.write("\x1b[200~" + text + "\x1b[201~");
      await wait(() => draft() === text);
      input.write("\r");
    };
    const diagnostics: string[] = [];
    let failed = false;
    let primary: unknown;
    try {
      await wait(
        () =>
          observed.input?.daemonHook.state.sessionId !== undefined &&
          !observed.input.daemonHook.state.busy,
      );
      const initialized = peer.state.requests.find(
        (request) =>
          request.method === "daemon/initialize" && request.params.protocolVersion === "0.7",
      );
      expect(initialized).toBeDefined();
      const response = peer.state.responses.find((entry) => entry.id === initialized?.id);
      expect(Protocol.initializeV7ResponseSchema.parse(response?.result).capabilities).toEqual([
        ...Protocol.SKILLS_CAPABILITIES,
      ]);
      const approval = peer.state.requests.find(
        (request) => request.method === "approval/subscribe",
      );
      expect(approval?.params).toEqual({});
      expect(peer.state.responses.find((entry) => entry.id === approval?.id)?.error).toEqual({
        code: -32601,
        message: "Method not found",
      });
      const routes = [
        ["release-flow 走一遍", "$release-flow 走一遍"],
        ["create 发布技能\n保留  完整末行", "$skill-creator 发布技能\n保留  完整末行"],
        ["install owner/repo/skills/foo", "$skill-installer owner/repo/skills/foo"],
        ["create-release 指令", "$create-release 指令"],
        ["installer 指令", "$installer 指令"],
      ] as const;
      for (const [index, [text, expected]] of routes.entries()) {
        peer.plan("session/send", (request) => {
          // This is the actual wire response boundary, before any accepted feedback can clear it.
          expect(draft()).toBe("/skill " + text);
          expect(request.params.text).toBe(expected);
          expect(request.params.sessionId).toBe("fixture-session");
          expect(request.params.submissionId).toEqual(expect.any(String));
          return {
            result: {
              status: "completed",
              reply: "finite command complete",
              receipt: {
                version: 1,
                status: "accepted",
                sessionId: request.params.sessionId,
                submissionId: request.params.submissionId,
                taskId: "s7-task-" + index,
                rootTaskId: "s7-task-" + index,
                createdAt: 1000 + index,
              },
            },
          };
        });
        await command("/skill " + text);
        await wait(
          () =>
            sends().length === index + 1 &&
            !observed.input?.daemonHook.state.busy &&
            draft() === "",
        );
        expect(sends()).toHaveLength(index + 1);
        expect(sends()[index]?.params.text).toBe(expected);
        expect(draft()).toBe("");
      }
      await command("/skill");
      await wait(() => screen().includes("用法：/skill") && target.bytes.includes("用法：/skill"));
      expect(sends()).toHaveLength(routes.length);
      expect(draft()).toBe("/skill");
      const frame = screen();
      for (const phrase of ["用法：/skill", "完整多行指令", "create", "install"])
        expect(frame).toContain(phrase);
      expect(frame.split("\n").length).toBeLessThanOrEqual(35);
      for (const line of frame.split("\n")) expect(stringWidth(line)).toBeLessThanOrEqual(119);
      expect(Buffer.byteLength(frame)).toBeLessThanOrEqual(65536);
      expect(target.byteLength).toBeLessThanOrEqual(512 * 1024);
      await writeFile(join(root, "usage-frame.txt"), frame + "\n", { flag: "wx" });
      await writeFile(join(root, "usage-output.bin"), Buffer.concat(target.chunks), { flag: "wx" });
      diagnostics.push("wx frames: " + root);
      expect(diagnostics).toHaveLength(1);
      expect(diagnostics[0]).toContain("wx frames:");
      expect(peer.state.errors).toEqual([]);
      expect(peer.state.held.size).toBe(0);
      expect([...peer.state.plans].filter(([, plans]) => plans.length > 0)).toEqual([]);
    } catch (cause) {
      failed = true;
      primary = cause;
    }
    try {
      // This fixture owns stdin: even a business assertion failure gets one real EOF.
      input.end();
      expect(await running).toBe(0);
      await Promise.all(observed.probes);
      expect(run.rejected).toBe(false);
      expect(input.recorder.rawModeCalls.at(-1)).toBe(false);
      for (const close of observed.closes) {
        await close.original;
        expect(close.closed).toBe(true);
        expect(close.socket.destroyed).toBe(true);
      }
      expect(observed.failures).toEqual([]);
      input.destroy();
      target.destroy();
      for (const close of closes) {
        await close.original;
        expect(close.closed).toBe(true);
        expect(close.stream.closed).toBe(true);
      }
      peer.close(!failed);
    } catch (cause) {
      // Unknown work keeps its original graph and cause; do not replay cleanup or release gates.
      throw new AggregateError(
        [...(failed ? [primary] : []), cause, ...observed.failures, ...peer.state.errors],
        "Original skill-command fixture retained",
        {
          cause: {
            root,
            running,
            run,
            peer,
            input,
            target,
            closes,
            sockets: observed.closes,
            probes: observed.probes,
          },
        },
      );
    }
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    if (failed) throw primary;
  });
});
