import { mkdtempSync } from "node:fs";
import { createServer } from "node:http";
import type { Server, ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, expect, it, vi } from "vitest";

import { ReadFileState } from "../src/ant/scout.js";
import { ToolReadOwner } from "../src/ant/tool-read.js";
import { NetworkAccess } from "../src/sandbox/network-access.js";
import { NetworkDns } from "../src/sandbox/network-dns.js";
import { NetworkGetCloseFailure } from "../src/sandbox/network-get-resources.js";
import type { ApprovalDecision, ApprovalHandler, ApprovalRequest } from "../src/ant/worker.js";
import { WorkerToolExecution } from "../src/ant/worker-tool-execution.js";
import { WorkerWriteAuthority } from "../src/ant/worker-write-authority.js";
import { PheromoneBus } from "../src/bus/bus.js";
import { FakeClock } from "../src/bus/clock.js";
import { TaskStore } from "../src/bus/task-store.js";
import type { PermissionMode } from "../src/ant/permission.js";
import { FileExecutionFixtures } from "./helpers/file-execution.js";

const io = vi.hoisted(() => ({ failures: [] as Error[] }));
function deny(message: string): never {
  const failure = new Error(message);
  io.failures.push(failure);
  throw failure;
}
vi.mock("node:dns/promises", () => ({
  lookup: () => deny("No external fixture DNS"),
}));
vi.mock("node:child_process", () => ({
  spawn: () => deny("No fixture subprocess"),
  spawnSync: () => deny("No fixture subprocess"),
  exec: () => deny("No fixture subprocess"),
  execSync: () => deny("No fixture subprocess"),
  execFile: () => deny("No fixture subprocess"),
  execFileSync: () => deny("No fixture subprocess"),
  fork: () => deny("No fixture subprocess"),
}));
const servers: Server[] = [],
  stores: TaskStore[] = [],
  networks: NetworkAccess[] = [],
  readOwners: ToolReadOwner[] = [];
const fileOwners = new FileExecutionFixtures();
const runs = new Set<Promise<unknown>>(),
  releases = new Set<() => void>();

function own<T>(operation: Promise<T>): Promise<T> {
  runs.add(operation);
  void operation.catch(() => undefined);
  return operation;
}

function gate() {
  let resolve!: () => void;
  const waiting = new Promise<void>((done) => {
    resolve = done;
  });
  const release = () => {
    releases.delete(release);
    resolve();
  };
  releases.add(release);
  return { waiting, release };
}

// A finite Response port for the body-only cases; never replaces global fetch or performs DNS/IO.
function finiteGet(factory: (signal: AbortSignal) => Response | Promise<Response>) {
  return vi.spyOn(NetworkAccess.prototype, "get").mockImplementation(async function (
    this: NetworkAccess,
    url,
    options,
  ) {
    if (!networks.includes(this) || url !== "https://fixture.invalid/body")
      deny("Unknown fixture GET");
    const signal = options.signal;
    if (signal === undefined) deny("Missing original fixture signal");
    this.assertCurrent();
    options.assertCurrent();
    signal.throwIfAborted();
    options.beforeDispatch?.();
    const response = await factory(signal);
    // After dispatch only the original owner is checked, even if the mode later tightens.
    options.assertCurrent();
    let original: Promise<void> | undefined,
      settled = true;
    const confirmClose = async (cancellation?: Promise<void>): Promise<void> => {
      if (cancellation !== undefined && original === undefined) {
        original = cancellation;
        settled = false;
        void original.then(
          () => {
            settled = true;
          },
          () => {
            settled = true;
          },
        );
      }
      if (!settled && original !== undefined) {
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
          await Promise.race([
            original.then(
              () => undefined,
              () => undefined,
            ),
            new Promise<never>((_, reject) => {
              timer = setTimeout(
                () =>
                  reject(
                    new NetworkGetCloseFailure(
                      new Error("Original fixture stream close pending"),
                      confirmClose,
                    ),
                  ),
                2000,
              );
            }),
          ]);
        } finally {
          if (timer !== undefined) clearTimeout(timer);
        }
      }
    };
    return { response, confirmClose };
  });
}

