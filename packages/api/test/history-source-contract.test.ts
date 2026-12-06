import { expect, it, vi } from "vitest";
import type { SessionHistoryReader } from "@codant/core/ant";
import type { ScoutRuntimeLike } from "../src/connection-types.js";
import { SessionHistoryRequests } from "../src/history-rpc.js";
import { readSessionHistoryPage } from "../src/history-attachment-client.js";
import {
  sessionHistoryAttachmentReadResponseSchema,
  sessionHistorySourceReadResponseSchema,
} from "../src/history-attachment-protocol.js";
import { sessionHistoryReadResponseSchema } from "../src/session-history-protocol.js";

const source = {
  kind: "zhipuSource" as const,
  lineOffset: 10,
  batchIndex: 0,
  entryIndex: 0,
  field: "link" as const,
  textOffset: 0,
  text: "https://example.invalid/article",
};
const sourceEnd = { kind: "zhipuSourceEnd" as const, lineOffset: 10, valid: true };
const record = {
  kind: "record" as const,
  lineOffset: 10,
  role: "assistant" as const,
  compacted: false,
  valid: true,
};
const cached = {
  cursor: 0,
  done: true,
  progress: { readBytes: 100, totalBytes: 100 },
  fragments: [source, sourceEnd, record],
};
const modern = { ...cached, fragments: [record], attachments: true as const };
const legacy = { ...cached, fragments: [record] };
const supported = { ...cached, attachments: true as const, sourceDetails: true as const };

it("negotiates source history explicitly and falls back without changing its reader", async () => {
  const call = vi.fn(async () => supported);
  expect(await readSessionHistoryPage(call, "reader", 0, { includeSearchSources: true })).toEqual(
    supported,
  );
  expect(call).toHaveBeenCalledWith("session/historyRead", {
    handle: "reader",
    cursor: 0,
    includeAttachments: true,
    includeSearchSources: true,
  });
  const modernOnly = vi.fn(async (_method: string, params: Record<string, unknown>) => {
    if (params.includeSearchSources)
      throw Object.assign(new Error("unsupported"), { code: -32602 });
    return modern;
  });
  expect(
    await readSessionHistoryPage(modernOnly, "reader", 0, { includeSearchSources: true }),
  ).toEqual(modern);
  expect(modernOnly).toHaveBeenCalledTimes(2);
  const old = vi.fn(async (_method: string, params: Record<string, unknown>) => {
    if (params.includeAttachments) throw Object.assign(new Error("unsupported"), { code: -32602 });
    return legacy;
  });
  expect(await readSessionHistoryPage(old, "reader", 0, { includeSearchSources: true })).toEqual(
    legacy,
  );
  expect(old).toHaveBeenCalledTimes(3);
  const malformed = vi.fn(async () => undefined);
  await expect(
    readSessionHistoryPage(malformed, "reader", 0, { includeSearchSources: true }),
  ).rejects.toThrow();
  expect(malformed).toHaveBeenCalledTimes(1);
});

it("requests source fragments only for opted-in history readers", async () => {
  let opened = 0;
  const modes: boolean[] = [];
  const sessions = {
    openHistory: async () =>
      ({
        handle: `reader-${++opened}`,
        id: "session-1",
        source: "sessions",
        size: 100,
        capturedAt: 1,
      }) as SessionHistoryReader,
    readHistory: async (_reader: SessionHistoryReader, _cursor: number, sources = false) => {
      modes.push(sources);
      return sources ? cached : { ...cached, fragments: [record] };
    },
    closeHistory: async () => undefined,
    historyCatalog: async () => {
      throw new Error("unexpected catalog");
    },
  } as unknown as ScoutRuntimeLike["sessions"];
  const frames: { result?: unknown; error?: { code: number; message: string } }[] = [];
  const jobs: Promise<void>[] = [];
  const handler = new SessionHistoryRequests({
    sessions,
    supports: () => true,
    run: (operation, failed) => {
      jobs.push(operation().catch(failed));
    },
    send: (value) => {
      frames.push(value as (typeof frames)[number]);
      return true;
    },
    fail: (_id, code, message) => {
      frames.push({ error: { code, message } });
    },
    failOperation: (_id, error) => {
      throw error;
    },
  });
  const rpc = async (method: string, params: Record<string, unknown>) => {
    expect(handler.handle(`read-${frames.length}`, method, params)).toBe(true);
    await Promise.all(jobs.splice(0));
    const response = frames.at(-1);
    if (response?.error) throw Object.assign(new Error(response.error.message), response.error);
    return response?.result;
  };
  try {
    await rpc("session/historyOpen", { id: "session-1", source: "sessions" });
    const args = { handle: "reader-1", cursor: 0 };
    const before = JSON.stringify(cached);
    expect(
      sessionHistorySourceReadResponseSchema.parse(
        await rpc("session/historyRead", {
          ...args,
          includeAttachments: true,
          includeSearchSources: true,
        }),
      ),
    ).toEqual(supported);
    await rpc("session/historyOpen", { id: "session-1", source: "sessions" });
    const oldArgs = { handle: "reader-2", cursor: 0 };
    expect(
      sessionHistoryAttachmentReadResponseSchema.parse(
        await rpc("session/historyRead", {
          ...oldArgs,
          includeAttachments: true,
        }),
      ),
    ).toEqual(modern);
    expect(
      sessionHistoryReadResponseSchema.parse(await rpc("session/historyRead", oldArgs)),
    ).toEqual(legacy);
    expect(modes).toEqual([true, false, false]);
    expect(JSON.stringify(cached)).toBe(before);
  } finally {
    await handler.dispose();
  }
});
