import { createHash } from "node:crypto";
import { ConfigError } from "../model/types.js";
import {
  sessionGuidanceAdoptionSchema,
  sessionGuidancePreparedSchema,
  sessionGuidanceSourceSchema,
} from "../context/session-guidance-schema.js";
import type {
  SessionGuidanceAdoption,
  SessionGuidancePrepared,
  SessionGuidanceRecovery,
  SessionGuidanceSource,
} from "../context/session-guidance-schema.js";
import { sessionFileReferencesSchema } from "../context/file-attachment-schema.js";
import type { SessionEntry, SessionSendOptions } from "./session-types.js";
import {
  appendClosingSessionHistory,
  appendSessionHistory,
  envelopesOf,
  messageOfEnvelope,
} from "./history-manager.js";
import { recordOf } from "./history-record.js";
import { storeUserImageMessage } from "./image-history.js";
import type { ImageFiles } from "./image-files.js";
import { sessionsDir } from "./session-history.js";
import { recordSessionUserFiles } from "./session-user-file-input.js";
import type { SessionFileReadContext } from "./session-file-reader.js";
import { hasPendingSessionFileInput } from "./session-file-history.js";
import { SESSION_GUIDANCE_RECORD_BYTES } from "./session-guidance-reader.js";

interface Pending {
  readonly entry: SessionEntry;
  readonly session: SessionEntry["session"];
  readonly history: SessionEntry["session"]["history"];
  readonly writer: NonNullable<SessionEntry["historyWriter"]>;
  readonly prepared: SessionGuidancePrepared;
  readonly index: number;
  readonly text: string;
  readonly context: SessionFileReadContext;
  readonly images: ImageFiles;
  active: boolean;
  userAdded: boolean;
}
const pending = new WeakMap<SessionEntry, Pending>();
const instructions = new WeakMap<
  SessionEntry,
  { taskId: string; generation: number; text: string }
>();
export function hasPendingSessionGuidance(entry: SessionEntry): boolean {
  return pending.has(entry);
}
export function currentSessionGuidanceText(
  entry: SessionEntry,
  taskId: string,
  generation: number,
): string | undefined {
  const current = instructions.get(entry);
  return current?.taskId === taskId && current.generation === generation ? current.text : undefined;
}

/** Storage settlement never re-reads attachments, appends a missing marker or samples a model. */
export async function settleSessionGuidance(
  entry: SessionEntry,
  applying = false,
): Promise<SessionGuidanceRecovery | undefined> {
  const owned = pending.get(entry);
  if (owned === undefined) return undefined;
  owned.images.assertSettled(owned.context.scope);
  owned.context.readOwner.assertSettled(owned.context.scope);
  if (
    (owned.active && !applying) ||
    entry !== owned.entry ||
    entry.session !== owned.session ||
    entry.session.history !== owned.history ||
    entry.historyWriter !== owned.writer ||
    entry.pendingHistory !== undefined ||
    owned.writer.hasUnconfirmedWork ||
    hasPendingSessionFileInput(entry) ||
    owned.history.length !== owned.index + (owned.userAdded ? 1 : 0)
  )
    throw new ConfigError("原指导采用的历史或资源owner未确认，未释放或重放");
  if (owned.userAdded) {
    const item = envelopesOf(owned.history)[owned.index];
    if (
      item?.id !== owned.prepared.source.userRecordId ||
      JSON.stringify(item.guidance) !== JSON.stringify(owned.prepared.source)
    )
      throw new ConfigError("原指导用户锚点变化，未采用或删除其它模型消息");
  }
  const result = await owned.writer.readGuidance(owned.prepared);
  if (
    pending.get(entry) !== owned ||
    entry.session !== owned.session ||
    entry.session.history !== owned.history
  )
    throw new ConfigError("原指导查回期间owner变化，未确认采用");
  if (result.state === "viewAdopted") {
    if (!owned.userAdded || entry.persistedMessages !== owned.history.length)
      throw new ConfigError("原指导采用缺同一个已保存RAM用户，未重造消息");
    instructions.set(entry, {
      taskId: owned.prepared.source.activity.taskId,
      generation: owned.prepared.source.activity.generation,
      text: owned.text,
    });
  } else if (owned.userAdded) {
    if (entry.persistedMessages !== owned.index && entry.persistedMessages !== owned.index + 1)
      throw new ConfigError("未采用指导的原模型游标不符，审计保留");
    // This is only the derived model view; the original user and sidecar remain in raw history.
    owned.history.pop();
    entry.persistedMessages = owned.index;
  }
  pending.delete(entry);
  return result;
}

