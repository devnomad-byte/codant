import { z } from "zod";

import { validateImage } from "../model/image-validation.js";
import { MAX_IMAGE_B64_CHARS } from "../model/image.js";
import { desktopActionSchema, desktopTextSchema, type DesktopAction } from "./action-schema.js";

export const DESKTOP_FRAME_BYTES = MAX_IMAGE_B64_CHARS + 64 * 1024;
export const DESKTOP_MAX_PIXELS = 16_777_216;
const reference = z.uuid();
const sequence = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
const revision = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const count = z.number().int().nonnegative().max(65_536);
const element = z.strictObject({
  id: reference,
  parentId: reference.nullable(),
  role: z.string().max(64),
  name: desktopTextSchema,
  value: desktopTextSchema.optional(),
  actions: z
    .array(z.enum(["invoke", "setValue", "select", "toggle", "expand", "scrollElement"]))
    .max(6),
});

const payloadSchema = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("image"),
    mime: z.literal("image/png"),
    dataB64: z.string().min(4).max(MAX_IMAGE_B64_CHARS),
    width: z.number().int().positive().max(16_384),
    height: z.number().int().positive().max(16_384),
  }),
  z.strictObject({ kind: z.literal("text"), text: desktopTextSchema }),
  z.strictObject({ kind: z.literal("tree"), elements: z.array(element).max(128), omitted: count }),
  // An OS acknowledgement is not proof that the target application completed the user's task.
  z.strictObject({ kind: z.literal("effect"), acceptance: z.literal("apiReturned") }),
  z.strictObject({ kind: z.literal("queued"), accepted: count, requested: count }),
]);
const envelope = { version: z.literal(1), id: sequence, actionId: reference, targetId: reference };
export const desktopActionReplySchema = z.discriminatedUnion("outcome", [
  z.strictObject({ ...envelope, outcome: z.literal("accepted"), payload: payloadSchema }),
  z.strictObject({
    ...envelope,
    outcome: z.literal("rejected"),
    reason: z.enum([
      "denied",
      "cancelled",
      "expired",
      "unavailable",
      "invalidTarget",
      "unsupported",
      "tooLarge",
      "busy",
    ]),
  }),
  z.strictObject({
    ...envelope,
    outcome: z.literal("unknown"),
    reason: z.enum(["partialInput", "timeout", "communication", "releaseUnconfirmed"]),
    accepted: count.optional(),
    requested: count.optional(),
  }),
]);

/** The selected helper target is an opaque reference, never an OS handle supplied by a model. */
export const desktopActionRequestSchema = z.strictObject({
  version: z.literal(1),
  id: sequence,
  actionId: reference,
  grantId: reference,
  targetRevision: revision,
  action: desktopActionSchema,
});
export type DesktopActionRequest = z.infer<typeof desktopActionRequestSchema>;
export type DesktopActionReply = z.infer<typeof desktopActionReplySchema>;

function acceptsPayload(action: DesktopAction, kind: string): boolean {
  switch (action.kind) {
    case "capture":
      return kind === "image";
    case "inspect":
      return kind === "tree";
    case "clipboardRead":
      return kind === action.format;
    case "click":
    case "drag":
    case "scroll":
    case "type":
    case "key":
      // CGEventPost has no event-count receipt; API return must not imply queue acceptance.
      return kind === "queued" || kind === "effect";
    default:
      return kind === "effect";
  }
}

/** Parse only a bounded whole frame; the reader must enforce the same cap while accumulating. */
export function parseDesktopActionReply(
  bytes: Uint8Array,
  original: DesktopActionRequest,
): DesktopActionReply {
  if (bytes.byteLength === 0 || bytes.byteLength > DESKTOP_FRAME_BYTES)
    throw new Error("宿主回执超过有界帧预算。");
  const value: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  const reply = desktopActionReplySchema.parse(value);
  if (
    reply.id !== original.id ||
    reply.actionId !== original.actionId ||
    reply.targetId !== original.action.targetId
  )
    throw new Error("宿主回执不属于原动作或目标。");
  if (reply.outcome !== "accepted") {
    if (reply.outcome === "unknown") {
      if (
        (reply.accepted === undefined) !== (reply.requested === undefined) ||
        (reply.accepted !== undefined &&
          reply.requested !== undefined &&
          reply.accepted > reply.requested)
      )
        throw new Error("宿主未知回执包含不一致的入队数量。");
      if (
        reply.reason === "partialInput" &&
        (reply.accepted === undefined ||
          reply.requested === undefined ||
          reply.accepted >= reply.requested)
      )
        throw new Error("部分输入缺少真实入队数量。");
    }
    return reply;
  }
  const payload = reply.payload;
  if (!acceptsPayload(original.action, payload.kind))
    throw new Error("宿主回执内容不属于原动作类型。");
  if (payload.kind === "image") {
    if (payload.width * payload.height > DESKTOP_MAX_PIXELS)
      throw new Error("截图像素超过64MiB原始像素预算；请选择更小目标。");
    const decoded = validateImage({ type: "image", mime: payload.mime, dataB64: payload.dataB64 });
    const view = new DataView(decoded.buffer, decoded.byteOffset, decoded.byteLength);
    if (view.getUint32(16) !== payload.width || view.getUint32(20) !== payload.height)
      throw new Error("截图尺寸与原PNG头不一致。");
  } else if (payload.kind === "queued") {
    if (payload.accepted === 0 || payload.accepted !== payload.requested)
      throw new Error("部分输入必须返回unknown，不能声明accepted。");
  } else if (payload.kind === "tree") {
    if (Buffer.byteLength(JSON.stringify(payload), "utf8") > 8192)
      throw new Error("可访问性视图超过8KiB预算；助手须保留明确省略数量。");
    const identities = new Set(payload.elements.map((item) => item.id));
    if (
      identities.size !== payload.elements.length ||
      payload.elements.some(
        (item) =>
          item.parentId === item.id || (item.parentId !== null && !identities.has(item.parentId)),
      )
    )
      throw new Error("可访问性视图包含重复、未知或自引用节点。");
    const parents = new Map(payload.elements.map((item) => [item.id, item.parentId]));
    for (const element of payload.elements) {
      const visited = new Set<string>();
      let at: string | null | undefined = element.id;
      while (at != null) {
        if (visited.has(at)) throw new Error("可访问性视图包含循环节点。");
        visited.add(at);
        at = parents.get(at);
      }
    }
  }
  return reply;
}

export function encodeDesktopActionRequest(request: DesktopActionRequest): Uint8Array {
  const bytes = Buffer.from(
    JSON.stringify(desktopActionRequestSchema.parse(request)) + "\n",
    "utf8",
  );
  if (bytes.byteLength > 64 * 1024) throw new Error("宿主动作用量超过64KiB请求预算。");
  return bytes;
}
