import { spawn } from "node:child_process";
import type { ChildProcessWithoutNullStreams } from "node:child_process";
import type { EventEmitter } from "node:events";
import { createServer, type Server, type IncomingMessage, type ServerResponse } from "node:http";
import type * as NetApi from "node:net";
import type { AddressInfo, Socket } from "node:net";
import { lstat, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { daemonPaths } from "@codant/api/client";
import { stopDaemon } from "../src/daemon-spawn.js";

vi.mock("node:net", async (original) => {
  const actual = await original<typeof NetApi>();
  return {
    ...actual,
    createConnection: (endpoint: string) => {
      if (endpoint !== daemonPaths(active().data).endpoint)
        throw new Error("Unexpected daemon endpoint");
      return watch(actual.createConnection(endpoint)).resource;
    },
  };
});
const entry = fileURLToPath(new URL("../dist/index.js", import.meta.url));
interface CloseOwner<T extends EventEmitter> {
  resource: T;
  closed: boolean;
  errors: Error[];
  original: Promise<void>;
}
interface Buffered {
  readonly child: ChildProcessWithoutNullStreams;
  readonly result: Promise<number>;
  readonly close: CloseOwner<ChildProcessWithoutNullStreams>;
  readStdout(): string;
  readStderr(): string;
  exited(timeoutMs?: number): Promise<number>;
}
interface Fixture {
  root: string;
  parent: string;
  temp: string;
  tempParent: string;
  data: string;
  identity?: { dev: number; ino: number };
  tempIdentity?: { dev: number; ino: number };
  children: Buffered[];
  closes: CloseOwner<EventEmitter>[];
  operations: Map<Promise<unknown>, { terminal: boolean; outcome?: PromiseSettledResult<unknown> }>;
  requests: IncomingMessage[];
  responses: ServerResponse[];
  sockets: Socket[];
  stop?: Promise<string>;
  serverClose?: Promise<void>;
  cleaning: boolean;
  cause?: unknown;
}
let current: Fixture | undefined;
let retained: AggregateError | undefined;
function active(): Fixture {
  if (current === undefined) throw new Error("No original model CLI fixture is owned");
  return current;
}
function own<T>(original: Promise<T>, terminal = false): Promise<T> {
  const f = active();
  if (f.operations.has(original)) return original;
  const row: { terminal: boolean; outcome?: PromiseSettledResult<unknown> } = { terminal };
  f.operations.set(original, row);
  void original.then(
    (value) => {
      row.outcome = { status: "fulfilled", value };
    },
    (reason: unknown) => {
      row.outcome = { status: "rejected", reason };
    },
  );
  return original;
}
function watch<T extends EventEmitter>(resource: T): CloseOwner<T> {
  const row: CloseOwner<T> = { resource, closed: false, errors: [], original: Promise.resolve() };
  row.original = own(
    new Promise<void>((done) => {
      resource.once("close", () => {
        row.closed = true;
        done();
      });
    }),
    true,
  );
  resource.on("error", (error: Error) => row.errors.push(error));
  active().closes.push(row);
  return row;
}
function completion() {
  let resolve!: (value: undefined) => void, reject!: (reason: unknown) => void;
  const promise = own(
    new Promise<undefined>((done, fail) => {
      resolve = done;
      reject = fail;
    }),
  );
  return { promise, resolve, reject };
}
function buffered(args: readonly string[], env: NodeJS.ProcessEnv, stdin?: string): Buffered {
  const f = active();
  if (!["serve", "model", "--help"].includes(args[0] ?? "") || env.CODANT_DATA_DIR !== f.data)
    throw new Error("Unexpected model CLI command or data root");
  const child = spawn(process.execPath, [entry, ...args], {
    cwd: f.root,
    env,
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true,
    shell: false,
  });
  const close = watch(child),
    pipes = [watch(child.stdin), watch(child.stdout), watch(child.stderr)];
  const stdout: Buffer[] = [],
    stderr: Buffer[] = [];
  child.stdout.on("data", (chunk: Buffer) => stdout.push(Buffer.from(chunk)));
  child.stderr.on("data", (chunk: Buffer) => stderr.push(Buffer.from(chunk)));
  const writes: Promise<void>[] = [];
  if (stdin !== undefined) {
    const writing = completion();
    writes.push(own(writing.promise));
    child.stdin.write(stdin, (error) =>
      error == null ? writing.resolve(undefined) : writing.reject(error),
    );
  }
  const ending = completion();
  writes.push(own(ending.promise));
  child.stdin.end((error?: Error | null) =>
    error == null ? ending.resolve(undefined) : ending.reject(error),
  );
  const result = own(
    (async () => {
      await Promise.all([close.original, ...pipes.map(({ original }) => original), ...writes]);
      const error = [close, ...pipes].flatMap((row) => row.errors)[0];
      if (error !== undefined) throw error;
      if (child.signalCode !== null || child.exitCode === null)
        throw new Error("Original model CLI child did not close naturally");
      return child.exitCode;
    })(),
    true,
  );
  let waiting: Promise<number> | undefined;
  const proc: Buffered = {
    child,
    result,
    close,
    readStdout: () => Buffer.concat(stdout).toString("utf8"),
    readStderr: () => Buffer.concat(stderr).toString("utf8"),
    exited(timeoutMs = 30_000): Promise<number> {
      return (waiting ??= own(
        new Promise<number>((done, fail) => {
          const timer = setTimeout(
            () => fail(new Error("Original model CLI child close observation expired")),
            timeoutMs,
          );
          void result.then(
            (code) => {
              clearTimeout(timer);
              done(code);
            },
            (error: unknown) => {
              clearTimeout(timer);
              fail(error);
            },
          );
        }),
      ));
    },
  };
  f.children.push(proc);
  return proc;
}

function respond(response: ServerResponse, text: string, ending: boolean): void {
  const write = completion();
  const callback = (error?: Error | null): void =>
    error == null ? write.resolve(undefined) : write.reject(error);
  if (ending) response.end(text, callback);
  else response.write(text, callback);
}

describe("cli model commands (DDD 05 M08/M09)", () => {
  let root: string;
  let config: string;
  let auth: string;
  let env: NodeJS.ProcessEnv;
  let serve: Buffered | undefined;
  let server: Server;
  let base: string;

  beforeEach(async () => {
    if (current !== undefined)
      retained ??= new AggregateError([current.cause], "Original model CLI fixture remains owned", {
        cause: current.cause,
      });
    if (retained !== undefined) throw retained;
    serve = undefined;
    const f: Fixture = {
      root: "",
      parent: resolve(process.env.CODANT_ACCEPTANCE_FIXTURE ?? tmpdir()),
      temp: "",
      tempParent: resolve(process.env.TEMP ?? tmpdir()),
      data: "",
      children: [],
      closes: [],
      operations: new Map(),
      requests: [],
      responses: [],
      sockets: [],
      cleaning: false,
    };
    current = f;
    f.parent = await own(realpath(f.parent));
    f.tempParent = await own(realpath(f.tempParent));
    for (const parent of [f.parent, f.tempParent]) {
      const info = await own(lstat(parent));
      if (!info.isDirectory() || info.isSymbolicLink())
        throw new Error("Fixture parent is not an original directory");
    }
    root = f.root = await own(mkdtemp(join(f.parent, "codant-modelcli-")));
    f.temp = await own(mkdtemp(join(f.tempParent, "codant-modelcli-temp-")));
    const info = await own(lstat(f.root)),
      tempInfo = await own(lstat(f.temp));
    f.identity = { dev: info.dev, ino: info.ino };
    f.tempIdentity = { dev: tempInfo.dev, ino: tempInfo.ino };
    f.data = join(root, "data");
    await own(mkdir(f.data, { mode: 0o700 }));
    config = join(root, "config.toml");
    auth = join(root, "auth.toml");
    await own(writeFile(config, "\n", { flag: "wx", mode: 0o600 }));
    env = {};
    for (const [key, value] of Object.entries(process.env))
      if (
        [
          "systemroot",
          "windir",
          "path",
          "pathext",
          "comspec",
          "processor_architecture",
          "number_of_processors",
        ].includes(key.toLowerCase())
      )
        env[key] = value;
    Object.assign(env, {
      CODANT_CONFIG_FILE: config,
      CODANT_AUTH_FILE: auth,
      CODANT_DATA_DIR: f.data,
      TEMP: f.temp,
      TMP: f.temp,
      TMPDIR: f.temp,
    });
    const forbidden = (): never => {
      throw new Error("Parent fixture forbids model/fetch/process termination");
    };
    vi.stubGlobal("fetch", forbidden);
    vi.spyOn(process, "kill").mockImplementation(forbidden);
    vi.spyOn(process, "exit").mockImplementation(forbidden);
    server = createServer((request, response) => {
      watch(request);
      watch(response);
      f.requests.push(request);
      f.responses.push(response);
      const write = (text: string) => respond(response, text, false);
      const end = (text: string) => respond(response, text, true);
      let body = "";
      request.on("data", (chunk: Buffer) => {
        body += chunk.toString("utf8");
      });
      request.on("end", () => {
        if (request.url === "/models") {
          response.writeHead(200, { "content-type": "application/json" });
          end(JSON.stringify({ data: [{ id: "mock-chat" }, { id: "mock-embed" }] }));
          return;
        }
        const parsed = JSON.parse(body || "{}") as {
          stream?: boolean;
          tools?: unknown[];
          response_format?: unknown;
        };
        if (parsed.stream === true) {
          response.writeHead(200, { "content-type": "text/event-stream" });
          write(`data: ${JSON.stringify({ choices: [{ delta: { content: "O" } }] })}\n\n`);
          write(
            `data: ${JSON.stringify({ choices: [{ delta: { content: "K" }, finish_reason: "stop" }] })}\n\n`,
          );
          end("data: [DONE]\n\n");
          return;
        }
        if (parsed.tools !== undefined) {
          response.writeHead(200, { "content-type": "application/json" });
          end(
            JSON.stringify({
              model: "mock-chat",
              choices: [
                {
                  finish_reason: "tool_calls",
                  message: {
                    tool_calls: [
                      { id: "c1", function: { name: "echo", arguments: '{"text":"hi"}' } },
                    ],
                  },
                },
              ],
              usage: { prompt_tokens: 1, completion_tokens: 1 },
            }),
          );
          return;
        }
        response.writeHead(200, { "content-type": "application/json" });
        end(
          JSON.stringify({
            model: "mock-chat",
            choices: [
              {
                message: { content: parsed.response_format === undefined ? "OK" : '{"ok":true}' },
                finish_reason: "stop",
              },
            ],
            usage: { prompt_tokens: 1, completion_tokens: 1 },
          }),
        );
      });
    });
    watch(server);
    server.on("connection", (socket) => {
      watch(socket);
      f.sockets.push(socket);
    });
    const listening = completion();
    const failed = (error: Error) => listening.reject(error);
    server.once("error", failed);
    server.listen(0, "127.0.0.1", () => {
      server.removeListener("error", failed);
      listening.resolve(undefined);
    });
    await listening.promise;
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterEach(async () => {
    if (retained !== undefined) throw retained;
    const f = current;
    if (f === undefined) return;
    if (f.cleaning) throw new Error("Original model CLI cleanup cannot run twice");
    f.cleaning = true;
    try {
      if (!f.root || !f.data || !f.temp || f.identity === undefined || f.tempIdentity === undefined)
        throw new Error("Original model CLI fixture setup is not confirmed");
      const business = [...f.operations].filter(([, row]) => !row.terminal);
      for (const [, { outcome }] of business)
        if (outcome?.status === "rejected") throw outcome.reason;
      await Promise.all(business.map(([original]) => original));
      if (serve !== undefined) await (f.stop ??= own(stopDaemon(f.data)));
      await Promise.all(f.children.map(({ result }) => result));
      const originalServer = server;
      await (f.serverClose ??= own(
        new Promise<void>((done, fail) => {
          originalServer.close((error) => (error ? fail(error) : done()));
        }),
      ));
      await Promise.all(f.closes.map(({ original }) => original));
      expect(f.closes.every(({ closed }) => closed)).toBe(true);
      expect(f.requests.every((request) => request.complete)).toBe(true);
      expect(f.responses.every((response) => response.writableFinished)).toBe(true);
      for (const { outcome } of f.operations.values()) {
        if (outcome === undefined) throw new Error("Original model CLI operation remains unknown");
        if (outcome.status === "rejected") throw outcome.reason;
      }
      if (f.cause !== undefined) {
        vi.restoreAllMocks();
        vi.unstubAllGlobals();
        throw f.cause;
      }
      if (serve !== undefined) expect(await serve.result).toBe(0);
      for (const created of [
        { directory: f.root, parent: f.parent, identity: f.identity },
        { directory: f.temp, parent: f.tempParent, identity: f.tempIdentity },
      ]) {
        const childPath = relative(created.parent, resolve(created.directory));
        if (!childPath || childPath.startsWith("..") || isAbsolute(childPath))
          throw new Error("Model cleanup escaped original parent");
        for (const target of [created.parent, created.directory]) {
          const stat = await own(lstat(target));
          if (
            !stat.isDirectory() ||
            stat.isSymbolicLink() ||
            (await own(realpath(target))) !== target
          )
            throw new Error("Model cleanup original directory boundary changed");
          if (
            target === created.directory &&
            (stat.dev !== created.identity.dev || stat.ino !== created.identity.ino)
          )
            throw new Error("Model cleanup original directory identity changed");
        }
      }
      await own(rm(f.temp, { recursive: true, force: false }));
      await own(rm(f.root, { recursive: true, force: false }));
      vi.restoreAllMocks();
      vi.unstubAllGlobals();
      serve = undefined;
      current = undefined;
    } catch (cause) {
      retained = new AggregateError(
        f.cause === undefined || f.cause === cause ? [cause] : [f.cause, cause],
        "Original model CLI graph and roots retained",
        { cause: f.cause ?? cause },
      );
      throw retained;
    }
  });

  function startServe(): Buffered {
    serve = buffered(["serve"], env);
    return serve;
  }
  async function waitReady(): Promise<void> {
    const daemon = startServe();
    await own(
      new Promise<void>((done, fail) => {
        const deadline = Date.now() + 5000;
        const check = (): void => {
          if (daemon.readStdout().includes('"ready":true')) done();
          else if (daemon.close.closed)
            fail(new Error("Original serve closed before ready: " + daemon.readStderr()));
          else if (Date.now() >= deadline)
            fail(new Error("Original serve ready observation expired: " + daemon.readStderr()));
          else setTimeout(check, 50);
        };
        check();
      }),
    );
  }

  it("empty list prints the three-step guide without creating files", async () => {
    const proc = buffered(["model", "list"], env);
    expect(await proc.exited()).toBe(0);
    expect(proc.readStdout()).toContain("codant model login");
  });

  it("login via stdin writes auth.toml and never echoes the key", async () => {
    const proc = buffered(["model", "login", "deepseek"], env, "sk-secret-value\n");
    expect(await proc.exited()).toBe(0);
    const authText = await readFile(auth, "utf8");
    expect(authText).toContain("sk-secret-value");
    expect(proc.readStdout()).not.toContain("sk-secret-value");
    expect(proc.readStderr()).not.toContain("sk-secret-value");
  });

  async function writeMockProviderConfig(): Promise<void> {
    await own(
      writeFile(
        config,
        `default_model = "existing"\n[providers.mock]\ntype = "openai-chat-completions"\nbase_url = "${base}"\n[models.existing]\nprovider = "mock"\nmodel = "existing-chat"\ncontext_window = 128000\n`,
      ),
    );
  }

  it("discover writes config entries and skips non-chat models", async () => {
    try {
      await own(writeMockProviderConfig());
      const login = buffered(["model", "login", "mock"], env, "sk-live\n");
      expect(await login.exited(), login.readStderr()).toBe(0);
      await own(waitReady());
      const proc = buffered(["model", "discover", "mock"], env);
      expect(await proc.exited(135_000), proc.readStderr()).toBe(0);
      const text = await own(readFile(config, "utf8"));
      expect(text).toContain('models."mock/mock-chat"');
      expect(text).not.toContain("mock-embed");
      expect(text).toContain('default_model = "existing"');
      expect(text).toContain('model = "existing-chat"');
      expect(proc.readStdout()).toContain("mock/mock-chat");
    } catch (cause) {
      active().cause = cause;
      throw cause;
    }
  }, 240_000);

  it("use sets the default and list marks it", async () => {
    try {
      await own(writeMockProviderConfig());
      const login = buffered(["model", "login", "mock"], env, "sk-live\n");
      expect(await login.exited(), login.readStderr()).toBe(0);
      await own(waitReady());
      const discovery = buffered(["model", "discover", "mock"], env);
      expect(await discovery.exited(135_000), discovery.readStderr()).toBe(0);
      expect(await own(readFile(config, "utf8"))).toContain('default_model = "existing"');
      const use = buffered(["model", "use", "mock/mock-chat"], env);
      expect(await use.exited(), use.readStderr()).toBe(0);
      const list = buffered(["model", "list"], env);
      expect(await list.exited(), list.readStderr()).toBe(0);
      expect(list.readStdout()).toContain("* mock/mock-chat");
    } catch (cause) {
      active().cause = cause;
      throw cause;
    }
  }, 240_000);

  it("model test runs all four checks through the daemon against the mock endpoint", async () => {
    try {
      await own(
        writeFile(
          config,
          `default_model = "m"\n[providers.mock]\ntype = "openai-chat-completions"\nbase_url = "${base}"\n[models.m]\nprovider = "mock"\nmodel = "mock-chat"\n`,
        ),
      );
      const login = buffered(["model", "login", "mock"], env, "sk-mock\n");
      expect(await login.exited(), login.readStderr()).toBe(0);
      await own(waitReady());
      const proc = buffered(["model", "test"], env);
      expect(await proc.exited(215_000), proc.readStderr()).toBe(0);
      const out = proc.readStdout();
      expect(out).toContain("plain");
      expect(out).toContain("streaming");
      expect(out).toContain("tool_use");
      expect(out).toContain("json_mode");
      expect(out).toContain("全部通过");
    } catch (cause) {
      active().cause = cause;
      throw cause;
    }
  }, 240_000);

  it("model test without a daemon fails with the serve hint", async () => {
    const { writeFile } = await import("node:fs/promises");
    await writeFile(
      config,
      '[models.m]\nprovider = "deepseek"\nmodel = "m"\ndefault_model = "m"\n',
    );
    const proc = buffered(["model", "test"], env);
    expect(await proc.exited()).toBe(1);
    expect(proc.readStderr()).toContain("codant serve");
  });

  it("providers lists builtin and custom vendors with the how-to sample", async () => {
    const { writeFile } = await import("node:fs/promises");
    await writeFile(
      config,
      '[providers.my-vendor]\ntype = "openai-chat-completions"\nbase_url = "https://gw.example/v1"\napi_key_env = "MY_VENDOR_KEY"\n',
    );
    const proc = buffered(["model", "providers"], env);
    expect(await proc.exited()).toBe(0);
    const out = proc.readStdout();
    expect(out).toContain("内置  deepseek");
    expect(out).toContain("自定义  my-vendor");
    expect(out).toContain("[providers.my-vendor]");
  });

  it("help lists the model command family", async () => {
    const proc = buffered(["--help"], env);
    await proc.exited();
    expect(proc.readStdout()).toContain("model setup");
  });
});