interface Capture {
  readonly entry: SessionEntry;
  readonly context: SessionFileReadContext;
}
export type SessionGuidanceBody = Pick<SessionSendOptions, "images" | "files"> & {
  readonly text: string;
};

/** One actual Task history consumer. Connection authorization stays with the API caller. */
export class SessionGuidanceHistory {
  constructor(
    private readonly capture: (source: SessionGuidanceSource) => Capture,
    private readonly imageFiles: ImageFiles,
  ) {}

  async prepare(source: SessionGuidanceSource): Promise<SessionGuidancePrepared> {
    const selected = sessionGuidanceSourceSchema.parse(source);
    const { entry, context } = this.capture(selected);
    if (pending.has(entry)) throw new ConfigError("原指导采用尚未确认，未准备第二份输入");
    const directory = entry.session.historyDirectory ?? sessionsDir();
    await appendSessionHistory(directory, entry.session.id, entry, context.execution.signal);
    this.#same(selected, entry);
    const writer = entry.historyWriter;
    if (writer === undefined) throw new ConfigError("原指导准备缺历史writer");
    const base = await writer.checkpoint();
    this.#same(selected, entry);
    return sessionGuidancePreparedSchema.parse({ source: selected, base });
  }

  async apply(
    prepared: SessionGuidancePrepared,
    body: SessionGuidanceBody,
    assertAuthorized: () => void,
  ): Promise<SessionGuidanceAdoption> {
    const selected = sessionGuidancePreparedSchema.parse(prepared);
    const authorize = assertAuthorized;
    authorize();
    const captured = this.capture(selected.source);
    const { entry } = captured;
    const context = { ...captured.context, assertAuthorized: authorize };
    const check = (): void => {
      authorize();
      this.#same(selected.source, entry);
    };
    const writer = entry.historyWriter;
    if (
      pending.has(entry) ||
      writer === undefined ||
      entry.pendingHistory !== undefined ||
      entry.persistedMessages !== entry.session.history.length ||
      writer.hasUnconfirmedWork ||
      envelopesOf(entry.session.history).some((item) => item.id === selected.source.userRecordId)
    )
      throw new ConfigError("原指导的用户ID、历史游标或待存owner不符，未再次插入");
    if (
      typeof body.text !== "string" ||
      body.text.length === 0 ||
      Buffer.byteLength(body.text) > 256 * 1024
    )
      throw new ConfigError("指导文本超过原256KiB预算，未截断保存");
    const text = body.text;
    const files =
      body.files === undefined ? undefined : sessionFileReferencesSchema.parse(body.files);
    const images = body.images?.map((image) => ({ ...image }));
    const base = await writer.checkpoint();
    check();
    if (pending.has(entry) || JSON.stringify(base) !== JSON.stringify(selected.base))
      throw new ConfigError("原指导准备基点已变化，未重绑或追加");
    const owned: Pending = {
      entry,
      session: entry.session,
      history: entry.session.history,
      writer,
      prepared: selected,
      index: entry.session.history.length,
      text,
      context,
      images: this.imageFiles,
      active: true,
      userAdded: false,
    };
    pending.set(entry, owned);
    try {
      const directory = entry.session.historyDirectory ?? sessionsDir();
      const user = await storeUserImageMessage(
        {
          role: "user",
          content: images?.length
            ? [
                { type: "text", text },
                ...images.map((image) => ({ type: "image" as const, ...image })),
              ]
            : text,
          ...(files === undefined ? {} : { files }),
        },
        entry.session.id,
        directory,
        { files: this.imageFiles, scope: entry.scout, signal: context.execution.signal },
      );
      check();
      const item = {
        id: selected.source.userRecordId,
        message: user,
        source: "user" as const,
        createdAt: Date.now(),
        guidance: selected.source,
      };
      messageOfEnvelope(item);
      const userLine = JSON.stringify(recordOf(user, "user", item)) + "\n";
      if (Buffer.byteLength(userLine) > SESSION_GUIDANCE_RECORD_BYTES)
        throw new ConfigError("原指导用户审计超查回界限，未接受截断记录");
      let attachmentSha256: string | undefined;
      if (files !== undefined) {
        const recorded = recordSessionUserFiles(entry, user, directory, context);
        owned.userAdded = owned.history[owned.index] === user;
        const attachment = await recorded;
        check();
        attachmentSha256 = attachment.attachmentSha256;
      } else {
        owned.history.push(user);
        owned.userAdded = true;
      }
      check();
      const marker = sessionGuidanceAdoptionSchema.parse({
        ts: Date.now(),
        role: "system",
        name: "codant_guidance_adoption",
        version: 1,
        source: selected.source,
        base: selected.base,
        result: {
          algorithm: "append-guidance-v1",
          userRecordSha256: createHash("sha256").update(userLine).digest("hex"),
          ...(attachmentSha256 === undefined ? {} : { attachmentSha256 }),
        },
      });
      const batch = (entry.pendingHistory = {
        end: owned.history.length,
        context: false,
        payload: (files === undefined ? userLine : "") + JSON.stringify(marker) + "\n",
      });
      await writer.append(batch.payload);
      if (
        entry.pendingHistory !== batch ||
        entry.session !== owned.session ||
        entry.session.history !== owned.history
      )
        throw new ConfigError("原指导确认批次或模型视图变化，未推进采用水位");
      entry.persistedMessages = batch.end;
      delete entry.pendingHistory;
      const confirmed = await settleSessionGuidance(entry, true);
      if (confirmed?.state !== "viewAdopted") throw new ConfigError("原指导采用未由原writer确认");
      check();
      return confirmed.adoption;
    } finally {
      owned.active = false;
    }
  }

