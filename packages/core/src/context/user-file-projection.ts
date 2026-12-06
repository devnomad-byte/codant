import { z } from "zod";

import type { NeutralMessage } from "../model/types.js";
import type { FileAttachmentFact } from "./file-attachment-schema.js";
import { userFileAttachmentsSchema } from "./user-file-history.js";
import { copyNonInitialUserMessage } from "./session-guidance-schema.js";

type UserMessage = Extract<NeutralMessage, { role: "user" }>;
const selected = new WeakMap<NeutralMessage, readonly FileAttachmentFact[]>();

export function readUserFileProjection(
  message: NeutralMessage,
): readonly FileAttachmentFact[] | undefined {
  return selected.get(message);
}
const projection = z.strictObject({
  kind: z.literal("codant-user-file-view"),
  version: z.literal(1),
  dataOnly: z.literal(true),
  files: userFileAttachmentsSchema,
});

/** Versioned user data; local record metadata is not a provider permission field. */
export function userFileProjectionText(facts: readonly FileAttachmentFact[]): string {
  return JSON.stringify(
    projection.parse({
      kind: "codant-user-file-view",
      version: 1,
      dataOnly: true,
      files: facts,
    }),
  );
}

export function userFileBaseMessage(message: UserMessage): UserMessage {
  const { files, fileAttachments, ...base } = message;
  void files;
  void fileAttachments;
  return copyNonInitialUserMessage(message, base);
}

/** Same original user anchor and image order; the raw message remains untouched. */
export function withUserFileProjection(
  message: UserMessage,
  facts: readonly FileAttachmentFact[],
): UserMessage {
  const base = userFileBaseMessage(message);
  const text = "\n\n" + userFileProjectionText(facts);
  const projected: UserMessage = {
    ...base,
    content:
      typeof base.content === "string"
        ? base.content + text
        : [...base.content, { type: "text", text }],
    ...(base.contentParts === undefined
      ? {}
      : {
          contentParts: [...base.contentParts, { type: "text", text }],
        }),
  };
  selected.set(projected, Object.freeze([...facts]));
  return copyNonInitialUserMessage(base, projected);
}
