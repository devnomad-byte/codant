import { EventEmitter } from "node:events";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  copyHistoryField,
  HistoryCopyCloseError,
  type HistoryCopySelection,
} from "../src/history-copy.js";
import { connectMcpDaemon } from "../src/mcp-daemon-owner.js";
import { ConnectionProtocol } from "../src/protocol-initialization.js";
import type { SessionHistoryReadResponse } from "../src/protocol.js";

const net = vi.hoisted(() => ({ createConnection: vi.fn() }));
vi.mock("node:net", () => net);
type Request = { id: string; method: string; params: Record<string, unknown> };
type Fragment = SessionHistoryReadResponse["fragments"][number];
const selection: HistoryCopySelection = {
  id: "session-copy",
  source: "sessions",
  lineOffset: 0,
  field: "content",
  role: "assistant",
  visible: [{ textOffset: 0, text: "hello" }],
};
const record: Extract<Fragment, { kind: "record" }> = {
  kind: "record",
  lineOffset: 0,
  role: "assistant",
  valid: true,
  compacted: false,
};
const text = (value: string, textOffset = 0): Extract<Fragment, { kind: "text" }> => ({
  kind: "text",
  lineOffset: 0,
  role: "assistant",
  field: "content",
  textOffset,
  text: value,
});

/** Only the socket IO is substituted. Handshake, transport ownership and all history schemas are real. */
class MemorySocket extends EventEmitter {
  readonly writableLength = 0;
  destroyed = false;
  physicallyClosed = false;
  readonly requests: Request[] = [];
  readonly protocol: ConnectionProtocol;
  constructor(
    readonly pages: Fragment[][],
    readonly options: {
      closeError?: boolean;
      onRead?: () => void;
      onHistoryClose?: () => void;
      deferConnect?: boolean;
    } = {},
  ) {
    super();
    this.protocol = new ConnectionProtocol({
      instanceId: "00000000-0000-4000-8000-000000000015",
      available: () => ({
        runtime: true,
        history: true,
        shutdown: true,
        submission: true,
        queries: true,
        inputQueue: true,
        permissionCeiling: true,
      }),
      connectApprovals: () => {},
      onInitialized: () => {},
      send: (value) => {
        this.send(value);
        return true;
      },
      fail: (id, code, message) => this.send({ jsonrpc: "2.0", id, error: { code, message } }),
      failOperation: (_id, error) => {
        throw error;
      },
    });
  }
  send(value: unknown): void {
    queueMicrotask(() => {
      if (!this.destroyed) this.emit("data", Buffer.from(JSON.stringify(value) + "\n"));
    });
  }
  write(frame: string, callback: (error?: Error | null) => void): boolean {
    const request = JSON.parse(frame) as Request;
    this.requests.push(request);
    queueMicrotask(() => callback());
    if (request.method === "daemon/initialize")
      this.protocol.initialize(request.id, request.params);
    else if (request.method === "session/historyOpen")
      this.send({
        jsonrpc: "2.0",
        id: request.id,
        result: {
          handle: "original-reader",
          id: request.params.id,
          source: request.params.source,
          size: 30_000,
          capturedAt: 123,
        },
      });
    else if (request.method === "session/historyRead") {
      this.options.onRead?.();
      const cursor = Number(request.params.cursor),
        done = cursor === this.pages.length - 1;
      this.send({
        jsonrpc: "2.0",
        id: request.id,
        result: {
          cursor,
          ...(done ? {} : { nextCursor: cursor + 1 }),
          done,
          progress: { readBytes: (cursor + 1) * 100, totalBytes: 30_000 },
          fragments: this.pages[cursor],
        },
      });
    } else if (request.method === "session/historyClose") {
      this.options.onHistoryClose?.();
      this.send({
        jsonrpc: "2.0",
        id: request.id,
        ...(this.options.closeError
          ? { error: { code: -32000, message: "original reader close failed" } }
          : { result: { ok: true } }),
      });
    } else throw new Error("Unexpected business request");
    return true;
  }
  destroy(): this {
    if (!this.destroyed) {
      this.destroyed = true;
      queueMicrotask(() => {
        this.physicallyClosed = true;
        this.emit("close");
      });
    }
    return this;
  }
}
function fixture(
  pages: Fragment[][],
  options?: ConstructorParameters<typeof MemorySocket>[1],
): MemorySocket {
  const socket = new MemorySocket(pages, options);
  net.createConnection.mockImplementationOnce(() => {
    if (!socket.options.deferConnect) queueMicrotask(() => socket.emit("connect"));
    return socket;
  });
  return socket;
}
afterEach(() => net.createConnection.mockReset());

