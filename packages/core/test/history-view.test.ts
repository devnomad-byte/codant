import * as fs from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { estimateTokens } from "../src/ant/context.js";
import { projectHistory } from "../src/context/history-view.js";
import { AntRegistry } from "../src/ant/registry.js";
import { SessionManager } from "../src/ant/session.js";
import { PheromoneBus } from "../src/bus/bus.js";
import { FakeClock } from "../src/bus/clock.js";
import { HookEngine } from "../src/hooks.js";
import { ModelClient } from "../src/model/client.js";
import { ConfigError } from "../src/model/types.js";
import type { NeutralMessage } from "../src/model/types.js";

const probe = vi.hoisted(() => ({
  path: "",
  closedReads: 0,
  afterRead: undefined as (() => void) | undefined,
}));
// File IO remains real; interrupt only after the real read handle has closed.
vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof fs>();
  return {
    ...actual,
    open: async (...args: Parameters<typeof actual.open>) => {
      const handle = await actual.open(...args);
      if (args[0] === probe.path) {
        const close = handle.close.bind(handle);
        vi.spyOn(handle, "close").mockImplementation(async () => {
          await close();
          probe.closedReads += 1;
          probe.afterRead?.();
        });
      }
      return handle;
    },
  };
});
vi.mock("../src/ant/git-info.js", () => ({
  collectGitInfo: async () => undefined,
  gitContextLine: () => undefined,
}));

