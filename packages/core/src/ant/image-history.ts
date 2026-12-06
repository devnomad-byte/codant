import type { NeutralMessage } from "../model/types.js";
import { contentText, guardImages } from "../model/image.js";
import type { ImagePart } from "../model/image.js";
import { imageContentSchema } from "../context/image-reference-schema.js";
import type { ImageContentPart } from "../context/image-reference-schema.js";
import { persistImage, loadImage, persistedText } from "./image-session.js";
import type { ImageAttachmentOwner } from "./image-session.js";
import { copyNonInitialUserMessage } from "../context/session-guidance-schema.js";

/** A new persistent projection; the original inline v1 history is never rewritten. */
export async function storeUserImageMessage(
  message: Extract<NeutralMessage, { role: "user" }>,
  sourceSessionId: string,
  historyDirectory: string | undefined,
  owner: ImageAttachmentOwner,
): Promise<Extract<NeutralMessage, { role: "user" }>> {
  if (message.contentParts !== undefined) {
    const contentParts = imageContentSchema.parse(message.contentParts);
    return copyNonInitialUserMessage(message, {
      ...message,
      content: contentText(message.content),
      contentParts,
    });
  }
  if (typeof message.content === "string") return message;
  const images = message.content.filter((part) => part.type === "image");
  if (images.length === 0)
    return copyNonInitialUserMessage(message, {
      ...message,
      content: contentText(message.content),
    });
  const guarded = guardImages(images);
  if (guarded.errors.length > 0) throw new Error(guarded.errors.join("；"));
  const contentParts: ImageContentPart[] = [];
  for (const part of message.content) {
    owner.signal?.throwIfAborted();
    if (part.type === "text") contentParts.push(part);
    else
      contentParts.push({
        type: "imageRef",
        image: await persistImage(sourceSessionId, part, historyDirectory, owner),
      });
  }
  const checked = imageContentSchema.parse(contentParts);
  return copyNonInitialUserMessage(message, {
    ...message,
    content: checked
      .map((part) => (part.type === "text" ? part.text : persistedText("", [part.image]).slice(1)))
      .join("\n"),
    contentParts: checked,
  });
}

/** Only messages selected by the real request view can read attachment bytes. */
export async function hydrateImageMessages(
  messages: readonly NeutralMessage[],
  sessionId: string,
  historyDirectory: string | undefined,
  owner: ImageAttachmentOwner,
): Promise<NeutralMessage[]> {
  let count = 0,
    bytes = 0;
  for (const message of messages) {
    if (
      (message.role === "user" || message.role === "tool") &&
      message.contentParts !== undefined
    ) {
      for (const part of imageContentSchema.parse(message.contentParts)) {
        if (part.type !== "imageRef") continue;
        count += 1;
        bytes += part.image.sizeBytes;
      }
    } else if (message.role === "user" && typeof message.content !== "string") {
      for (const part of message.content) {
        if (part.type !== "image") continue;
        count += 1;
        bytes +=
          Math.floor(part.dataB64.length / 4) * 3 -
          (part.dataB64.endsWith("==") ? 2 : part.dataB64.endsWith("=") ? 1 : 0);
      }
    }
  }
  if (count > 64 || bytes > 20 * 1024 * 1024)
    throw new Error("所选历史超过64图或20MiB decoded预算；请选择可用历史，当前请求未发送。");
  const selected: NeutralMessage[] = [];
  for (const message of messages) {
    owner.signal?.throwIfAborted();
    if (
      (message.role !== "user" && message.role !== "tool") ||
      message.contentParts === undefined
    ) {
      selected.push(message);
      continue;
    }
    const parts = imageContentSchema.parse(message.contentParts);
    const content: ({ type: "text"; text: string } | ImagePart)[] = [];
    for (const part of parts) {
      owner.signal?.throwIfAborted();
      if (part.type === "text") content.push(part);
      else {
        try {
          content.push(await loadImage(sessionId, part.image, historyDirectory, owner));
        } catch (cause) {
          throw new Error(
            "所选图片未交付模型：" + part.image.sourceSessionId + "/" + part.image.file,
            { cause },
          );
        }
      }
    }
    const { contentParts: hostParts, ...wire } = message;
    void hostParts;
    selected.push(
      message.role === "user"
        ? copyNonInitialUserMessage(message, { ...wire, role: "user" as const, content })
        : {
            ...wire,
            role: "tool",
            toolCallId: message.toolCallId,
            name: message.name,
            content: message.content,
            images: content.filter((part) => part.type === "image"),
          },
    );
  }
  return selected;
}
