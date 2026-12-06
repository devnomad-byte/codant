import { connectMcpDaemon, type McpDaemonOwner } from "./mcp-daemon-owner.js";
import {
  historyAttachmentFieldSchema,
  historyAttachmentGroupSchema,
} from "@codant/core/history-attachment";
import type { HistoryAttachmentFragment } from "@codant/core/history-attachment";
import { readSessionHistoryPage } from "./history-attachment-client.js";
import {
  sessionHistoryOpenParamsSchema,
  sessionHistoryOpenResponseSchema,
  sessionHistoryReadResponseSchema,
  sessionHistoryCloseResponseSchema,
  type SessionHistoryReadResponse,
} from "./protocol.js";

type TextFragment = Extract<SessionHistoryReadResponse["fragments"][number], { kind: "text" }>;
export interface HistoryCopySelection {
  readonly id: string;
  readonly source: "sessions" | "archives";
  readonly lineOffset: number;
  readonly field: TextFragment["field"] | HistoryAttachmentFragment["field"];
  readonly attachment?: {
    readonly group: HistoryAttachmentFragment["group"];
    readonly index: number;
  };
  readonly toolIndex?: number;
  readonly role?: TextFragment["role"];
  readonly visible: readonly { readonly textOffset: number; readonly text: string }[];
}
export interface HistoryCopyResult {
  readonly text: string;
  readonly capturedAt: number;
  readonly size: number;
}

/** Retains the same physical connection; retrying close never opens another reader. */
export class HistoryCopyCloseError extends AggregateError {
  constructor(
    errors: unknown[],
    readonly owner: McpDaemonOwner,
  ) {
    super(errors, "历史复制未能确认读取/关闭，请保留原连接的关闭结果。");
  }
  closeOriginal(): Promise<void> {
    return this.owner.close();
  }
}

function checkSelection(selection: HistoryCopySelection): void {
  const index = (value: number): boolean => Number.isSafeInteger(value) && value >= 0;
  const fields: readonly string[] = [
    "content",
    "toolCallId",
    "name",
    "toolCalls.callId",
    "toolCalls.name",
    "toolCalls.arguments",
  ];
  if (
    !index(selection.lineOffset) ||
    (selection.attachment === undefined
      ? !fields.includes(selection.field) ||
        (selection.field.startsWith("toolCalls.")
          ? !index(selection.toolIndex ?? -1)
          : selection.toolIndex !== undefined)
      : !historyAttachmentFieldSchema.safeParse(selection.field).success ||
        !historyAttachmentGroupSchema.safeParse(selection.attachment.group).success ||
        !index(selection.attachment.index) ||
        selection.toolIndex !== undefined) ||
    (selection.role !== undefined &&
      !["user", "assistant", "tool", "system"].includes(selection.role)) ||
    selection.visible.length < 1 ||
    selection.visible.length > 64 ||
    selection.visible.some((part) => !index(part.textOffset) || part.text.length === 0) ||
    selection.visible.reduce((sum, part) => sum + Buffer.byteLength(part.text, "utf8"), 0) >
      1024 * 1024
  )
    throw new Error("历史复制来源或可见片段无效，请重新选择字段。");
}

