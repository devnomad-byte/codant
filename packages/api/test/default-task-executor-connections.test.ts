import { mkdir, mkdtemp, readdir, readFile, realpath, writeFile } from "node:fs/promises";
import type { Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Duplex } from "node:stream";
import { AntRegistry } from "@codant/core/ant";
import type { ApprovalDecision } from "@codant/core/ant";
import { CommandRuleStore } from "@codant/core/command-rules";
import type * as Platform from "@codant/core/platform";
import { expect, it, vi } from "vitest";

import { acceptConnection } from "../src/connection.js";
import type { SwarmDeps } from "../src/connection.js";
import { createDefaultSwarm } from "../src/default-swarm.js";
import { ScoutRuntime } from "../src/scout.js";
import { SessionQueueRuntime } from "../src/session-queue-runtime.js";

const deny = vi.hoisted(() =>
  vi.fn((): never => {
    throw new Error("External commands are forbidden in the executor connection fixture");
  }),
);
const fixture = vi.hoisted(() => ({ dataRoot: undefined as string | undefined }));
vi.mock("../../core/dist/platform.js", async (original) => {
  const { windowsFixtureArtifactPlatform } =
    await import("./default-executor-artifact-platform.js");
  return windowsFixtureArtifactPlatform(await original<typeof Platform>(), () => fixture.dataRoot);
});
vi.mock("node:child_process", () => ({
  spawn: deny,
  spawnSync: deny,
  exec: deny,
  execSync: deny,
  execFile: deny,
  execFileSync: deny,
  fork: deny,
}));

interface Frame {
  id?: string;
  method?: string;
  error?: { code: number; message: string };
  params?: { approvalId?: string };
  result?: unknown;
}

const poll = { timeout: 6_000, interval: 25 };

