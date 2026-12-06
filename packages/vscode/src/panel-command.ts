import { inputImageSchema } from "@codant/api/image-input-protocol";
import {
  sessionFileReferenceSchema,
  sessionSendV13ParamsSchema,
} from "@codant/api/daily-input-protocol";
import { SESSION_INPUT_BYTES } from "@codant/api/session-input-protocol";
import { sessionActivityIdentitySchema } from "@codant/api/session-queue-protocol";
import type { PanelCommand, PanelOrigin } from "./panel-types.js";

const originKeys = ["version", "command", "viewId", "sceneRevision", "sessionId"];
function record(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) return false;
  return Reflect.ownKeys(value).every(
    (key) =>
      typeof key === "string" &&
      Object.getOwnPropertyDescriptor(value, key)?.get === undefined &&
      Object.getOwnPropertyDescriptor(value, key)?.set === undefined,
  );
}
function keys(value: Record<string, unknown>, names: readonly string[]): boolean {
  const actual = Reflect.ownKeys(value);
  return (
    actual.length === names.length &&
    actual.every((key) => typeof key === "string" && names.includes(key))
  );
}
function count(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}
function id(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= 256;
}
function text(value: unknown, limit: number): value is string {
  return (
    typeof value === "string" &&
    value.length <= limit &&
    new TextEncoder().encode(value).byteLength <= limit
  );
}
function draft(value: Record<string, unknown>): { submissionId: string; revision: number } | null {
  const parsed = sessionSendV13ParamsSchema
    .unwrap()
    .shape.submissionId.safeParse(value.submissionId);
  return parsed.success && count(value.revision)
    ? { submissionId: parsed.data, revision: value.revision }
    : null;
}
function path(value: unknown): string | null {
  const parsed = sessionFileReferenceSchema.safeParse({ path: value });
  return parsed.success ? parsed.data.path : null;
}
/** Strict local IPC. It grants no read, mutation, approval or daemon ownership. */
export function parsePanelCommand(value: unknown): PanelCommand | null {
  if (!record(value) || value.version !== 1) return null;
  if (value.command === "ready") {
    return keys(value, ["version", "command"]) ? { version: 1, command: "ready" } : null;
  }
  if (
    !id(value.viewId) ||
    !count(value.sceneRevision) ||
    !(value.sessionId === null || id(value.sessionId))
  )
    return null;
  const origin: PanelOrigin & { version: 1 } = {
    version: 1,
    viewId: value.viewId,
    sceneRevision: value.sceneRevision,
    sessionId: value.sessionId,
  };
  const exact = (...fields: string[]): boolean => keys(value, [...originKeys, ...fields]);
  switch (value.command) {
    case "history.image":
    case "history.imageCancel": {
      if (
        !count(value.readerId) ||
        value.readerId === 0 ||
        typeof value.requestId !== "string" ||
        !/^[0-9a-f]{32}$/u.test(value.requestId)
      )
        return null;
      const request = { ...origin, readerId: value.readerId, requestId: value.requestId };
      if (value.command === "history.imageCancel")
        return exact("readerId", "requestId") ? { ...request, command: value.command } : null;
      return exact("readerId", "requestId", "lineOffset", "partIndex") &&
        count(value.lineOffset) &&
        count(value.partIndex) &&
        value.partIndex < 2048
        ? {
            ...request,
            command: value.command,
            lineOffset: value.lineOffset,
            partIndex: value.partIndex,
          }
        : null;
    }
    case "localDraft.show":
    case "localDraft.attach":
      return exact("token") && id(value.token)
        ? { ...origin, command: value.command, token: value.token }
        : null;
    case "localDraft.copy": {
      const owned = draft(value);
      return exact("token", "submissionId", "revision", "requestId") &&
        id(value.token) &&
        owned !== null &&
        typeof value.requestId === "string" &&
        /^[0-9a-f]{32}$/u.test(value.requestId)
        ? {
            ...origin,
            ...owned,
            command: value.command,
            token: value.token,
            requestId: value.requestId,
          }
        : null;
    }
    case "localDraft.hide":
      return exact() ? { ...origin, command: value.command } : null;
    case "originals.show":
    case "originals.check":
    case "originals.copy": {
      const parsed = sessionSendV13ParamsSchema
        .unwrap()
        .shape.submissionId.safeParse(value.operationId);
      if (!parsed.success) return null;
      if (value.command !== "originals.copy")
        return exact("operationId")
          ? { ...origin, command: value.command, operationId: parsed.data }
          : null;
      const owned = draft(value);
      return exact("operationId", "submissionId", "revision", "requestId") &&
        owned !== null &&
        typeof value.requestId === "string" &&
        /^[0-9a-f]{32}$/u.test(value.requestId)
        ? {
            ...origin,
            ...owned,
            command: value.command,
            operationId: parsed.data,
            requestId: value.requestId,
          }
        : null;
    }
    case "queue.compose": {
      const owned = draft(value);
      return exact(
        "inputId",
        "inputRevision",
        "queueVersion",
        "edit",
        "submissionId",
        "revision",
      ) &&
        owned !== null &&
        id(value.inputId) &&
        count(value.inputRevision) &&
        value.inputRevision > 0 &&
        count(value.queueVersion) &&
        typeof value.edit === "boolean"
        ? {
            ...origin,
            ...owned,
            command: value.command,
            inputId: value.inputId,
            inputRevision: value.inputRevision,
            queueVersion: value.queueVersion,
            edit: value.edit,
          }
        : null;
    }
    case "queue.editSave":
    case "queue.editCancel":
    case "queue.editRefresh":
    case "queue.editStatus":
    case "queue.editRelease": {
      const owned = draft(value);
      return exact("submissionId", "revision") && owned !== null
        ? { ...origin, ...owned, command: value.command }
        : null;
    }
    case "draft.deliver": {
      const owned = draft(value),
        target = sessionActivityIdentitySchema.safeParse(value.target);
      return exact("submissionId", "revision", "mode", "target") &&
        owned !== null &&
        target.success &&
        target.data.sessionId === value.sessionId &&
        (value.mode === "steer" || value.mode === "interrupt-send")
        ? { ...origin, ...owned, command: value.command, mode: value.mode, target: target.data }
        : null;
    }
    case "bridge.select":
    case "bridge.connect":
    case "session.new":
    case "catalog.more":
    case "catalog.previous":
    case "history.more":
    case "history.close":
    case "plan.read":
    case "plan.more":
    case "context.read":
    case "context.compact":
    case "context.refresh":
    case "usage.read":
    case "usage.more":
    case "diff.more":
    case "diff.refresh":
    case "diff.close":
    case "swarm.read":
    case "queue.read":
    case "queue.more":
    case "queue.detailClose":
    case "queue.moveCancel":
    case "originals.list":
    case "originals.close":
      return exact() ? { ...origin, command: value.command } : null;
    case "queue.saved":
    case "queue.savedNext":
    case "queue.savedPrevious":
    case "queue.savedClose":
      return exact() ? { ...origin, command: value.command } : null;
    case "queue.status":
      return exact("operationId") && id(value.operationId)
        ? { ...origin, command: value.command, operationId: value.operationId }
        : null;
    case "queue.savedBody":
      return exact("inputId", "revision") &&
        id(value.inputId) &&
        count(value.revision) &&
        value.revision >= 1
        ? { ...origin, command: value.command, inputId: value.inputId, revision: value.revision }
        : null;
    case "queue.detail":
    case "queue.moveMark":
    case "queue.moveBefore":
    case "queue.manage": {
      if (
        !id(value.inputId) ||
        !count(value.revision) ||
        value.revision < 1 ||
        !count(value.queueVersion)
      )
        return null;
      const selection = {
        inputId: value.inputId,
        revision: value.revision,
        queueVersion: value.queueVersion,
      };
      if (value.command !== "queue.manage")
        return exact("inputId", "revision", "queueVersion")
          ? { ...origin, ...selection, command: value.command }
          : null;
      return exact("inputId", "revision", "queueVersion", "action", "beforeInputId") &&
        (value.action === "requeue" ||
          value.action === "pause" ||
          value.action === "resume" ||
          value.action === "withdraw" ||
          value.action === "move") &&
        (value.beforeInputId === null || id(value.beforeInputId))
        ? {
            ...origin,
            ...selection,
            command: value.command,
            action: value.action,
            beforeInputId: value.beforeInputId,
          }
        : null;
    }
    case "catalog.open":
      return exact("source") && (value.source === "sessions" || value.source === "archives")
        ? { ...origin, command: value.command, source: value.source }
        : null;
    case "session.attach":
      return exact("id") && id(value.id)
        ? { ...origin, command: value.command, id: value.id }
        : null;
    case "session.resume":
    case "history.open":
      return exact("id", "source") &&
        id(value.id) &&
        (value.source === "sessions" || value.source === "archives")
        ? { ...origin, command: value.command, id: value.id, source: value.source }
        : null;
    case "diff.open": {
      const selected = value.path === null ? null : path(value.path);
      return exact("path") && (value.path === null || selected !== null)
        ? { ...origin, command: value.command, path: selected }
        : null;
    }
    case "diff.openFile":
      return exact("record") && count(value.record)
        ? { ...origin, command: value.command, record: value.record }
        : null;
    case "mode.set":
      return exact("mode") &&
        (value.mode === "plan" ||
          value.mode === "confirm" ||
          value.mode === "auto" ||
          value.mode === "full")
        ? { ...origin, command: value.command, mode: value.mode }
        : null;
    case "approval.respond":
      return exact("approvalId", "decision") &&
        id(value.approvalId) &&
        (value.decision === "approved" ||
          value.decision === "approved_for_session" ||
          value.decision === "denied" ||
          value.decision === "abort")
        ? {
            ...origin,
            command: value.command,
            approvalId: value.approvalId,
            decision: value.decision,
          }
        : null;
    case "swarm.message":
      return exact("antId", "text") &&
        id(value.antId) &&
        text(value.text, 65536) &&
        value.text.length > 0
        ? { ...origin, command: value.command, antId: value.antId, text: value.text }
        : null;
    case "submission.status":
    case "submission.copy":
    case "submission.cancel": {
      const parsed = sessionSendV13ParamsSchema
        .unwrap()
        .shape.submissionId.safeParse(value.submissionId);
      return exact("submissionId") && parsed.success
        ? { ...origin, command: value.command, submissionId: parsed.data }
        : null;
    }
    case "draft.replace": {
      const owned = draft(value);
      return exact("submissionId", "revision", "text") &&
        owned !== null &&
        text(value.text, SESSION_INPUT_BYTES)
        ? { ...origin, ...owned, command: value.command, text: value.text }
        : null;
    }
    case "draft.submit": {
      const owned = draft(value);
      return exact("submissionId", "revision", "operation") &&
        owned !== null &&
        (value.operation === "message" || value.operation === "init")
        ? { ...origin, ...owned, command: value.command, operation: value.operation }
        : null;
    }
    case "image.choose":
    case "file.choose":
    case "file.more":
    case "file.dismiss": {
      const owned = draft(value);
      return exact("submissionId", "revision") && owned !== null
        ? { ...origin, ...owned, command: value.command }
        : null;
    }
    case "image.paste": {
      const owned = draft(value);
      const image = inputImageSchema.safeParse(value.image);
      return exact("submissionId", "revision", "image") && owned !== null && image.success
        ? { ...origin, ...owned, command: value.command, image: image.data }
        : null;
    }
    case "image.remove": {
      const owned = draft(value);
      return exact("submissionId", "revision", "imageId") && owned !== null && id(value.imageId)
        ? { ...origin, ...owned, command: value.command, imageId: value.imageId }
        : null;
    }
    case "file.query": {
      const owned = draft(value);
      const query = value.query === "" ? "" : path(value.query);
      return exact("submissionId", "revision", "query") && owned !== null && query !== null
        ? { ...origin, ...owned, command: value.command, query }
        : null;
    }
    case "file.select": {
      const owned = draft(value);
      const selected = path(value.path);
      return exact("submissionId", "revision", "path") && owned !== null && selected !== null
        ? { ...origin, ...owned, command: value.command, path: selected }
        : null;
    }
    case "file.remove": {
      const owned = draft(value);
      return exact("submissionId", "revision", "index") &&
        owned !== null &&
        count(value.index) &&
        value.index < 8
        ? { ...origin, ...owned, command: value.command, index: value.index }
        : null;
    }
    default:
      return null;
  }
}