describe("WIKI-015 independent complete history source", () => {
  it("reads continuous pages to the valid record and closes only its independent owner", async () => {
    const original = fixture([]);
    const originalOwner = await connectMcpDaemon();
    const first = "x".repeat(6_000),
      second = "😀\r\n" + "y".repeat(6_000);
    const copy = fixture([[text(first)], [text(second, first.length)], [record]]);
    try {
      expect(
        await copyHistoryField({
          ...selection,
          visible: [{ textOffset: first.length, text: "😀\r\n" }],
        }),
      ).toEqual({ text: first + second, capturedAt: 123, size: 30_000 });
      expect(
        copy.requests.filter((r) => r.method === "session/historyRead").map((r) => r.params.cursor),
      ).toEqual([0, 1, 2]);
      expect(copy.requests.at(-1)?.method).toBe("session/historyClose");
      expect(copy.physicallyClosed).toBe(true);
      expect(originalOwner.isCurrent()).toBe(true);
      expect(original.requests.some((r) => r.method.startsWith("session/history"))).toBe(false);
    } finally {
      await originalOwner.close();
    }
  });
  it("reads the exact archived tool argument field rather than display hints", async () => {
    fixture([
      [
        { ...text(' {\n"a":1\n}'), kind: "text", field: "toolCalls.arguments", toolIndex: 2 },
        record,
      ],
    ]);
    const result = await copyHistoryField({
      ...selection,
      source: "archives",
      field: "toolCalls.arguments",
      toolIndex: 2,
      visible: [{ textOffset: 3, text: '"a":1' }],
    });
    expect(result.text).toBe(' {\n"a":1\n}');
  });
  it.each([
    [[text("hello", 1), record]],
    [[text("hello"), { ...record, kind: "record", valid: false }]],
    [[text("changed"), record]],
  ] as Fragment[][][])(
    "rejects incomplete, invalid or replaced source with original cleanup",
    async (page) => {
      const socket = fixture([page]);
      await expect(copyHistoryField(selection)).rejects.toThrow();
      expect(socket.requests.at(-1)?.method).toBe("session/historyClose");
      expect(socket.physicallyClosed).toBe(true);
    },
  );
  it("retains read and reader-close errors together with the same owner", async () => {
    const socket = fixture([[text("changed"), record]], { closeError: true });
    const error = await copyHistoryField(selection).catch((cause: unknown) => cause);
    expect(error).toBeInstanceOf(HistoryCopyCloseError);
    if (!(error instanceof HistoryCopyCloseError)) throw new Error("Expected original close owner");
    expect(error.errors).toHaveLength(2);
    expect(error.owner.isCurrent()).toBe(false);
    await error.closeOriginal();
    expect(socket.physicallyClosed).toBe(true);
  });
  it("aborts the real pending transport and retains the cancellation without replay", async () => {
    const controller = new AbortController(),
      reason = new Error("leave copy panel");
    const socket = fixture([[text("hello"), record]], { onRead: () => controller.abort(reason) });
    const error = await copyHistoryField(selection, { signal: controller.signal }).catch(
      (cause: unknown) => cause,
    );
    expect(error).toBeInstanceOf(HistoryCopyCloseError);
    if (!(error instanceof HistoryCopyCloseError)) throw new Error("Expected cancelled owner");
    expect(error.errors).toContain(reason);
    expect(socket.physicallyClosed).toBe(true);
    expect(net.createConnection).toHaveBeenCalledTimes(1);
  });
  it("supports cancellation before and during initialization without losing its socket", async () => {
    const before = new AbortController();
    before.abort(new Error("before"));
    await expect(copyHistoryField(selection, { signal: before.signal })).rejects.toThrow("before");
    expect(net.createConnection).not.toHaveBeenCalled();
    const during = new AbortController(),
      socket = fixture([], { deferConnect: true });
    const pending = copyHistoryField(selection, { signal: during.signal });
    during.abort(new Error("during"));
    await expect(pending).rejects.toThrow("during");
    expect(socket.physicallyClosed).toBe(true);
  });
  it("does not return late success when cancelled while the original reader closes", async () => {
    const controller = new AbortController();
    const socket = fixture([[text("hello"), record]], {
      onHistoryClose: () => controller.abort(new Error("cancel during close")),
    });
    await expect(copyHistoryField(selection, { signal: controller.signal })).rejects.toThrow(
      "cancel during close",
    );
    expect(socket.physicallyClosed).toBe(true);
  });
});
