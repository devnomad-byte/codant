import { afterEach, describe, expect, it, vi } from "vitest";
import type { SessionHistoryReader } from "@codant/core/ant";

import { SessionHistoryRequests } from "../src/history-rpc.js";
import { readSessionHistoryPage } from "../src/history-attachment-client.js";
import { sessionHistoryAttachmentReadResponseSchema } from "../src/history-attachment-protocol.js";
import type { SessionHistoryAttachmentReadResponse } from "../src/history-attachment-protocol.js";
import { sessionHistoryReadResponseSchema } from "../src/protocol.js";
import type { ScoutRuntimeLike } from "../src/connection-types.js";
import { copyHistoryField } from "../src/history-copy.js";
import type { McpDaemonOwner } from "../src/mcp-daemon-owner.js";
import type * as McpDaemonModule from "../src/mcp-daemon-owner.js";
import { createMcpSessionTool } from "../src/mcp-session-tool.js";
import { McpRequestContext } from "../src/mcp-stdio.js";

const connection = vi.hoisted(() => ({ connect: vi.fn() }));
vi.mock("node:net", () => ({
  createConnection: () => {
    throw new Error("Real sockets forbidden");
  },
}));
vi.mock("../src/mcp-daemon-owner.js", async (original) => ({
  ...(await original<typeof McpDaemonModule>()),
  connectMcpDaemon: connection.connect,
}));
afterEach(() => {
  connection.connect.mockReset();
  vi.restoreAllMocks();
});

type Fragment = SessionHistoryAttachmentReadResponse["fragments"][number];
const attachment = (text: string, textOffset = 0): Fragment => ({
  kind: "attachment",
  lineOffset: 0,
  group: "facts",
  index: 0,
  field: "text",
  textOffset,
  text,
});
const itemEnd: Fragment = {
  kind: "attachmentEnd",
  lineOffset: 0,
  group: "facts",
  index: 0,
  valid: true,
};
const record: Fragment = {
  kind: "record",
  lineOffset: 0,
  role: "system",
  compacted: false,
  valid: true,
};
const ordinary: Fragment = {
  kind: "text",
  lineOffset: 0,
  role: "system",
  field: "content",
  textOffset: 0,
  text: "saved ordinary text",
};
const page = (fragments: readonly Fragment[], cursor = 0, done = true) => ({
  attachments: true as const,
  cursor,
  ...(done ? {} : { nextCursor: cursor + 1 }),
  done,
  progress: { readBytes: (cursor + 1) * 100, totalBytes: 1000 },
  fragments,
});

// RAM transport owners expose only the operations reached by read-only history paths.
// A mutation or observer request fails instead of opening a daemon or executing tools.
function owner(call: McpDaemonOwner["call"]): McpDaemonOwner {
  let current = true;
  return {
    call,
    isCurrent: () => current,
    close: async () => {
      current = false;
    },
    negotiated: {},
    initialization: {},
    supported: true,
    supportsImageInput: false,
    supportsFileInput: false,
    supportsInit: false,
    supportsPermissionCeiling: false,
    firstCloseFailure: undefined,
    selectedSessionId: undefined,
    sessionScene: {},
    isNotSent: () => false,
    observe: () => {
      throw new Error("Unexpected observer");
    },
    observeAccepted: () => {
      throw new Error("Unexpected submission observer");
    },
  } as McpDaemonOwner;
}