function heldGet(waiting: Promise<void>) {
  const entered = vi.fn(),
    dispatched = vi.fn();
  vi.spyOn(NetworkAccess.prototype, "get").mockImplementation(async function (
    this: NetworkAccess,
    url,
    options,
  ) {
    if (!networks.includes(this) || url !== "https://fixture.invalid/body")
      deny("Unknown fixture GET");
    this.assertCurrent();
    options.assertCurrent();
    options.signal?.throwIfAborted();
    entered();
    await waiting;
    this.assertCurrent();
    options.assertCurrent();
    options.signal?.throwIfAborted();
    options.beforeDispatch?.();
    dispatched();
    const response = new Response("fixture response", {
      headers: { "content-type": "text/plain" },
    });
    return {
      response,
      confirmClose: async (cancellation?: Promise<void>) => {
        if (cancellation !== undefined) await cancellation;
      },
    };
  });
  return { entered, dispatched };
}
afterEach(async () => {
  const failures: unknown[] = [];
  for (const release of [...releases]) release();
  for (const network of networks) {
    try {
      network.close();
    } catch (cause) {
      failures.push(cause);
    }
  }
  await Promise.allSettled(runs);
  for (const owner of readOwners.splice(0)) {
    try {
      failures.push(...(await owner.drain()));
    } catch (cause) {
      failures.push(cause);
    }
  }
  for (const network of networks.splice(0)) {
    try {
      await network.drain();
    } catch (cause) {
      failures.push(cause);
    }
  }
  fileOwners.close();
  runs.clear();
  vi.restoreAllMocks();
  vi.useRealTimers();
  for (const server of servers.splice(0)) {
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    );
  }
  for (const store of stores.splice(0)) store.close();
  failures.push(...io.failures.splice(0));
  if (failures.length > 0)
    throw new AggregateError(failures, "Original fixture owners not confirmed");
}); // Only our loopback connections close. Keep fixtures; no deletion, processes or sandbox.

async function httpFixture(onStall?: (response: ServerResponse) => void) {
  const requests: string[] = [];
  const server = createServer((request, response) => {
    const path = request.url ?? "/";
    requests.push(path);
    response.setHeader("content-type", "text/plain; charset=utf-8");
    if (path === "/redirect") {
      response.writeHead(302, { location: "/target" });
      response.end();
    } else if (path === "/large") {
      response.end("界".repeat(23000));
    } else if (path === "/stall") {
      response.write("prefix");
      onStall?.(response);
    } else response.end(`safe ${path}`);
  });
  servers.push(server);
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.removeListener("error", reject);
      resolve();
    });
  });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Missing own loopback address");
  return { url: `http://127.0.0.1:${address.port}`, requests };
}

async function workerFixture(
  options: {
    approval?: ApprovalHandler;
    decision?: ApprovalDecision;
    noHandler?: boolean;
    grants?: Set<string>;
  } = {},
) {
  const root = mkdtempSync(
    join(process.env.CODANT_ACCEPTANCE_FIXTURE ?? tmpdir(), "codant-web-runtime-"),
  );
  const store = new TaskStore(join(root, "tasks.sqlite"));
  stores.push(store);
  const bus = new PheromoneBus(new FakeClock(100), { store });
  const task = bus.submit({ title: "safe HTTP fixture" });
  const lease = bus.claim(task.id, "worker");
  const controller = new AbortController(),
    approvals: ApprovalRequest[] = [];
  let liveMode: PermissionMode = "confirm";
  const original = fileOwners.create(
    bus,
    task.id,
    "worker",
    lease.generation,
    () => liveMode,
    controller.signal,
  );
  const readFileState = new ReadFileState(),
    grants = options.grants ?? new Set<string>();
  const approvalHandler: ApprovalHandler | undefined = options.noHandler
    ? undefined
    : async (request) => {
        approvals.push(request);
        return options.approval
          ? options.approval(request)
          : (options.decision ?? "approved_for_session");
      };
  const allowedDomains = servers.map((server) => {
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Missing own fixture port");
    return `127.0.0.1:${address.port}`;
  });
  const network = new NetworkAccess(
    { mode: "proxy", allowedDomains: [...allowedDomains, "fixture.invalid"] },
    "web-fetch-runtime-fixture",
    () => controller.signal.throwIfAborted(),
  );
  networks.push(network);
  await network.ready;
  const readResources = new ToolReadOwner(),
    readScope = {};
  readOwners.push(readResources);
  const tools = new WorkerToolExecution({
    network,
    readResources,
    readScope,
    bus,
    id: "worker",
    ...original,
    workspaceRoot: root,
    readFileState,
    approvalHandler,
    bashPolicy: async () => {
      throw new Error("No command calls allowed");
    },
    sandbox: () => {
      throw new Error("No sandbox calls allowed");
    },
    sessionApproved: grants,
    signal: controller.signal,
    memory: undefined,
    searchFetch: undefined,
    delegate: undefined,
    delegateTaskId: undefined,
    mcp: undefined,
    proxyEnv: undefined,
    authority: new WorkerWriteAuthority(
      bus,
      "worker",
      () => controller.signal,
      undefined,
      undefined,
      original.getExecution,
    ),
    writeContext: { workspaceRoot: root, readFileState, backupDir: join(root, "backup") },
  });
  const fetch = (url: unknown, mode: PermissionMode = "confirm") => {
    liveMode = mode;
    return tools.execute("web_fetch", JSON.stringify({ url }), task.id, lease.generation, mode);
  };
  return {
    root,
    bus,
    task,
    controller,
    tools,
    approvals,
    grants,
    fetch,
    network,
    readResources,
    setMode: (mode: PermissionMode) => {
      liveMode = mode;
    },
  };
}

