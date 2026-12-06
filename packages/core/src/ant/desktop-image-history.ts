import type { NeutralMessage } from "../model/types.js";
import { assertDesktopToolReceipt } from "../desktop/tool-receipt.js";
import type { DesktopToolAudit, DesktopToolReceipt } from "../desktop/tool-receipt.js";
import { desktopImageAssembly, desktopImageFactSchema } from "../context/desktop-image-fact.js";
import type { DesktopImageFact } from "../context/desktop-image-fact.js";
import { imageContentSchema } from "../context/image-reference-schema.js";
import { persistImage } from "./image-session.js";
import type { ImageAttachmentOwner } from "./image-session.js";

type ToolMessage = Extract<NeutralMessage, { role: "tool" }>;
interface Evidence {
  readonly audit: DesktopToolAudit;
  receipt: DesktopToolReceipt | undefined;
  image?: DesktopImageFact;
  unavailable?: "revoked-before-delivery" | "storage-failed";
  capture?: Promise<void>;
}
const evidence = new WeakMap<ToolMessage, Evidence>();

export function attachDesktopReceipt(message: ToolMessage, receipt: DesktopToolReceipt): void {
  assertDesktopToolReceipt(receipt);
  if (message.toolCallId !== receipt.audit.callId || message.name !== "computer_action")
    throw new Error("宿主工具回执与原调用不符。");
  if (evidence.has(message)) throw new Error("原宿主工具回执不可替换。");
  evidence.set(message, { audit: receipt.audit, receipt });
}

/** The existing session/task writer serializes only this safe metadata, never PNG bytes. */
export function readDesktopEvidence(message: NeutralMessage):
  | {
      audit: DesktopToolAudit;
      image?: DesktopImageFact;
      unavailable?: Evidence["unavailable"];
    }
  | undefined {
  if (message.role !== "tool") return undefined;
  const original = evidence.get(message);
  if (original === undefined) return undefined;
  return {
    audit: original.audit,
    ...(original.image === undefined ? {} : { image: original.image }),
    ...(original.unavailable === undefined ? {} : { unavailable: original.unavailable }),
  };
}

export function storeDesktopImageRefs(
  message: ToolMessage,
  sourceSessionId: string,
  directory: string | undefined,
  owner: ImageAttachmentOwner,
): Promise<void> {
  const original = evidence.get(message);
  if (original === undefined) return Promise.resolve();
  if (original.capture !== undefined) return original.capture;
  const receipt = original.receipt;
  const reply = receipt?.reply;
  if (receipt === undefined || reply?.outcome !== "accepted" || reply.payload.kind !== "image") {
    original.receipt = undefined;
    return Promise.resolve();
  }
  const payload = reply.payload;
  const capture = (async () => {
    try {
      if (!receipt.canDeliver() || owner.signal?.aborted) {
        original.unavailable = "revoked-before-delivery";
        return;
      }
      const image = await persistImage(
        sourceSessionId,
        {
          type: "image",
          mime: payload.mime,
          dataB64: payload.dataB64,
        },
        directory,
        owner,
      );
      if (!receipt.canDeliver() || owner.signal?.aborted) {
        original.unavailable = "revoked-before-delivery";
        return;
      }
      const audit = original.audit;
      original.image = desktopImageFactSchema.parse({
        version: 1,
        source: "host-desktop-image",
        phase: "captured",
        actionId: audit.actionId,
        grantId: audit.grantId,
        targetId: audit.target.id,
        taskId: audit.taskId,
        generation: audit.generation,
        toolCallId: audit.callId,
        turnId: audit.turnId,
        image,
        width: payload.width,
        height: payload.height,
        recordedAt: Math.floor(Date.now() / 1000),
      });
      Object.defineProperty(message, "contentParts", {
        value: Object.freeze(
          imageContentSchema.parse([
            { type: "text", text: message.content },
            { type: "imageRef", image },
          ]),
        ),
        enumerable: true,
      });
    } catch (error) {
      original.unavailable = "storage-failed";
      throw error;
    } finally {
      // Keep provenance and the original capture Promise; do not retain inline pixels in history.
      original.receipt = undefined;
    }
  })();
  original.capture = capture;
  return capture;
}

/** Called only after each adapter validates its actual final serialized image body.
 * This means assembled/adopted; it is not a network-send or model-understanding receipt. */
export function desktopImagesPrepared(
  history: NeutralMessage[],
  selected: readonly NeutralMessage[],
  hydrated: readonly NeutralMessage[],
  model: string,
): () => void {
  const facts: DesktopImageFact[] = [];
  for (const message of history) {
    if (message.role !== "tool") continue;
    const fact = evidence.get(message)?.image;
    if (fact === undefined || fact.image.version !== 1) continue;
    const image = fact.image;
    const index = selected.findIndex(
      (item) =>
        item.role === "tool" &&
        item.toolCallId === message.toolCallId &&
        item.name === message.name &&
        item.contentParts?.some(
          (part) =>
            part.type === "imageRef" &&
            part.image.version === 1 &&
            part.image.file === image.file &&
            part.image.sourceSessionId === image.sourceSessionId &&
            part.image.sha256 === image.sha256,
        ),
    );
    const wire = hydrated[index];
    if (index < 0 || wire?.role !== "tool" || !wire.images?.length) continue;
    facts.push(fact);
    if (facts.length > 64) throw new Error("宿主图片采用事实超过原请求64图预算。");
  }
  let recorded = false;
  return () => {
    if (recorded) return;
    recorded = true;
    for (const fact of facts) history.push(desktopImageAssembly(fact, model));
  };
}
