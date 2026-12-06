import { createHash } from "node:crypto";

import { ConfigError } from "../model/types.js";
import type { NeutralMessage } from "../model/types.js";
import { fileAttachmentFactSchema } from "./file-attachment-schema.js";
import type { FileAttachmentFact } from "./file-attachment-schema.js";
import { userFileStateSchema } from "./user-file-history.js";
import { userFileBaseMessage, withUserFileProjection } from "./user-file-projection.js";
import { estimateText, ITEM_LIMIT } from "./estimate.js";

type UserMessage = Extract<NeutralMessage, { role: "user" }>;

function omitted(fact: FileAttachmentFact): FileAttachmentFact {
  if (!("prefix" in fact)) return fact;
  return fileAttachmentFactSchema.parse({
    kind: fact.kind,
    version: fact.version,
    recordId: fact.recordId,
    userRecordId: fact.userRecordId,
    sessionId: fact.sessionId,
    taskId: fact.taskId,
    rootTaskId: fact.rootTaskId,
    submissionId: fact.submissionId,
    requestedPath: fact.requestedPath,
    status: "omitted",
    text: "",
    reason:
      "本模型请求预算不足，附件正文未交付；原保存状态 " +
      fact.status +
      "，完整保存的来源和正文仍保留在原历史。",
  });
}

function prefix(fact: FileAttachmentFact, text: string): FileAttachmentFact {
  if (!("prefix" in fact)) return fact;
  return fileAttachmentFactSchema.parse({
    ...fact,
    status: "truncated",
    text,
    projection: {
      startByte: 0,
      endByte: Buffer.byteLength(text),
      sha256: createHash("sha256").update(text, "utf8").digest("hex"),
    },
    reason:
      "本模型请求预算只交付此UTF-8前缀；原保存状态 " +
      fact.status +
      "，原记录未修改，未将未交付正文称为已读。",
  });
}

function textFits(message: UserMessage): boolean {
  const text =
    typeof message.content === "string"
      ? message.content
      : message.content
          .filter((part) => part.type === "text")
          .map((part) => part.text)
          .join("");
  return estimateText(text) <= ITEM_LIMIT;
}

/** Both normal and compact consumers measure their actual final body through fits. */
export function projectUserFileMessage(
  message: UserMessage,
  fits: (candidate: UserMessage) => boolean,
): UserMessage | undefined {
  if (message.files === undefined) {
    if (message.fileAttachments !== undefined)
      throw new ConfigError("附件缺原用户选择，未交付模型，原历史保留");
    return fits(message) ? message : undefined;
  }
  const state = userFileStateSchema.parse({
    files: message.files,
    ...(message.fileAttachments === undefined ? {} : { fileAttachments: message.fileAttachments }),
  });
  if (state.fileAttachments === undefined)
    throw new ConfigError("原用户附件保存尚未确认，未交付模型；原输入与待写批次保留");
  if (!textFits(userFileBaseMessage(message))) return undefined;
  const selected = state.fileAttachments.map(omitted);
  const view = (facts: readonly FileAttachmentFact[]): UserMessage =>
    withUserFileProjection(message, facts);
  const accept = (candidate: UserMessage): boolean => textFits(candidate) && fits(candidate);
  let result = view(selected);
  if (!accept(result)) return undefined;
  for (const [index, fact] of state.fileAttachments.entries()) {
    if (!("prefix" in fact)) continue;
    const full = [...selected];
    full[index] = fact;
    const complete = view(full);
    if (accept(complete)) {
      selected[index] = fact;
      result = complete;
      continue;
    }
    const characters = Array.from(fact.text);
    let low = 0,
      high = fact.status === "included" ? Math.max(0, characters.length - 1) : characters.length;
    while (low < high) {
      const middle = Math.ceil((low + high) / 2);
      const candidate = [...selected];
      candidate[index] = prefix(fact, characters.slice(0, middle).join(""));
      if (accept(view(candidate))) low = middle;
      else high = middle - 1;
    }
    if (low > 0) {
      selected[index] = prefix(fact, characters.slice(0, low).join(""));
      result = view(selected);
    }
  }
  return result;
}