it("shows the actual normalized URL, reuses only its exact target, and preserves query scope", async () => {
  const h = await httpFixture(),
    f = await workerFixture();
  const url = `${h.url}/one?q=first`;
  expect(await f.fetch(`${url}#part`)).toBe("safe /one?q=first");
  expect(f.approvals[0]?.path).toBe(url);
  expect(await f.fetch(`${url}#other`)).toBe("safe /one?q=first");
  expect(f.approvals).toHaveLength(1);
  await f.fetch(`${h.url}/one?q=second`);
  await f.fetch(`${h.url}/two`);
  expect(f.approvals.map((request) => request.path)).toEqual([
    url,
    `${h.url}/one?q=second`,
    `${h.url}/two`,
  ]);
  expect(h.requests).toHaveLength(4);
});

it("does not reuse the old unknown/file/command/search keys for a URL", async () => {
  const h = await httpFixture(),
    f = await workerFixture();
  f.grants.add(join(f.root, "unknown"));
  f.grants.add(`bash:${h.url}/one`);
  f.grants.add(`web_search:${h.url}/one`);
  expect(await f.fetch(`${h.url}/one`)).toBe("safe /one");
  expect(f.approvals).toHaveLength(1);
});

it("isolates shared target keys by workspace and worker session", async () => {
  const h = await httpFixture(),
    grants = new Set<string>();
  const a = await workerFixture({ grants }),
    b = await workerFixture({ grants });
  await a.fetch(`${h.url}/one`);
  await b.fetch(`${h.url}/one`);
  const c = await workerFixture();
  await c.fetch(`${h.url}/one`);
  expect([a.approvals.length, b.approvals.length, c.approvals.length]).toEqual([1, 1, 1]);
});

it.each(["missing", "denied", "abort", "plan"] as const)(
  "%s never dispatches HTTP",
  async (kind) => {
    const h = await httpFixture();
    const f = await workerFixture(
      kind === "missing"
        ? { noHandler: true }
        : kind === "denied" || kind === "abort"
          ? { decision: kind }
          : {},
    );
    if (kind === "abort") await expect(f.fetch(`${h.url}/one`)).rejects.toThrow("Abort");
    else
      expect(await f.fetch(`${h.url}/one`, kind === "plan" ? "plan" : "confirm")).toMatch(
        /错误|拒绝/,
      );
    expect(h.requests).toEqual([]);
  },
);

it.each(["cancel", "lost lease"] as const)(
  "%s during approval cannot cache or dispatch",
  async (kind) => {
    const h = await httpFixture();
    let revoke: () => void = () => undefined;
    const f = await workerFixture({
      approval: async () => {
        revoke();
        return "approved_for_session";
      },
    });
    revoke =
      kind === "cancel"
        ? () => f.controller.abort(new Error("fixture cancelled"))
        : () => {
            f.bus.release(f.task.id, "worker", 1);
          };
    await expect(f.fetch(`${h.url}/one`)).rejects.toThrow();
    expect(h.requests).toEqual([]);
    expect(f.grants.size).toBe(0);
  },
);