function connection(swarm: SwarmDeps) {
  const frames: Frame[] = [];
  const socket = new Duplex({
    read() {},
    write(chunk: Buffer, _encoding, done) {
      frames.push(JSON.parse(chunk.toString("utf8")) as Frame);
      done();
    },
  });
  const closed = new Promise<void>((done) => socket.once("close", done));
  acceptConnection(socket as Socket, "fixture-daemon", swarm);
  let sequence = 0;
  const request = (method: string, params: unknown = {}) => {
    const id = String(++sequence);
    socket.push(Buffer.from(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n"));
    return id;
  };
  const call = async (method: string, params: unknown = {}) => {
    const id = request(method, params);
    await vi.waitFor(() => expect(frames.some((frame) => frame.id === id)).toBe(true), poll);
    const response = frames.find((frame) => frame.id === id);
    if (!response) throw new Error(`Missing response for ${method}`);
    return response;
  };
  return {
    call,
    request,
    approvals: () => frames.filter((frame) => frame.method === "approval/request"),
    close: () => {
      socket.destroy();
      return closed;
    },
  };
}

const fixtureConfig = [
  'default_model = "fixture"',
  "[providers.fixture]",
  'type = "openai-chat-completions"',
  'base_url = "http://fixture.invalid/v1"',
  'auth = "none"',
  "request_max_retries = 0",
  "[providers.second]",
  'type = "openai-chat-completions"',
  'base_url = "http://second.invalid/v1"',
  'auth = "none"',
  "request_max_retries = 0",
  "[models.fixture]",
  'provider = "fixture"',
  'model = "fixture"',
  "context_window = 128000",
  "[models.second]",
  'provider = "second"',
  'model = "second"',
  "context_window = 128000",
].join("\n");

it("DDD20 default executor binds each accepted task and approval to the initiating connection", async () => {
  const root = await realpath(
    await mkdtemp(join(process.env.CODANT_ACCEPTANCE_FIXTURE ?? tmpdir(), "executor-owner-")),
  );
  const workspace = join(root, "workspace"),
    secondWorkspace = join(root, "second-workspace"),
    invalidProject = join(root, "invalid-project"),
    notDirectory = join(workspace, "fixture.txt"),
    config = join(root, "config.toml");
  await mkdir(workspace);
  await mkdir(secondWorkspace);
  await mkdir(invalidProject);
  await writeFile(notDirectory, "Original inert data\n", { flag: "wx" });
  await writeFile(join(invalidProject, "codant.toml"), '[castes]\nworker = "unknown-alias"\n', {
    flag: "wx",
  });
  // Use a second configured origin so independent cold capacity groups can each admit one original request.
  await writeFile(join(secondWorkspace, "codant.toml"), '[castes]\nworker = "second"\n', {
    flag: "wx",
  });
  await writeFile(config, fixtureConfig, { flag: "wx" });

  const gates = [Promise.withResolvers<undefined>(), Promise.withResolvers<undefined>()];
  const closeDuringBind = Promise.withResolvers<undefined>();
  const approvals = new Map<string, ApprovalDecision>();
  const connections: ReturnType<typeof connection>[] = [];
  const placeholders: string[] = [];
  let registry: AntRegistry | undefined;
  let runtime: ScoutRuntime | undefined;
  let original: Awaited<ReturnType<typeof createDefaultSwarm>> | undefined;
  const fetchFixture = vi.fn<typeof fetch>(async (url, init) => {
    expect(init?.method).toBe("POST");
    const body = init?.body;
    if (typeof body !== "string") throw new Error("Missing fixture model request body");
    const request = JSON.parse(body) as { stream?: boolean };
    const index = body.includes("Fixture task A") ? 0 : body.includes("Fixture task B") ? 1 : -1;
    if (index < 0 || runtime === undefined || gates[index] === undefined)
      throw new Error("Unowned model request");
    expect(String(url)).toBe(
      `http://${index === 0 ? "fixture" : "second"}.invalid/v1/chat/completions`,
    );
    const approvalId = `fixture-approval-${index}`;
    // Enter the production approval service in the actual task's async owner. No tool is dispatched.
    const decision = await runtime.requestApproval({
      approvalId,
      path: index === 0 ? workspace : secondWorkspace,
      tool: "fixture-observation",
    });
    approvals.set(approvalId, decision);
    await gates[index].promise;
    const content = `ORIGINAL_ANSWER_${index}`;
    const usage = { prompt_tokens: 256, completion_tokens: 16 };
    if (request.stream !== true)
      return Response.json({
        usage,
        choices: [{ index: 0, message: { role: "assistant", content }, finish_reason: "stop" }],
      });
    const event = { usage, choices: [{ index: 0, delta: { content }, finish_reason: "stop" }] };
    return new Response(`data: ${JSON.stringify(event)}\n\ndata: [DONE]\n\n`, {
      headers: { "content-type": "text/event-stream" },
    });
  });

  vi.stubEnv("CODANT_DATA_DIR", root);
  vi.stubEnv("CODANT_CONFIG_FILE", config);
  vi.stubEnv("CODANT_AUTH_FILE", join(root, "no-auth.toml"));
  vi.stubEnv("CODANT_MEMORY", "off");
  vi.stubGlobal("fetch", fetchFixture);
  deny.mockClear();
  try {
    fixture.dataRoot = root;
    const wallNow = Date.now.bind(Date);
    const monotonicNow = performance.now.bind(performance);
    let startupElapsed = 0;
    vi.spyOn(Date, "now").mockImplementation(() => wallNow() + startupElapsed);
    vi.spyOn(performance, "now").mockImplementation(() => monotonicNow() + startupElapsed);
    if (process.platform === "win32") {
      // Keep native storage provisioning outside this fixture. Approval ownership and the task journal stay real.
      vi.spyOn(CommandRuleStore, "open").mockImplementation(
        async (path, _retain, assertCurrent) => {
          expect(path).toBe(join(root, "permissions", "command-rules.sqlite"));
          assertCurrent();
          return new CommandRuleStore(":memory:");
        },
      );
      vi.spyOn(SessionQueueRuntime.prototype, "open").mockResolvedValue(undefined);
    }
    const capacity = vi.spyOn(AntRegistry.prototype, "capacityOf");
    original = await createDefaultSwarm(root);
    const swarm = original.swarm;
    const startupUntil = swarm.modelClient.capacitySnapshot().startupUntilMonoMs;
    if (startupUntil === null) throw new Error("Default model startup protection did not open");
    // Advance both test clocks over model-capacity startup without bypassing admission or timers.
    startupElapsed = Math.ceil(startupUntil - monotonicNow()) + 1;
    if (!(swarm.scoutRuntime instanceof ScoutRuntime)) throw new Error("Default owners missing");
    runtime = swarm.scoutRuntime;
    const submissions = vi.spyOn(swarm.bus, "submit");
    const claims = vi.spyOn(swarm.bus, "claim");
    const first = connection(swarm),
      second = connection(swarm);
    connections.push(first, second);
    for (const client of connections) {
      expect(
        (await client.call("daemon/initialize", { protocolVersion: "0.13" })).result,
      ).toMatchObject({
        instanceId: "fixture-daemon",
        protocolVersion: "0.13",
      });
      expect((await client.call("approval/subscribe")).result).toEqual({ subscribed: true });
    }
    const submit = (client: typeof first, title: string, cwd = workspace) =>
      client.call("task/submit", { title, real: true, cwd, deliverable: "answer" });
    expect((await submit(first, "Invalid model", invalidProject)).error?.message).toMatch(
      /unknown-alias/u,
    );
    expect((await submit(first, "Invalid cwd", notDirectory)).error?.message).toMatch(/不是目录/u);
    await writeFile(config, fixtureConfig + "\n[web_search]\nenabled=true\n");
    expect((await submit(first, "Unsupported search")).error?.message).toMatch(/web_search/u);
    await writeFile(config, fixtureConfig);
    expect(submissions).not.toHaveBeenCalled();
    expect(fetchFixture).not.toHaveBeenCalled();
    registry = capacity.mock.contexts[0] as AntRegistry | undefined;
    if (registry === undefined) throw new Error("Default registry was not consulted");

    const accepted = async (client: typeof first, title: string, cwd: string) => {
      const response = await submit(client, title, cwd);
      expect(response.error).toBeUndefined();
      const receipt = response.result as { taskId: string; rootTaskId: string };
      expect(receipt.taskId).toMatch(/^[0-9a-f-]{36}$/u);
      expect(receipt.rootTaskId).toBe(receipt.taskId);
      expect((await client.call("task/inspect", { taskId: receipt.taskId })).result).toMatchObject({
        status: "found",
        task: { id: receipt.taskId, rootTaskId: receipt.taskId },
      });
      return receipt.taskId;
    };
    const a = await accepted(first, "Fixture task A", workspace);
    await vi.waitFor(() => expect(first.approvals()).toHaveLength(1), poll);
    expect(second.approvals()).toHaveLength(0);
    const idA = "fixture-approval-0",
      idB = "fixture-approval-1";
    expect(first.approvals()[0]?.params?.approvalId).toBe(idA);
    expect(
      (await second.call("approval/respond", { approvalId: idA, decision: "approved" })).error,
    ).toBeDefined();
    expect(approvals.size).toBe(0);

    const b = await accepted(second, "Fixture task B", secondWorkspace);
    expect(b).not.toBe(a);
    await vi.waitFor(() => expect(second.approvals()).toHaveLength(1), poll);
    expect(second.approvals()[0]?.params?.approvalId).toBe(idB);
    expect(first.approvals()).toHaveLength(1);
    while (registry.capacityOf("worker").slotsFree)
      placeholders.push(registry.register("worker").id);
    expect((await submit(second, "Capacity refused")).error?.message).toMatch(/容量不足/u);
    expect(submissions).toHaveBeenCalledTimes(2);
    expect(fetchFixture).toHaveBeenCalledTimes(2);

    expect(
      (await second.call("approval/respond", { approvalId: idB, decision: "approved" })).result,
    ).toEqual({ ok: true });
    await first.close();
    await vi.waitFor(
      () =>
        expect(approvals).toEqual(
          new Map([
            [idB, "approved"],
            [idA, "abort"],
          ]),
        ),
      poll,
    );
    for (const gate of gates) gate.resolve(undefined);
    for (const [index, taskId] of [a, b].entries()) {
      await vi.waitFor(() => {
        const record = swarm.bus.taskGet(taskId);
        expect(record.task).toMatchObject({ status: "completed", acceptanceMet: true });
        expect(record.lease).toBeUndefined();
      }, poll);
      const history = join(root, "task-history", ".segments", taskId);
      const segments = (await readdir(history)).filter((entry) =>
        /^\d+-\d{4}-\d{2}-\d{2}\.jsonl$/u.test(entry),
      );
      const originals = await Promise.all(
        segments.map((file) => readFile(join(history, file), "utf8")),
      );
      const records: unknown[] = originals.flatMap((text) =>
        text
          .trim()
          .split("\n")
          .map((line) => JSON.parse(line) as unknown),
      );
      expect(records).toContainEqual(
        expect.objectContaining({ taskId, role: "assistant", content: `ORIGINAL_ANSWER_${index}` }),
      );
      expect((await second.call("task/inspect", { taskId })).result).toMatchObject({
        status: "found",
        task: { id: taskId },
      });
    }
    for (const antId of placeholders.splice(0)) registry.unregister(antId);
    const third = connection(swarm);
    connections.push(third);
    expect(
      (await third.call("daemon/initialize", { protocolVersion: "0.13" })).result,
    ).toBeDefined();
    expect((await third.call("approval/subscribe")).result).toEqual({ subscribed: true });
    const model = swarm.modelClient;
    const executor = swarm.taskExecutor;
    if (model === undefined || executor?.submitHunt === undefined)
      throw new Error("Default submission bindings are missing");
    const bind = model.bind.bind(model);
    const submitHunt = executor.submitHunt.bind(executor);
    let disconnectedError: unknown;
    const gatedBind = vi.spyOn(model, "bind").mockImplementationOnce(async (...args) => {
      await closeDuringBind.promise;
      return bind(...args);
    });
    vi.spyOn(executor, "submitHunt").mockImplementationOnce(async (...args) => {
      try {
        return await submitHunt(...args);
      } catch (error) {
        disconnectedError = error;
        throw error;
      }
    });
    third.request("task/submit", {
      title: "Owner disconnected",
      real: true,
      cwd: workspace,
      deliverable: "answer",
    });
    await vi.waitFor(() => expect(gatedBind).toHaveBeenCalledTimes(1), poll);
    await third.close();
    closeDuringBind.resolve(undefined);
    await vi.waitFor(
      () =>
        expect(disconnectedError).toMatchObject({
          message: expect.stringContaining("任务发起审批连接不可用"),
        }),
      poll,
    );
    expect(submissions).toHaveBeenCalledTimes(2);
    expect(fetchFixture).toHaveBeenCalledTimes(2);
    await original.close();
    expect((await submit(second, "Factory stopped")).error).toBeDefined();
    expect(submissions).toHaveBeenCalledTimes(2);
    expect(claims.mock.calls.map(([taskId]) => taskId)).toEqual([a, b]);
    expect(deny).not.toHaveBeenCalled();
  } finally {
    for (const gate of gates) gate.resolve(undefined);
    closeDuringBind.resolve(undefined);
    try {
      await Promise.all(connections.map((client) => client.close()));
      for (const antId of placeholders) registry?.unregister(antId);
      if (original !== undefined) {
        await original.close();
        expect(original.resourcesConfirmed).toBe(true);
        expect(original.hasActiveWork).toBe(false);
      }
    } finally {
      fixture.dataRoot = undefined;
      vi.restoreAllMocks();
      vi.unstubAllEnvs();
      vi.unstubAllGlobals();
    }
  }
}, 20_000);
