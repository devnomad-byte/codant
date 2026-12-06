import { EventEmitter } from "node:events";
import type * as nodeFs from "node:fs";
import type * as nodeChildProcess from "node:child_process";
import type * as nodeNet from "node:net";
import type * as nodeModule from "node:module";
import { createElement, useState } from "react";
import { render, Text } from "ink";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type * as apiClient from "@codant/api/client";

// SQLite and daemon I/O are finite in-memory ports. No daemon, database file,
// filesystem cleanup, network, child process, model, or tool is started here.
const f = vi.hoisted(() => ({
  endpoints: [] as ("ready" | "absent")[],
  sockets: [] as { destroyed: boolean; closed: boolean }[],
  sqliteVersion: "3.53.4",
  failClose: false,
  sqliteConstruct: 0,
  sqliteClose: 0,
  sessionRuntime: undefined as unknown,
  mkdir: vi.fn(() => {
    throw new Error("unexpected mkdir");
  }),
  spawn: vi.fn(() => {
    throw new Error("unexpected spawn");
  }),
}));

vi.mock("node:fs", async (original) => ({
  ...(await original<typeof nodeFs>()),
  mkdirSync: f.mkdir,
}));
vi.mock("node:child_process", async (original) => ({
  ...(await original<typeof nodeChildProcess>()),
  spawn: f.spawn,
}));
vi.mock("node:net", async (original) => ({
  ...(await original<typeof nodeNet>()),
  connect: () => {
    const state = f.endpoints.shift();
    if (state === undefined) throw new Error("unexpected daemon probe");
    const socket = new EventEmitter();
    const owner = { destroyed: false, closed: false };
    f.sockets.push(owner);
    Object.assign(socket, {
      destroy: () => {
        if (owner.destroyed) throw new Error("socket destroyed twice");
        owner.destroyed = true;
        queueMicrotask(() => {
          owner.closed = true;
          socket.emit("close");
        });
      },
    });
    queueMicrotask(() =>
      state === "ready"
        ? socket.emit("connect")
        : socket.emit("error", Object.assign(new Error("fixture absent"), { code: "ENOENT" })),
    );
    return socket;
  },
}));
vi.mock("node:module", async (original) => {
  const actual = await original<typeof nodeModule>();
  class MemoryDatabase {
    isOpen = false;
    constructor(path: string, options: { open: boolean; allowExtension: boolean }) {
      expect(path).toBe(":memory:");
      expect(options).toEqual({ open: false, allowExtension: false });
      f.sqliteConstruct++;
    }
    open() {
      this.isOpen = true;
    }
    prepare(sql: string) {
      expect(sql).toBe("SELECT sqlite_version() AS version");
      return { get: () => ({ version: f.sqliteVersion }) };
    }
    close() {
      f.sqliteClose++;
      if (f.failClose) throw new Error("fixture: close not confirmed");
      this.isOpen = false;
    }
  }
  return {
    ...actual,
    createRequire: (url: string | URL) =>
      new Proxy(actual.createRequire(url), {
        apply(target, thisArg, args: unknown[]) {
          if (args[0] === "node:sqlite") return { DatabaseSync: MemoryDatabase };
          return Reflect.apply(target, thisArg, args);
        },
      }),
  };
});
vi.mock("@codant/api/client", async (original) => ({
  ...(await original<typeof apiClient>()),
  ...(await import("../../core/src/sqlite-runtime.js")),
}));
vi.mock("@codant/api/local-clipboard", () => ({
  LocalClipboard: class {
    async close() {}
    copy() {
      throw new Error("unexpected clipboard access");
    }
  },
}));
vi.mock("../src/tui/root.js", () => ({
  Root: ({ sqliteRuntime }: { sqliteRuntime: unknown }) => {
    f.sessionRuntime = sqliteRuntime;
    return null;
  },
}));

import { SqliteRuntime } from "@codant/api/client";
import { ensureDaemon } from "../src/daemon-spawn.js";
import { TuiDaemonClient } from "../src/tui/connection.js";
import { useDaemon } from "../src/tui/useDaemon.js";
import { startSession } from "../src/tui/session.js";
import { fakeStdin, StandardTarget } from "./tui/streams.js";