it("does not dispatch or save a session grant when confirm tightens to plan during approval", async () => {
  const h = await httpFixture(),
    held = gate(),
    f = await workerFixture({
      approval: async () => {
        await held.waiting;
        return "approved_for_session";
      },
    });
  const pending = own(f.fetch(`${h.url}/one`, "confirm"));
  await vi.waitFor(() => expect(f.approvals).toHaveLength(1));
  expect(f.approvals[0]?.path).toBe(`${h.url}/one`);
  expect(h.requests).toEqual([]);
  f.setMode("plan");
  held.release();
  expect(await pending).toMatch(/权限|plan|计划/);
  expect(h.requests).toEqual([]);
  expect(f.grants.size).toBe(0);
});

it("does not dispatch an auto GET after confirm requires an absent exact URL grant", async () => {
  const held = gate(),
    f = await workerFixture(),
    transport = heldGet(held.waiting);
  const pending = own(f.fetch("https://fixture.invalid/body", "auto"));
  await vi.waitFor(() => expect(transport.entered).toHaveBeenCalledOnce());
  expect(f.approvals).toHaveLength(0);
  expect(f.grants.size).toBe(0);
  f.setMode("confirm");
  held.release();
  expect(await pending).toMatch(/权限|审批/);
  expect(transport.dispatched).not.toHaveBeenCalled();
  expect(f.grants.size).toBe(0);
});

it("rechecks the real loopback GET after address resolution and before dispatch", async () => {
  const h = await httpFixture(),
    held = gate(),
    f = await workerFixture(),
    entered = vi.fn();
  const resolve = NetworkDns.prototype.resolve;
  vi.spyOn(NetworkDns.prototype, "resolve").mockImplementation(async function (
    this: NetworkDns,
    ...args
  ) {
    const destination = await resolve.apply(this, args);
    entered();
    await held.waiting;
    return destination;
  });
  const pending = own(f.fetch(`${h.url}/one`, "auto"));
  await vi.waitFor(() => expect(entered).toHaveBeenCalledOnce());
  f.setMode("confirm");
  held.release();
  expect(await pending).toMatch(/权限|审批/);
  expect(h.requests).toEqual([]);
  expect(f.grants.size).toBe(0);
});

it("blocks the original network dispatch guard if plan is selected after approval", async () => {
  const held = gate(),
    f = await workerFixture(),
    transport = heldGet(held.waiting);
  const pending = own(f.fetch("https://fixture.invalid/body", "confirm"));
  await vi.waitFor(() => expect(transport.entered).toHaveBeenCalledOnce());
  expect(f.approvals).toHaveLength(1);
  f.setMode("plan");
  held.release();
  expect(await pending).toMatch(/权限|plan|计划/);
  expect(transport.dispatched).not.toHaveBeenCalled();
});

it("finishes an already dispatched GET when the session later tightens to plan", async () => {
  const held = gate(),
    f = await workerFixture(),
    dispatched = vi.fn();
  finiteGet(async () => {
    dispatched();
    await held.waiting;
    return new Response("original response", { headers: { "content-type": "text/plain" } });
  });
  const pending = own(f.fetch("https://fixture.invalid/body", "auto"));
  await vi.waitFor(() => expect(dispatched).toHaveBeenCalledOnce());
  f.setMode("plan");
  held.release();
  expect(await pending).toBe("original response");
  expect(dispatched).toHaveBeenCalledOnce();
});

it("finishes a real loopback response after the session tightens to plan", async () => {
  let markStarted: (response: ServerResponse) => void = () => undefined;
  const started = new Promise<ServerResponse>((resolve) => {
    markStarted = resolve;
  });
  const h = await httpFixture(markStarted),
    f = await workerFixture();
  const pending = own(f.fetch(`${h.url}/stall`, "auto"));
  const response = await started;
  try {
    f.setMode("plan");
    response.end("tail");
    expect(await pending).toBe("prefixtail");
    expect(h.requests).toEqual(["/stall"]);
  } finally {
    if (!response.writableEnded) response.end();
    await pending;
  }
});

it("rejects invalid, non-HTTP and credentialed inputs before approval or network", async () => {
  const h = await httpFixture(),
    f = await workerFixture();
  const credentialed = new URL(h.url);
  credentialed.username = "sentinel";
  credentialed.password = "secret";
  for (const url of [null, [], "not a url", "file:///fixture", credentialed.href]) {
    expect(await f.fetch(url)).toContain("错误");
  }
  expect(f.approvals).toEqual([]);
  expect(h.requests).toEqual([]);
});