async function readField(
  owner: McpDaemonOwner,
  handle: string,
  size: number,
  selection: HistoryCopySelection,
  signal: AbortSignal,
): Promise<string> {
  const parts: string[] = [];
  let length = 0,
    bytes = 0,
    readBytes = 0;
  let fragmentRole: TextFragment["role"];
  let attachmentComplete = selection.attachment === undefined;
  for (let cursor = 0; cursor < 8192; cursor++) {
    signal.throwIfAborted();
    const page =
      selection.attachment === undefined
        ? sessionHistoryReadResponseSchema.parse(
            await owner.call("session/historyRead", { handle, cursor }, 10_000),
          )
        : await readSessionHistoryPage(
            (method, params) => owner.call(method, params, 10_000),
            handle,
            cursor,
          );
    signal.throwIfAborted();
    if (selection.attachment !== undefined && !("attachments" in page && page.attachments))
      throw new Error("原连接未提供历史附件字段，未复制不完整来源，请升级后重试。");
    if (
      page.cursor !== cursor ||
      page.progress.totalBytes !== size ||
      page.progress.readBytes < readBytes ||
      page.progress.readBytes > size ||
      page.progress.readBytes > 64 * 1024 * 1024 ||
      (page.done ? page.nextCursor !== undefined : page.nextCursor !== cursor + 1)
    )
      throw new Error("历史复制分页或扫描预算不一致，未采用不完整正文。");
    readBytes = page.progress.readBytes;
    for (const fragment of page.fragments) {
      if (fragment.lineOffset !== selection.lineOffset) continue;
      if (
        fragment.kind === "attachmentEnd" &&
        fragment.group === selection.attachment?.group &&
        fragment.index === selection.attachment.index
      ) {
        if (!fragment.valid || attachmentComplete)
          throw new Error("历史附件项无效或重复结束，未复制。");
        attachmentComplete = true;
      }
      if (fragment.kind === "record") {
        if (
          !fragment.valid ||
          !attachmentComplete ||
          (selection.role !== undefined && fragment.role !== selection.role) ||
          (fragmentRole !== undefined && fragment.role !== fragmentRole)
        )
          throw new Error("历史记录无效或角色改变，请重新浏览后复制。");
        const text = parts.join("");
        if (
          !text.length ||
          selection.visible.some(
            (part) => text.slice(part.textOffset, part.textOffset + part.text.length) !== part.text,
          )
        )
          throw new Error("新历史快照与所选可见片段不一致，请重新浏览后复制。");
        let invalidUnicode = false;
        for (const character of text) {
          const code = character.codePointAt(0) ?? 0;
          if (code >= 0xd800 && code <= 0xdfff) {
            invalidUnicode = true;
            break;
          }
        }
        if (text.includes("\0") || invalidUnicode)
          throw new Error("历史正文包含 NUL 或无效 Unicode，未复制。");
        return text;
      }
      if (selection.attachment === undefined) {
        if (fragment.kind !== "text" || fragment.toolIndex !== selection.toolIndex) continue;
      } else {
        if (
          fragment.kind !== "attachment" ||
          fragment.group !== selection.attachment.group ||
          fragment.index !== selection.attachment.index
        )
          continue;
        if (attachmentComplete) throw new Error("历史附件项结束后仍有正文，未复制。");
      }
      if (
        (fragment.kind !== "text" && fragment.kind !== "attachment") ||
        fragment.field !== selection.field
      )
        continue;
      const role = fragment.kind === "text" ? fragment.role : undefined;
      if (
        fragment.textOffset !== length ||
        (fragmentRole !== undefined && role !== undefined && role !== fragmentRole)
      )
        throw new Error("历史字段不连续，未采用截断正文。");
      fragmentRole ??= role;
      bytes += Buffer.byteLength(fragment.text, "utf8");
      if (bytes > 16 * 1024 * 1024) throw new Error("历史字段超过 16 MiB，无法完整复制。");
      parts.push(fragment.text);
      length += fragment.text.length;
    }
    if (page.done) break;
  }
  throw new Error("未在读取预算内找到完整历史字段，请重新选择来源。");
}

/** A fresh read-only connection cannot invalidate the history overlay's original handle. */
export async function copyHistoryField(
  selection: HistoryCopySelection,
  options: { dataDirectory?: string; signal?: AbortSignal } = {},
): Promise<HistoryCopyResult> {
  checkSelection(selection);
  const params = sessionHistoryOpenParamsSchema.parse({
    id: selection.id,
    source: selection.source,
  });
  options.signal?.throwIfAborted();
  const controller = new AbortController();
  const onAbort = (): void => controller.abort(options.signal?.reason);
  options.signal?.addEventListener("abort", onAbort, { once: true });
  const timer = setTimeout(
    () => controller.abort(new Error("历史完整复制读取超过 30 秒。")),
    30_000,
  );
  let owner: McpDaemonOwner | undefined, handle: string | undefined;
  let result: HistoryCopyResult | undefined;
  const errors: unknown[] = [];
  let closeFailed = false;
  try {
    if (options.signal?.aborted) onAbort();
    owner = await connectMcpDaemon({ ...options, signal: controller.signal });
    const opened = sessionHistoryOpenResponseSchema.parse(
      await owner.call("session/historyOpen", params, 10_000),
    );
    handle = opened.handle;
    if (opened.id !== params.id || opened.source !== params.source)
      throw new Error("历史来源身份改变，未读取正文。");
    const text = await readField(owner, handle, opened.size, selection, controller.signal);
    result = { text, capturedAt: opened.capturedAt, size: opened.size };
  } catch (error) {
    errors.push(error);
  } finally {
    clearTimeout(timer);
    options.signal?.removeEventListener("abort", onAbort);
    if (owner !== undefined) {
      if (handle !== undefined) {
        try {
          sessionHistoryCloseResponseSchema.parse(
            await owner.call("session/historyClose", { handle }, 5_000),
          );
        } catch (error) {
          closeFailed = true;
          errors.push(error);
        }
      }
      try {
        await owner.close();
      } catch (error) {
        closeFailed = true;
        errors.push(error);
      }
    }
  }
  if (closeFailed && owner !== undefined) {
    if (options.signal?.aborted && !errors.includes(options.signal.reason))
      errors.unshift(options.signal.reason);
    if (controller.signal.aborted && !errors.includes(controller.signal.reason))
      errors.unshift(controller.signal.reason);
    throw new HistoryCopyCloseError(errors, owner);
  }
  if (errors.length) throw errors[0];
  options.signal?.throwIfAborted();
  if (result === undefined) throw new Error("历史复制未得到完整正文。");
  return result;
}