describe("WIKI018 public history attachment contract", () => {
  it("projects one cached cursor for old and opt-in peers and preserves strict fallback and MCP selection", async () => {
    const complete = page([ordinary, attachment("saved file body"), itemEnd, record]);
    const { attachments: marker, ...cached } = complete;
    expect(marker).toBe(true);
    const before = JSON.stringify(cached);
    const reader = {
      handle: "memory-reader",
      id: "session-1",
      source: "sessions",
      size: 1000,
      capturedAt: 10,
    } as SessionHistoryReader;
    const reads: number[] = [],
      frames: unknown[] = [],
      jobs: Promise<void>[] = [];
    let released = 0;
    const denied = async (): Promise<never> => {
      throw new Error("Unexpected runtime mutation");
    };
    const sessions: ScoutRuntimeLike["sessions"] = {
      start: denied,
      send: denied,
      refresh: denied,
      exit: denied,
      resume: denied,
      listSaved: denied,
      compact: denied,
      historyCatalog: denied,
      openHistory: async () => reader,
      readHistory: async (original, cursor) => {
        expect(original).toBe(reader);
        reads.push(cursor);
        return cached;
      },
      closeHistory: async (original) => {
        expect(original).toBe(reader);
        released++;
      },
    };
    const handler = new SessionHistoryRequests({
      sessions,
      supports: () => true,
      run: (operation, failed) => {
        jobs.push(operation().catch(failed));
      },
      send: (value) => {
        frames.push(value);
        return true;
      },
      fail: (id, code, message) => {
        frames.push({ jsonrpc: "2.0", id, error: { code, message } });
      },
      failOperation: (_id, error) => {
        throw error;
      },
    });
    const rpc = async (method: string, params: Record<string, unknown>): Promise<unknown> => {
      const id = `read-${frames.length}`;
      expect(handler.handle(id, method, params)).toBe(true);
      await Promise.all(jobs.splice(0));
      const frame = frames.at(-1) as {
        result?: unknown;
        error?: { code: number; message: string };
      };
      if (frame.error)
        throw Object.assign(new Error(frame.error.message), { code: frame.error.code });
      return frame.result;
    };
    try {
      await rpc("session/historyOpen", { id: "session-1", source: "sessions" });
      const modern = await readSessionHistoryPage(rpc, reader.handle, 0);
      expect(modern).toEqual(complete);
      const legacy = sessionHistoryReadResponseSchema.parse(
        await rpc("session/historyRead", { handle: reader.handle, cursor: 0 }),
      );
      expect(legacy.fragments).toEqual([ordinary, record]);
      expect(sessionHistoryReadResponseSchema.safeParse(modern).success).toBe(false);
      expect(reads).toEqual([0, 0]);
      expect(JSON.stringify(cached)).toBe(before);
      expect(
        frames.every((value) => Buffer.byteLength(JSON.stringify(value) + "\n") <= 16 * 1024),
      ).toBe(true);

      const oldCalls: Record<string, unknown>[] = [];
      expect(
        await readSessionHistoryPage(
          async (_method, params) => {
            oldCalls.push(params);
            if (params.includeAttachments)
              throw Object.assign(new Error("unsupported params"), { code: -32602 });
            return legacy;
          },
          reader.handle,
          0,
        ),
      ).toEqual(legacy);
      expect(oldCalls).toEqual([
        { handle: reader.handle, cursor: 0, includeAttachments: true },
        { handle: reader.handle, cursor: 0 },
      ]);
      for (const problem of [
        Object.assign(new Error("server failure"), { code: -32000 }),
        new Error("text -32602 is not a structured RPC error"),
      ]) {
        const call = vi.fn(async () => {
          throw problem;
        });
        await expect(readSessionHistoryPage(call, reader.handle, 0)).rejects.toBe(problem);
        expect(call).toHaveBeenCalledTimes(1);
      }
      const malformed = vi.fn(async () => legacy);
      await expect(readSessionHistoryPage(malformed, reader.handle, 0)).rejects.toThrow();
      expect(malformed).toHaveBeenCalledTimes(1);

      const mcpOwner = owner(rpc),
        tool = createMcpSessionTool(mcpOwner);
      try {
        for (const optIn of [false, true]) {
          const context = new McpRequestContext("confirm", () => true);
          try {
            const result = await tool.handle(
              {
                action: "historyRead",
                handle: reader.handle,
                cursor: 0,
                ...(optIn ? { includeAttachments: true } : {}),
              },
              context,
            );
            expect(result.isError).toBeUndefined();
            const entries = result.content as { type: string; text: string }[];
            const value: unknown = JSON.parse(entries[0]?.text ?? "null");
            expect(
              (optIn
                ? sessionHistoryAttachmentReadResponseSchema
                : sessionHistoryReadResponseSchema
              ).parse(value),
            ).toEqual(optIn ? complete : legacy);
          } finally {
            await context.settle();
          }
        }
      } finally {
        await mcpOwner.close();
      }
    } finally {
      await handler.dispose();
    }
    expect(released).toBe(1);
  });

  it("copies a whole saved attachment only after its item and record end, always closing the independent source", async () => {
    const head = "saved file body ".repeat(700),
      tail = "😀 end of saved file";
    const selection = {
      id: "session-1",
      source: "sessions" as const,
      lineOffset: 0,
      field: "text" as const,
      attachment: { group: "facts" as const, index: 0 },
      role: "system" as const,
      visible: [{ textOffset: head.length, text: "😀 end" }],
    };
    const variants: { fragments: Fragment[][]; accepted: boolean }[] = [
      {
        fragments: [[attachment(head)], [attachment(tail, head.length), itemEnd], [record]],
        accepted: true,
      },
      {
        fragments: [[attachment(head)], [attachment(tail, head.length)], [record]],
        accepted: false,
      },
      {
        fragments: [
          [attachment(head)],
          [attachment(tail, head.length), { ...itemEnd, valid: false }],
          [record],
        ],
        accepted: false,
      },
      {
        fragments: [
          [attachment(head)],
          [attachment(tail, head.length), itemEnd],
          [{ ...record, valid: false }],
        ],
        accepted: false,
      },
    ];
    for (const variant of variants) {
      const methods: string[] = [],
        cursors: number[] = [];
      const independent = owner(async (method, params) => {
        methods.push(method);
        if (method === "session/historyOpen")
          return {
            handle: "copy-reader",
            id: "session-1",
            source: "sessions",
            size: 1000,
            capturedAt: 11,
          };
        if (method === "session/historyRead") {
          expect(params.includeAttachments).toBe(true);
          const cursor = Number(params.cursor);
          cursors.push(cursor);
          const fragments = variant.fragments[cursor];
          if (!fragments) throw new Error("Unexpected cursor");
          return page(fragments, cursor, cursor === variant.fragments.length - 1);
        }
        if (method === "session/historyClose") {
          expect(params.handle).toBe("copy-reader");
          return { ok: true };
        }
        throw new Error("Unexpected independent history request");
      });
      connection.connect.mockResolvedValueOnce(independent);
      try {
        if (variant.accepted) {
          expect(await copyHistoryField(selection)).toEqual({
            text: head + tail,
            size: 1000,
            capturedAt: 11,
          });
          expect(cursors).toEqual([0, 1, 2]);
        } else await expect(copyHistoryField(selection)).rejects.toThrow();
        expect(methods.at(-1)).toBe("session/historyClose");
        expect(independent.isCurrent()).toBe(false);
      } finally {
        await independent.close();
      }
    }
    expect(connection.connect).toHaveBeenCalledTimes(variants.length);
  });
});