it("returns redirects for separate authorization without requesting their targets", async () => {
  const h = await httpFixture(),
    f = await workerFixture();
  const output = await f.fetch(`${h.url}/redirect`);
  expect(output).toContain("重定向");
  expect(output).toContain(`${h.url}/target`);
  expect(h.requests).toEqual(["/redirect"]);
});

it("caps raw UTF8 bytes without splitting a Chinese character", async () => {
  const h = await httpFixture(),
    f = await workerFixture();
  const output = await f.fetch(`${h.url}/large`);
  const content = output.split("\n[已截断")[0] ?? "";
  expect(Buffer.byteLength(content)).toBe(65535);
  expect(content).toBe("界".repeat(21845));
  expect(output).toContain("64KiB");
  expect(output).not.toContain("�");
});

it("propagates cancellation during real response body reading", async () => {
  const reason = new Error("fixture body cancelled");
  let resolveStall: (response: ServerResponse) => void = () => undefined;
  const started = new Promise<ServerResponse>((resolve) => {
    resolveStall = resolve;
  });
  const h = await httpFixture(resolveStall);
  const f = await workerFixture();
  const pending = f.fetch(`${h.url}/stall`);
  const rejected = expect(pending).rejects.toBe(reason);
  const response = await started;
  f.controller.abort(reason);
  const fallback = setTimeout(() => response.end("tail"), 100);
  try {
    await rejected;
  } finally {
    clearTimeout(fallback);
    response.end();
  }
});

it.each([503, 200])("releases rejected HTTP/media response streams (status %i)", async (status) => {
  const f = await workerFixture();
  let cancelled = false;
  const body = new ReadableStream<Uint8Array>({
    cancel() {
      cancelled = true;
    },
  });
  finiteGet(() => new Response(body, { status, headers: { "content-type": "image/png" } }));
  expect(await f.fetch("https://fixture.invalid/body")).toMatch(/HTTP|content-type/);
  expect(cancelled).toBe(true);
});

it("keeps the 30s deadline through the response body and releases the stream", async () => {
  const f = await workerFixture();
  vi.useFakeTimers();
  let stream: ReadableStreamDefaultController<Uint8Array> | undefined,
    requestSignal: AbortSignal | null | undefined;
  let cancelled = false;
  finiteGet(
    (signal) =>
      new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            stream = controller;
            requestSignal = signal;
          },
          cancel() {
            cancelled = true;
          },
        }),
        { headers: { "content-type": "text/plain" } },
      ),
  );
  let outcome: string | undefined;
  const pending = f.fetch("https://fixture.invalid/body").then((result) => {
    outcome = result;
  });
  await vi.advanceTimersByTimeAsync(30000);
  try {
    expect(outcome).toContain("超时");
    expect(vi.getTimerCount()).toBe(0);
    expect(requestSignal?.aborted).toBe(true);
    expect(cancelled).toBe(true);
  } finally {
    if (outcome === undefined) stream?.close();
    await pending;
  }
});

it("cleans the deadline when the transport rejects before headers", async () => {
  const f = await workerFixture();
  vi.useFakeTimers();
  finiteGet(() => {
    throw new Error("fixture transport failure");
  });
  expect(await f.fetch("https://fixture.invalid/body")).toContain("获取失败");
  expect(vi.getTimerCount()).toBe(0);
});

it("does not report success if the deadline expires during stream cleanup", async () => {
  const f = await workerFixture();
  vi.useFakeTimers();
  let release: () => void = () => undefined;
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      // Start original cleanup near the same 30s deadline, before releasing its close promise.
      setTimeout(() => controller.enqueue(new Uint8Array(65537)), 29000);
    },
    cancel() {
      return new Promise<void>((resolve) => {
        release = resolve;
      });
    },
  });
  finiteGet(() => new Response(body, { headers: { "content-type": "text/plain" } }));
  const pending = f.fetch("https://fixture.invalid/body");
  await vi.advanceTimersByTimeAsync(30000);
  release();
  expect((await pending).includes("超时")).toBe(true);
  expect(vi.getTimerCount()).toBe(0);
});
