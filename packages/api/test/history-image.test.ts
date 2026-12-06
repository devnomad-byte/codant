import { createHash } from "node:crypto";
import type { SessionHistoryReader } from "@codant/core/ant";
import { describe, expect, it, vi } from "vitest";
import type { ScoutRuntimeLike } from "../src/connection-types.js";
import {
  readSessionHistoryImage,
  supportsSessionHistoryImages,
} from "../src/history-attachment-client.js";
import {
  HISTORY_IMAGE_CHUNK_BYTES,
  sessionHistoryImageResponseSchema,
} from "../src/history-attachment-protocol.js";
import { SessionHistoryRequests } from "../src/history-rpc.js";

const method = "session/historyImage";
const position = { lineOffset: 24, partIndex: 1 };
// A RAM image-loader result. Original file and raster validation belong to the core reader.
const image = {
  bytes: Buffer.alloc(HISTORY_IMAGE_CHUNK_BYTES + 3, 0x6c),
  mime: "image/png" as const,
};
const digest = createHash("sha256").update(image.bytes).digest("hex");

type ReadImage = NonNullable<ScoutRuntimeLike["sessions"]["readHistoryImage"]>;
type Frame =
  | { id: string; result: unknown }
  | { id: string; error: { code?: number | undefined; message: string } };

function memoryPeer(handle: string, readImage?: ReadImage) {
  const reader = {
    handle,
    id: "test-session",
    source: "sessions",
    size: 1000,
    capturedAt: 123,
  } as SessionHistoryReader;
  const closeHistory = vi.fn(async (original: SessionHistoryReader) => {
    expect(original).toBe(reader);
  });
  const denied = async (): Promise<never> => {
    throw new Error("Unexpected operation outside the RAM history owner");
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
    readHistory: denied,
    closeHistory,
    ...(readImage === undefined
      ? {}
      : {
          readHistoryImage: vi.fn<ReadImage>(async (original, lineOffset, partIndex) => {
            expect(original).toBe(reader);
            return readImage(original, lineOffset, partIndex);
          }),
        }),
  };
  const frames: Frame[] = [];
  const pending = new Map<string, (value: Frame) => void>();
  const reply = (frame: Frame): void => {
    const resolve = pending.get(frame.id);
    expect(resolve).toBeDefined();
    pending.delete(frame.id);
    frames.push(frame);
    resolve?.(frame);
  };
  const handler = new SessionHistoryRequests({
    sessions,
    supports: () => true,
    run: (operation, failed) => {
      void operation().catch(failed);
    },
    send: (value) => {
      reply(value as Frame);
      return true;
    },
    fail: (id, code, message) => {
      if (id === null) throw new Error("Expected the original request ID");
      reply({ id, error: { code, message } });
    },
    failOperation: (id, cause) => {
      reply({ id, error: { message: String(cause) } });
    },
  });
  let sequence = 0;
  async function call(name: string, params: Record<string, unknown>): Promise<unknown> {
    const id = `request-${++sequence}`;
    const receipt = new Promise<Frame>((resolve) => {
      pending.set(id, resolve);
    });
    expect(handler.handle(id, name, params)).toBe(true);
    const frame = await receipt;
    if ("error" in frame)
      throw Object.assign(new Error(frame.error.message), { code: frame.error.code });
    return frame.result;
  }
  return {
    call,
    frames,
    closeHistory,
    load: sessions.readHistoryImage,
    openHistory: () => call("session/historyOpen", { id: reader.id, source: reader.source }),
    dispose: () => handler.dispose(),
  };
}

