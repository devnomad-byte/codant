import { z } from "zod";

import type { DesktopCapability, DesktopTarget } from "./grant-schema.js";

const reference = z.uuid();
const coordinate = z.number().int().min(-1_000_000).max(1_000_000);
const point = z.strictObject({ x: coordinate, y: coordinate });
const button = z.enum(["left", "middle", "right"]);
const scroll = z.number().int().min(-1200).max(1200);
const modifier = z.enum(["Control", "Alt", "Shift", "Meta"]);
const key = z.union([
  z.string().regex(/^[\x20-\x7e]$/u),
  z.enum([
    "Enter",
    "Tab",
    "Escape",
    "Backspace",
    "Delete",
    "Insert",
    "Home",
    "End",
    "PageUp",
    "PageDown",
    "ArrowUp",
    "ArrowDown",
    "ArrowLeft",
    "ArrowRight",
    "F1",
    "F2",
    "F3",
    "F4",
    "F5",
    "F6",
    "F7",
    "F8",
    "F9",
    "F10",
    "F11",
    "F12",
  ]),
]);

/** Native/model text is bounded before encoding; no implicit clipboard input fallback. */
export const desktopTextSchema = z
  .string()
  .max(8192)
  .refine(
    (value) =>
      !/[\0\p{Surrogate}]/u.test(value) && new TextEncoder().encode(value).byteLength <= 8192,
    "宿主文本必须是完整Unicode且不超过8KiB。",
  );

const target = { targetId: reference };
const element = { ...target, elementId: reference };
export const desktopActionSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("capture"), ...target }),
  z.strictObject({ kind: z.literal("inspect"), ...target }),
  z.strictObject({ kind: z.literal("invoke"), ...element }),
  z.strictObject({ kind: z.literal("setValue"), ...element, text: desktopTextSchema }),
  z.strictObject({ kind: z.literal("select"), ...element }),
  z.strictObject({ kind: z.literal("toggle"), ...element }),
  z.strictObject({ kind: z.literal("expand"), ...element, expanded: z.boolean() }),
  z.strictObject({
    kind: z.literal("scrollElement"),
    ...element,
    horizontal: z.enum(["none", "backwardSmall", "backwardLarge", "forwardSmall", "forwardLarge"]),
    vertical: z.enum(["none", "backwardSmall", "backwardLarge", "forwardSmall", "forwardLarge"]),
  }),
  z.strictObject({
    kind: z.literal("click"),
    ...target,
    point,
    button,
    count: z.union([z.literal(1), z.literal(2)]),
  }),
  z.strictObject({
    kind: z.literal("drag"),
    ...target,
    from: point,
    to: point,
    button,
    durationMs: z.number().int().min(100).max(5000),
  }),
  z.strictObject({
    kind: z.literal("scroll"),
    ...target,
    point,
    horizontal: scroll,
    vertical: scroll,
  }),
  z.strictObject({
    kind: z.literal("type"),
    ...target,
    text: desktopTextSchema.refine((text) => text.length > 0),
  }),
  z.strictObject({
    kind: z.literal("key"),
    ...target,
    key,
    modifiers: z
      .array(modifier)
      .max(4)
      .refine((items) => new Set(items).size === items.length),
  }),
  z.strictObject({
    kind: z.literal("clipboardRead"),
    ...target,
    format: z.enum(["text", "image"]),
  }),
  z.strictObject({ kind: z.literal("clipboardWrite"), ...target, text: desktopTextSchema }),
]);
export type DesktopAction = z.infer<typeof desktopActionSchema>;

/** Host-controlled mapping: model parameters never select their own authorization category. */
export function desktopActionRequirement(action: DesktopAction): {
  readonly capability: DesktopCapability;
  readonly kinds: readonly DesktopTarget["kind"][];
} {
  switch (action.kind) {
    case "capture":
      return { capability: "observe", kinds: ["window", "region", "display"] };
    case "inspect":
      return { capability: "observe", kinds: ["window", "application"] };
    case "invoke":
    case "setValue":
    case "select":
    case "toggle":
    case "expand":
    case "scrollElement":
      return { capability: "windowAction", kinds: ["window", "application"] };
    case "click":
    case "drag":
    case "scroll":
    case "type":
    case "key":
      return { capability: "desktopInput", kinds: ["desktop"] };
    case "clipboardRead":
      return { capability: "clipboardRead", kinds: ["clipboard"] };
    case "clipboardWrite":
      return { capability: "clipboardWrite", kinds: ["clipboard"] };
  }
}