beforeEach(() => {
  f.endpoints.length = 0;
  f.sockets.length = 0;
  f.sqliteVersion = "3.53.4";
  f.failClose = false;
  f.sqliteConstruct = 0;
  f.sqliteClose = 0;
  f.sessionRuntime = undefined;
  f.mkdir.mockClear();
  f.spawn.mockClear();
  vi.stubEnv("CODANT_DATA_DIR", "D:/codant-test-fixtures/temp/sqlite-preflight-ram");
});
afterEach(async () => {
  await Promise.resolve();
  expect(f.endpoints).toEqual([]);
  expect(f.sockets.every((socket) => socket.destroyed && socket.closed)).toBe(true);
  expect(f.mkdir).not.toHaveBeenCalled();
  expect(f.spawn).not.toHaveBeenCalled();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

it("uses a ready daemon without probing local SQLite", async () => {
  f.endpoints.push("ready");
  f.failClose = true;
  expect(await ensureDaemon({ sqliteRuntime: new SqliteRuntime() })).toBe("existing");
  expect(f.sqliteConstruct).toBe(0);
});

it("does not spawn when the daemon is absent and SQLite is outdated", async () => {
  f.endpoints.push("absent");
  f.sqliteVersion = "3.53.3";
  const runtime = new SqliteRuntime();
  await expect(ensureDaemon({ sqliteRuntime: runtime })).rejects.toMatchObject({
    reason: "outdated",
    owner: runtime,
  });
  expect(f.sqliteConstruct).toBe(1);
  expect(f.sqliteClose).toBe(1);
  expect(() => runtime.assertClosed()).not.toThrow();
});

it("retains the unclosed owner across TUI bootstrap retries and shows the upgrade guidance", async () => {
  f.endpoints.push("absent", "absent");
  f.failClose = true;
  vi.spyOn(TuiDaemonClient.prototype, "connect").mockRejectedValue(new Error("fixture absent"));
  const notices: string[] = [];
  function Probe({ endpoint }: { endpoint: string }) {
    const [message, setMessage] = useState("");
    const daemon = useDaemon((event) => {
      if (event.kind === "system") {
        notices.push(event.text);
        setMessage(event.text);
      }
    }, endpoint);
    return createElement(Text, {}, `${daemon.state.status}\n${message}`);
  }
  const input = fakeStdin();
  const output = new StandardTarget(160, 24);
  const errors = new StandardTarget(160, 24);
  const closed = [input, output, errors].map(
    (stream) => new Promise<void>((resolve) => stream.once("close", resolve)),
  );
  const app = render(createElement(Probe, { endpoint: "fixture-1" }), {
    stdin: input,
    stdout: output as unknown as NodeJS.WriteStream,
    stderr: errors as unknown as NodeJS.WriteStream,
    interactive: false,
    patchConsole: false,
    exitOnCtrlC: false,
  });
  const appExit = app.waitUntilExit();
  let unmounted = false;
  try {
    await vi.waitFor(() =>
      expect(notices.filter((text) => text.includes("SQLite 安全检查")).length).toBe(1),
    );
    app.rerender(createElement(Probe, { endpoint: "fixture-2" }));
    await vi.waitFor(() =>
      expect(notices.filter((text) => text.includes("SQLite 安全检查")).length).toBe(2),
    );
    expect(f.sqliteConstruct).toBe(1);
    expect(f.sqliteClose).toBe(1);
    app.unmount();
    unmounted = true;
    await appExit;
    expect(output.bytes).toContain("SQLite 安全检查未确认");
    expect(output.bytes).toContain("更新 Codant 安装包或 Node.js");
    expect(output.bytes.split("\n").find((line) => line.includes("SQLite"))).toMatchInlineSnapshot(
      '"后台服务启动未确认：本地 SQLite 安全检查未确认，未打开任务库；请更新 Codant 安装包或 Node.js 后重启。"',
    );
  } finally {
    try {
      if (!unmounted) app.unmount();
      await appExit;
    } finally {
      input.destroy();
      output.destroy();
      errors.destroy();
      await Promise.all(closed);
    }
  }
});

it("reports an unclosed original probe through session close and does not probe after exit", async () => {
  f.failClose = true;
  const input = fakeStdin();
  const output = new StandardTarget(160, 24);
  const closed = [input, output].map(
    (stream) => new Promise<void>((resolve) => stream.once("close", resolve)),
  );
  const closing = { current: false };
  const handle = startSession({
    stdin: input,
    stdout: output as unknown as NodeJS.WriteStream,
    options: { animation: false, ascii: true },
    version: "RAM fixture",
    cwd: () => "D:/codant-test-fixtures/temp/sqlite-preflight-ram",
    closing,
    onExit: () => {
      throw new Error("unexpected exit callback");
    },
    onFatal: () => {
      throw new Error("unexpected fatal callback");
    },
  });
  const exit = handle.waitUntilExit();
  try {
    await vi.waitFor(() => expect(f.sessionRuntime).toBeInstanceOf(SqliteRuntime));
    const owner = f.sessionRuntime as SqliteRuntime;
    let first: unknown;
    try {
      owner.assertAvailable();
    } catch (error) {
      first = error;
    }
    expect(first).toMatchObject({ reason: "unverified", owner });
    closing.current = true;
    const stop = vi.spyOn(owner, "stop");
    const resources = handle.closeResources();
    expect(stop).toHaveBeenCalledOnce();
    f.endpoints.push("absent");
    const latePreflight = ensureDaemon({ sqliteRuntime: owner });
    const lateAssertion = expect(latePreflight).rejects.toBe(first);
    await expect(resources).rejects.toMatchObject({
      message: "本地资源关闭未确认",
      errors: [expect.objectContaining({ reason: "unverified", owner, cause: first })],
    });
    await lateAssertion;
    expect(f.sqliteConstruct).toBe(1);
    expect(f.sqliteClose).toBe(1);
  } finally {
    handle.unmount();
    try {
      await exit;
    } finally {
      input.destroy();
      output.destroy();
      await Promise.all(closed);
    }
  }
});