describe("WIKI-018 original history image preview RPC", () => {
  it("keeps the verified image on its original connection and returns bounded byte-exact pages", async () => {
    const owner = memoryPeer("owned", async () => image);
    const other = memoryPeer("other", async () => image);
    const old = memoryPeer("old");
    try {
      await Promise.all([owner.openHistory(), other.openHistory(), old.openHistory()]);
      expect(await supportsSessionHistoryImages(owner.call, "owned")).toBe(true);
      expect(await supportsSessionHistoryImages(old.call, "old")).toBe(false);
      await expect(supportsSessionHistoryImages(other.call, "owned")).rejects.toMatchObject({
        code: -32022,
      });
      const request = { action: "open", handle: "owned", ...position };
      await expect(other.call(method, request)).rejects.toMatchObject({ code: -32022 });
      await expect(
        owner.call(method, { ...request, file: "unsanctioned path field" }),
      ).rejects.toMatchObject({ code: -32602 });
      expect(owner.load).not.toHaveBeenCalled();
      expect(other.load).not.toHaveBeenCalled();

      const opened = sessionHistoryImageResponseSchema.parse(await owner.call(method, request));
      expect(opened).toMatchObject({
        ...request,
        bytes: image.bytes.length,
        mime: image.mime,
        sha256: digest,
      });
      if (opened.action !== "open") throw new Error("Expected the original image open receipt");
      const preview = { handle: opened.handle, previewId: opened.previewId };
      await expect(
        other.call(method, { action: "read", ...preview, handle: "other", offset: 0 }),
      ).rejects.toThrow();
      await expect(
        owner.call(method, { action: "read", ...preview, offset: image.bytes.length }),
      ).rejects.toThrow();
      const chunks: Buffer[] = [];
      for (const offset of [0, HISTORY_IMAGE_CHUNK_BYTES]) {
        const page = sessionHistoryImageResponseSchema.parse(
          await owner.call(method, { action: "read", ...preview, offset }),
        );
        if (page.action !== "read") throw new Error("Expected a page from the opened preview");
        expect(page).toMatchObject({ ...preview, offset });
        const bytes = Buffer.from(page.dataB64, "base64");
        expect(bytes.length).toBe(Math.min(HISTORY_IMAGE_CHUNK_BYTES, image.bytes.length - offset));
        chunks.push(bytes);
      }
      expect(Buffer.concat(chunks)).toEqual(image.bytes);
      expect(owner.load).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ handle: "owned" }),
        position.lineOffset,
        position.partIndex,
      );
      expect(
        owner.frames.every((frame) => Buffer.byteLength(JSON.stringify(frame) + "\n") <= 16 * 1024),
      ).toBe(true);
      const close = { action: "close", ...preview };
      expect(await owner.call(method, close)).toEqual(close);
      await expect(owner.call(method, { action: "read", ...preview, offset: 0 })).rejects.toThrow();
    } finally {
      await Promise.all([owner.dispose(), other.dispose(), old.dispose()]);
    }
  });

  it("drops a late original image after the history handle has closed", async () => {
    let release!: (value: typeof image) => void;
    const gate = new Promise<typeof image>((resolve) => {
      release = resolve;
    });
    const owner = memoryPeer("closing", () => gate);
    try {
      await owner.openHistory();
      const opened = owner.call(method, { action: "open", handle: "closing", ...position });
      const rejected = expect(opened).rejects.toThrow();
      expect(owner.load).toHaveBeenCalledTimes(1);
      expect(await owner.call("session/historyClose", { handle: "closing" })).toEqual({ ok: true });
      release(image);
      await rejected;
      expect(owner.closeHistory).toHaveBeenCalledTimes(1);
      expect(
        owner.frames.some((frame) => {
          if (!("result" in frame)) return false;
          const parsed = sessionHistoryImageResponseSchema.safeParse(frame.result);
          return parsed.success && parsed.data.action === "open";
        }),
      ).toBe(false);
      await expect(supportsSessionHistoryImages(owner.call, "closing")).rejects.toMatchObject({
        code: -32022,
      });
    } finally {
      release(image);
      await owner.dispose();
    }
  });

  it("assembles the original bytes only after verifying digest, offsets, and the close receipt", async () => {
    const owner = memoryPeer("assemble", async () => image);
    try {
      await owner.openHistory();
      const getImage = (fault?: "offset" | "digest" | "close") => {
        const calls: string[] = [];
        const result = readSessionHistoryImage(
          async (name, params) => {
            calls.push(String(params.action));
            const response = sessionHistoryImageResponseSchema.parse(
              await owner.call(name, params),
            );
            if (fault === "digest" && response.action === "open")
              return { ...response, sha256: "0".repeat(64) };
            if (fault === "offset" && response.action === "read")
              return { ...response, offset: response.offset + 1 };
            if (fault === "close" && response.action === "close")
              return { ...response, handle: "other" };
            return response;
          },
          "assemble",
          position,
          () => true,
        );
        return { calls, result };
      };
      const valid = getImage();
      expect(await valid.result).toEqual({
        dataUrl: `data:${image.mime};base64,${image.bytes.toString("base64")}`,
        mime: image.mime,
        bytes: image.bytes.length,
        sha256: digest,
      });
      expect(valid.calls).toEqual(["open", "read", "read", "close"]);
      const offset = getImage("offset");
      await expect(offset.result).rejects.toThrow(/身份或位置/);
      expect(offset.calls).toEqual(["open", "read", "close"]);
      const damaged = getImage("digest");
      await expect(damaged.result).rejects.toThrow(/完整摘要/);
      expect(damaged.calls).toEqual(["open", "read", "read", "close"]);
      const unconfirmed = getImage("close");
      await expect(unconfirmed.result).rejects.toThrow(/关闭未确认/);
      expect(unconfirmed.calls).toEqual(["open", "read", "read", "close"]);
    } finally {
      await owner.dispose();
    }
  });
});