const managers: SessionManager[] = [];
afterEach(async () => {
  probe.afterRead = undefined;
  probe.path = "";
  probe.closedReads = 0;
  for (const manager of managers.splice(0)) await manager.drain();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

const UNKNOWN = "[工具调用未完成；执行结果未知，请先核查，勿盲目重试]";
function call(callId = "a", name = "read_file") {
  return { callId, name, arguments: '{"path":"note.txt"}' };
}
function assistant(calls = [call()]): NeutralMessage {
  return { role: "assistant", content: "", toolCalls: calls, searchCalls: [] };
}
function result(toolCallId = "a", content = "OBSERVED"): NeutralMessage {
  return { role: "tool", toolCallId, name: "read_file", content };
}
const user: NeutralMessage = { role: "user", content: "continue" };

describe("request-only history projection", () => {
  it("preserves a complete batch and hosted metadata without modifying references", () => {
    const raw = [assistant(), result(), user];
    const view = projectHistory(raw, 10_000);
    expect(view.history).toEqual(raw);
    expect(view.history[0]).toBe(raw[0]);
    expect(view.history[1]).toBe(raw[1]);
    expect(view.dropped).toBe(0);
    expect(view.repaired).toBe(0);
  });

  it("fills missing results before the interruption marker without mutating raw history", () => {
    const raw = Object.freeze([
      Object.freeze(assistant()),
      { role: "system" as const, content: "中断" },
      user,
    ]);
    const original = structuredClone(raw);
    expect(projectHistory(raw, 10_000).history).toEqual([
      raw[0],
      result("a", UNKNOWN),
      raw[1],
      user,
    ]);
    expect(raw).toEqual(original);
    expect(projectHistory(raw, 10_000).repaired).toBe(1);
  });

  it("preserves observed results while filling the unanswered part of a batch", () => {
    const raw = [assistant([call("a"), call("b")]), result("a"), user];
    expect(projectHistory(raw, 10_000).history).toEqual([
      raw[0],
      raw[1],
      result("b", UNKNOWN),
      user,
    ]);
  });

  it("excludes orphan and duplicate results from the view only", () => {
    const raw = [assistant(), result(), result("a", "DUPLICATE"), user, result("z", "ORPHAN")];
    const view = projectHistory(raw, 10_000);
    expect(view.history).toEqual([raw[0], raw[1], user]);
    expect(view.dropped).toBe(2);
    expect(raw).toHaveLength(5);
  });

  it("does not borrow a later batch's result when call IDs are reused", () => {
    const raw = [assistant(), user, assistant(), result("a", "LATER")];
    expect(projectHistory(raw, 10_000).history).toEqual([
      raw[0],
      result("a", UNKNOWN),
      user,
      raw[2],
      raw[3],
    ]);
  });

  it.each(["empty-id", "duplicate-id", "empty-name"])(
    "rejects %s before model dispatch",
    (kind) => {
      const calls =
        kind === "empty-id"
          ? [call("")]
          : kind === "empty-name"
            ? [call("a", "")]
            : [call(), call()];
      expect(() => projectHistory([assistant(calls), user], 10_000)).toThrow(ConfigError);
    },
  );

  it("charges the repaired batch before trimming it atomically", () => {
    const raw = [assistant(), user];
    const budget = raw.reduce(
      (total, message) => total + estimateTokens(JSON.stringify(message)),
      0,
    );
    const view = projectHistory(raw, budget);
    expect(view.history).toEqual([user]);
    expect(view.dropped).toBe(1);
    expect(view.repaired).toBe(0);
  });

  it("is deterministic and its normalized messages are idempotent", () => {
    const raw = [assistant(), user];
    const first = projectHistory(raw, 10_000);
    expect(projectHistory(raw, 10_000)).toEqual(first);
    expect(projectHistory(first.history, 10_000).history).toEqual(first.history);
    expect(raw).toEqual([assistant(), user]);
  });
});

interface WireMessage {
  role: string;
  content?: string;
  tool_calls?: { id: string }[];
  tool_call_id?: string;
}

describe("real Session / Worker interruption and next request", () => {
  it.each(["before-read", "after-read"])(
    "repairs only the next model view at %s",
    async (stage) => {
      const root = await fs.mkdtemp(join(tmpdir(), "codant-history-view-"));
      const workspace = join(root, "workspace");
      const home = join(root, "home");
      await fs.mkdir(join(workspace, ".git"), { recursive: true });
      const note = join(workspace, "note.txt");
      await fs.writeFile(note, "SAFE_FIXED_READ\n");
      probe.path = await fs.realpath(note);
      vi.stubEnv("CODANT_DATA_DIR", home);
      const configFile = join(root, "config.toml");
      await fs.writeFile(
        configFile,
        'default_model="fixture"\n[providers.fixture]\ntype="openai-chat-completions"\n' +
          'base_url="http://127.0.0.1:11434/v1"\nauth="none"\nrequest_max_retries=0\n' +
          '[models.fixture]\nprovider="fixture"\nmodel="fixture"\ncontext_window=32768\n',
      );
      const requests: { messages: WireMessage[] }[] = [];
      const fetchImpl: typeof fetch = async (_url, init) => {
        if (typeof init?.body !== "string") throw new Error("Missing fixture request");
        requests.push(JSON.parse(init.body) as { messages: WireMessage[] });
        if (requests.length > 3) throw new Error("Unexpected fixture request");
        const toolTurn = requests.length === 2;
        const delta = toolTurn
          ? {
              tool_calls: [
                {
                  index: 0,
                  id: "pending",
                  type: "function",
                  function: {
                    name: "read_file",
                    arguments: '{"path":"note.txt"}',
                  },
                },
              ],
            }
          : { content: "done" };
        const chunk = {
          model: "fixture",
          choices: [{ delta, finish_reason: toolTurn ? "tool_calls" : "stop" }],
        };
        return new Response(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`, {
          headers: { "content-type": "text/event-stream" },
        });
      };
      let armed = false;
      const interruptions: ReturnType<SessionManager["interrupt"]>[] = [];
      const manager = new SessionManager({
        bus: new PheromoneBus(new FakeClock()),
        registry: new AntRegistry(),
        modelClient: new ModelClient({ configFile, fetchImpl }),
        hooks: new HookEngine(undefined),
        createSink: (sessionId) => ({
          emit: (event) => {
            if (armed && stage === "before-read" && event.type === "tool/started") {
              armed = false;
              interruptions.push(manager.interrupt(sessionId));
            }
          },
        }),
      });
      managers.push(manager);
      const session = await manager.start(workspace);
      expect(await manager.send(session.id, "hello")).toBe("done");
      const path = join(home, "sessions", `${session.id}.jsonl`);
      const prefix = await fs.readFile(path, "utf8");
      armed = true;
      if (stage === "after-read")
        probe.afterRead = () => {
          if (!armed) return;
          armed = false;
          interruptions.push(manager.interrupt(session.id));
        };
      const interrupted = await manager
        .send(session.id, "read note")
        .catch((error: unknown) => error);
      expect(interrupted).toBeInstanceOf(Error);
      expect(requests).toHaveLength(2);
      expect(interruptions).toHaveLength(1);
      expect(await interruptions[0]).toMatchObject({ ok: true });
      expect(probe.closedReads).toBe(stage === "after-read" ? 1 : 0);
      expect(
        session.history.some(
          (m) => m.role === "assistant" && m.toolCalls?.[0]?.callId === "pending",
        ),
      ).toBe(true);
      expect(session.history.some((m) => m.role === "tool" && m.toolCallId === "pending")).toBe(
        false,
      );
      expect(await fs.readFile(path, "utf8")).toBe(prefix);
      const raw = structuredClone(session.history);
      armed = false;
      probe.afterRead = undefined;
      expect(await manager.send(session.id, "continue")).toBe("done");
      expect(requests).toHaveLength(3);
      const messages = requests[2]?.messages ?? [];
      const index = messages.findIndex((m) => m.tool_calls?.[0]?.id === "pending");
      expect(index).toBeGreaterThanOrEqual(0);
      expect(messages[index + 1]).toMatchObject({
        role: "tool",
        tool_call_id: "pending",
        content: UNKNOWN,
      });
      expect(messages.filter((m) => m.tool_call_id === "pending")).toHaveLength(1);
      expect(messages.some((m) => m.role === "user" && m.content === "continue")).toBe(true);
      expect(messages.some((m) => m.role === "system" && m.content?.includes("配对修复"))).toBe(
        true,
      );
      expect(session.history.slice(0, raw.length)).toEqual(raw);
      expect(session.history.some((m) => m.content === UNKNOWN)).toBe(false);
      const persisted = await fs.readFile(path, "utf8");
      expect(persisted.startsWith(prefix)).toBe(true);
      expect(persisted).not.toContain(UNKNOWN);
    },
  );
});
