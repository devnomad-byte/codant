import type { NeutralMessage } from "../model/types.js";
import type { ImagePart } from "../model/image.js";
import { validateImage } from "../model/image-validation.js";
import { imageContentSchema } from "../context/image-reference-schema.js";
import type { ImageContentPart } from "../context/image-reference-schema.js";
import { protocolRecord } from "../mcp/protocol.js";
import { readMcpAudit } from "./mcp-audit.js";
import type { McpAuditEvidence } from "./mcp-audit.js";
import { persistImage } from "./image-session.js";
import type { ImageAttachmentOwner } from "./image-session.js";

type ToolMessage = Extract<NeutralMessage, { role: "tool" }>;
const captures = new WeakMap<ToolMessage, Promise<void>>();

/** The original safe result owns one attachment capture, before its first audit append. */
export function storeMcpImageRefs(
  message: ToolMessage,
  sourceSessionId: string,
  historyDirectory: string | undefined,
  owner: ImageAttachmentOwner,
): Promise<void> {
  const previous = captures.get(message);
  if (previous !== undefined) return previous;
  const audit = readMcpAudit(message);
  if (
    audit?.responseKind !== "tool-result" ||
    !protocolRecord(audit.response) ||
    !Array.isArray(audit.response.content)
  )
    return Promise.resolve();
  const content: readonly unknown[] = audit.response.content;
  const capture = (async () => {
    const images: ImagePart[] = [];
    let bytes = 0;
    for (const block of content) {
      if (!protocolRecord(block) || block.type !== "image") continue;
      if (
        typeof block.data !== "string" ||
        (block.mimeType !== "image/png" &&
          block.mimeType !== "image/jpeg" &&
          block.mimeType !== "image/gif" &&
          block.mimeType !== "image/webp")
      )
        throw new Error("MCP inline 图片格式不受支持；原结果审计保留，图片未交付模型。");
      const image: ImagePart = { type: "image", mime: block.mimeType, dataB64: block.data };
      bytes += validateImage(image).byteLength;
      images.push(image);
      if (images.length > 64 || bytes > 20 * 1024 * 1024)
        throw new Error("MCP 图片超过64图或20MiB decoded预算；原结果保留，整组图片未交付模型。");
    }
    if (images.length === 0) return;
    const parts: ImageContentPart[] = [{ type: "text", text: message.content }];
    for (const image of images) {
      owner.signal?.throwIfAborted();
      parts.push({
        type: "imageRef",
        image: await persistImage(sourceSessionId, image, historyDirectory, owner),
      });
    }
    const contentParts = imageContentSchema.parse(parts);
    // Keep the original message, pairing, provenance, audit and append-prefix identity.
    Object.defineProperty(message, "contentParts", {
      value: Object.freeze(contentParts),
      enumerable: true,
    });
  })();
  captures.set(message, capture);
  return capture;
}

/** New raw records carry the original attachment references, never inline image pixels. */
export function projectMcpImageAudit(
  message: NeutralMessage,
  audit: McpAuditEvidence | undefined,
): McpAuditEvidence | undefined {
  if (
    audit?.responseKind !== "tool-result" ||
    !protocolRecord(audit.response) ||
    !Array.isArray(audit.response.content)
  )
    return audit;
  const original: readonly unknown[] = audit.response.content;
  const response = audit.response;
  if (!original.some((block) => protocolRecord(block) && block.type === "image")) return audit;
  if (message.role !== "tool" || message.contentParts === undefined)
    throw new Error("MCP 图片附件引用未确认；原结果与owner保留，未落盘图片像素。");
  const refs = imageContentSchema
    .parse(message.contentParts)
    .filter((part) => part.type === "imageRef")
    .map((part) => part.image);
  let index = 0;
  const content = original.map((block) => {
    if (!protocolRecord(block) || block.type !== "image") return block;
    const image = refs[index++];
    if (
      typeof block.data !== "string" ||
      image === undefined ||
      image.version !== 1 ||
      image.mime !== block.mimeType
    )
      throw new Error("MCP 图片与原附件引用不匹配；原结果保留，未落盘图片像素。");
    return { ...block, data: { type: "imageRef", image } };
  });
  if (index !== refs.length)
    throw new Error("MCP 图片附件数量未确认；原结果保留，未落盘图片像素。");
  // Do not replace the evidence object used by pending/captureOwners/confirmMcpAudit.
  return { ...audit, response: { ...response, content } };
}