  async reconcile(
    entry: SessionEntry,
    prepared: SessionGuidancePrepared,
  ): Promise<SessionGuidanceRecovery> {
    const selected = sessionGuidancePreparedSchema.parse(prepared);
    const writer = entry.historyWriter;
    if (entry.session.id !== selected.source.activity.sessionId || writer === undefined)
      throw new ConfigError("指定指导缺原会话历史owner，未新建任务或读取附件");
    const owned = pending.get(entry);
    if (owned?.active === true) throw new ConfigError("原指导采用仍在执行，不能并发结算");
    if (owned !== undefined && JSON.stringify(owned.prepared) !== JSON.stringify(selected))
      throw new ConfigError("另一原指导尚未结算，未替换恢复对象");
    this.imageFiles.assertSettled(entry.scout);
    entry.scout.readResources?.assertSettled(entry.scout);
    await writer.recover();
    await appendClosingSessionHistory(
      entry.session.historyDirectory ?? sessionsDir(),
      entry.session.id,
      entry,
    );
    return (await settleSessionGuidance(entry)) ?? writer.readGuidance(selected);
  }

  #same(source: SessionGuidanceSource, entry: SessionEntry): void {
    if (this.capture(source).entry !== entry)
      throw new ConfigError("原指导执行owner变化，未派给新任务");
  }
}
