import { createHash } from "node:crypto";
import {
  HISTORY_IMAGE_CHUNK_BYTES,
  sessionHistoryAttachmentReadParamsSchema,
  sessionHistoryAttachmentReadResponseSchema,
  sessionHistoryImageParamsSchema,
  sessionHistoryImageResponseSchema,
  sessionHistorySourceReadParamsSchema,
  sessionHistorySourceReadResponseSchema,
} from "./history-attachment-protocol.js";
import type { SessionHistoryBrowseResponse } from "./history-attachment-protocol.js";
import { sessionHistoryReadResponseSchema } from "./session-history-protocol.js";

/** The caller retains its original connection and handle across both explicit read attempts. */
export async function readSessionHistoryPage(
  call: (method: string, params: Record<string, unknown>) => Promise<unknown>,
  handle: string,
  cursor: number,
  options: { readonly includeSearchSources?: boolean } = {},
): Promise<SessionHistoryBrowseResponse> {
  if (options.includeSearchSources === true) {
    const sourceParams = sessionHistorySourceReadParamsSchema.parse({
      handle,
      cursor,
      includeAttachments: true,
      includeSearchSources: true,
    });
    let value: unknown;
    let unsupported = false;
    try {
      value = await call("session/historyRead", sourceParams);
    } catch (error) {
      if (
        typeof error !== "object" ||
        error === null ||
        !("code" in error) ||
        error.code !== -32602
      )
        throw error;
      unsupported = true;
    }
    if (!unsupported) return sessionHistorySourceReadResponseSchema.parse(value);
  }
  const params = sessionHistoryAttachmentReadParamsSchema.parse({
    handle,
    cursor,
    includeAttachments: true,
  });
  let result: unknown;
  try {
    result = await call("session/historyRead", params);
  } catch (error) {
    if (typeof error !== "object" || error === null || !("code" in error) || error.code !== -32602)
      throw error;
    return sessionHistoryReadResponseSchema.parse(
      await call("session/historyRead", { handle, cursor }),
    );
  }
  return sessionHistoryAttachmentReadResponseSchema.parse(result);
}

type HistoryCall = (method: string, params: Record<string, unknown>) => Promise<unknown>;
const imageMethod = "session/historyImage";

/** Only an explicit method-not-found response disables image preview for an old daemon. */
export async function supportsSessionHistoryImages(
  call: HistoryCall,
  handle: string,
): Promise<boolean> {
  const params = sessionHistoryImageParamsSchema.parse({ action: "probe", handle });
  try {
    const response = sessionHistoryImageResponseSchema.parse(await call(imageMethod, params));
    if (response.action !== "probe" || response.handle !== handle)
      throw new Error("历史图片能力回执身份不符。");
    return true;
  } catch (error) {
    const cause = error instanceof Error ? error.cause : undefined;
    if (
      [error, cause].some(
        (value) =>
          typeof value === "object" && value !== null && "code" in value && value.code === -32601,
      )
    )
      return false;
    throw error;
  }
}

/** Verify all raw bytes against the original digest before the host may display them. */
export async function readSessionHistoryImage(
  call: HistoryCall,
  handle: string,
  position: { readonly lineOffset: number; readonly partIndex: number },
  current: () => boolean,
): Promise<{ dataUrl: string; mime: string; bytes: number; sha256: string }> {
  const check = (): void => {
    if (!current()) throw new Error("原历史图片预览已关闭或切换。");
  };
  check();
  const request = sessionHistoryImageParamsSchema.parse({ action: "open", handle, ...position });
  const opened = sessionHistoryImageResponseSchema.parse(await call(imageMethod, request));
  if (
    opened.action !== "open" ||
    opened.handle !== handle ||
    opened.lineOffset !== position.lineOffset ||
    opened.partIndex !== position.partIndex
  )
    throw new Error("历史图片打开回执不属于原记录。");
  const preview = { handle, previewId: opened.previewId };
  const bytes = Buffer.alloc(opened.bytes);
  let failed = false;
  try {
    for (let offset = 0; offset < bytes.length;) {
      check();
      const page = sessionHistoryImageResponseSchema.parse(
        await call(imageMethod, { action: "read", ...preview, offset }),
      );
      check();
      if (
        page.action !== "read" ||
        page.handle !== handle ||
        page.previewId !== preview.previewId ||
        page.offset !== offset
      )
        throw new Error("历史图片片段的身份或位置不符。");
      const chunk = Buffer.from(page.dataB64, "base64");
      if (
        chunk.length !== Math.min(HISTORY_IMAGE_CHUNK_BYTES, bytes.length - offset) ||
        chunk.toString("base64") !== page.dataB64
      )
        throw new Error("历史图片片段不完整或编码无效。");
      chunk.copy(bytes, offset);
      offset += chunk.length;
    }
    if (createHash("sha256").update(bytes).digest("hex") !== opened.sha256)
      throw new Error("历史图片完整摘要与原记录不符。");
  } catch (error) {
    failed = true;
    throw error;
  } finally {
    try {
      const closed = sessionHistoryImageResponseSchema.parse(
        await call(imageMethod, { action: "close", ...preview }),
      );
      if (
        closed.action !== "close" ||
        closed.handle !== handle ||
        closed.previewId !== preview.previewId
      )
        throw new Error("历史图片预览关闭未确认。");
    } catch (error) {
      if (!failed && current()) throw error;
    }
  }
  check();
  return {
    dataUrl: `data:${opened.mime};base64,${bytes.toString("base64")}`,
    mime: opened.mime,
    bytes: opened.bytes,
    sha256: opened.sha256,
  };
}
