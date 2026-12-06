import { createHash, randomUUID } from "node:crypto";
import type { HistoryCatalogPage, SessionHistoryReader } from "@codant/core/ant";
import { ConfigError } from "@codant/core/model";

import type { ScoutRuntimeLike } from "./connection-types.js";
import { MAX_FRAME_BYTES } from "./framing.js";
import {
  HISTORY_IMAGE_CHUNK_BYTES,
  HISTORY_IMAGE_MAX_BYTES,
  sessionHistoryImageParamsSchema,
  sessionHistoryImageResponseSchema,
  sessionHistoryAttachmentReadParamsSchema,
  sessionHistoryAttachmentReadResponseSchema,
  sessionHistorySourceReadParamsSchema,
  sessionHistorySourceReadResponseSchema,
} from "./history-attachment-protocol.js";
import type { SessionHistoryImageParams } from "./history-attachment-protocol.js";
import {
  sessionCatalogParamsSchema,
  sessionCatalogResponseSchema,
  sessionHistoryOpenParamsSchema,
  sessionHistoryOpenResponseSchema,
  sessionHistoryReadParamsSchema,
  sessionHistoryReadResponseSchema,
  sessionHistoryCloseParamsSchema,
  sessionHistoryCloseResponseSchema,
} from "./protocol.js";

interface HistoryRequestOptions {
  readonly sessions?: ScoutRuntimeLike["sessions"] | undefined;
  readonly run: (operation: () => Promise<void>, onFailure: (error: unknown) => void) => void;
  readonly send: (value: unknown) => boolean;
  readonly fail: (id: string | null, code: number, message: string) => void;
  readonly failOperation: (id: string, error: unknown) => void;
  /** True only after this connection negotiated protocol 0.4. */
  readonly supports: () => boolean;
}
type HistorySessions = ScoutRuntimeLike["sessions"] &
  Required<
    Pick<
      ScoutRuntimeLike["sessions"],
      "historyCatalog" | "openHistory" | "readHistory" | "closeHistory"
    >
  >;
type CatalogInput = ReturnType<typeof sessionCatalogParamsSchema.parse>;
type CatalogResult = ReturnType<typeof sessionCatalogResponseSchema.parse>;
const RESULT_BYTES = 14 * 1024,
  FRAME_BYTES = 16 * 1024,
  REQUEST_ID_BYTES = 1024;
const MAX_ACTIVE_IMAGE_PREVIEWS = 4;
const IMAGE_IDLE_MS = 30_000;
// Each admission owns at most one 5 MiB image, including in-flight opens and abandoned transfers.
let activeImagePreviews = 0;

interface HistoryImageTransfer {
  readonly id: string;
  readonly bytes: Buffer;
  timer: NodeJS.Timeout | undefined;
}

/** Connection-owned browsing only; never binds an active session, mode or approval owner. */
export class SessionHistoryRequests {
  readonly #options: HistoryRequestOptions;
  #epoch = 0;
  #reader: SessionHistoryReader | undefined;
  #readerEpoch: number | undefined;
  // A single published handle also permits close while its replacement is still opening.
  #publishedHandle: string | undefined;
  #image: HistoryImageTransfer | undefined;
  #openingImage = false;
  #maintenance: Promise<void> = Promise.resolve();
  #disposal: Promise<void> | undefined;
  #disposed = false;

  constructor(options: HistoryRequestOptions) {
    this.#options = options;
  }

  get supported(): boolean {
    const sessions = this.#options.sessions;
    return (
      typeof sessions?.historyCatalog === "function" &&
      typeof sessions.openHistory === "function" &&
      typeof sessions.readHistory === "function" &&
      typeof sessions.closeHistory === "function"
    );
  }

  handle(id: string, method: string, params: unknown): boolean {
    if (
      method !== "session/catalog" &&
      method !== "session/historyOpen" &&
      method !== "session/historyRead" &&
      method !== "session/historyImage" &&
      method !== "session/historyClose"
    )
      return false;
    const o = this.#options;
    if (Buffer.byteLength(JSON.stringify(id)) > REQUEST_ID_BYTES) {
      const message = "History request id exceeds 1KiB JSON encoding";
      const frame = { jsonrpc: "2.0", id, error: { code: -32602, message } };
      o.fail(
        Buffer.byteLength(JSON.stringify(frame) + "\n") <= MAX_FRAME_BYTES ? id : null,
        -32602,
        message,
      );
      return true;
    }
    const runtime = o.sessions;
    if (
      !o.supports() ||
      typeof runtime?.historyCatalog !== "function" ||
      typeof runtime.openHistory !== "function" ||
      typeof runtime.readHistory !== "function" ||
      typeof runtime.closeHistory !== "function"
    ) {
      o.fail(id, -32601, "Read-only history requires protocol 0.4 and an available runtime");
      return true;
    }
    if (this.#disposed) {
      o.fail(id, -32022, "历史读取连接已关闭，已读内容保留。");
      return true;
    }
    // The function checks above establish the four owned runtime operations without copying them.
    const sessions = runtime as HistorySessions;
    if (method === "session/catalog") {
      const input = sessionCatalogParamsSchema.safeParse(params);
      if (!input.success) o.fail(id, -32602, "Invalid params");
      else if (
        input.data.cursor !== undefined &&
        (input.data.cursor.source !== input.data.source ||
          (input.data.source === "sessions"
            ? input.data.cursor.id.includes(".arc-")
            : !/^.+\.arc-\d+$/u.test(input.data.cursor.id)))
      )
        o.fail(id, -32602, "Invalid history source or cursor");
      else
        o.run(
          () => this.#catalog(id, input.data, sessions),
          (error) => o.failOperation(id, error),
        );
    } else if (method === "session/historyOpen") {
      const input = sessionHistoryOpenParamsSchema.safeParse(params);
      if (!input.success) o.fail(id, -32602, "Invalid params");
      else if (
        input.data.source === "sessions"
          ? input.data.id.includes(".arc-")
          : !/^.+\.arc-\d+$/u.test(input.data.id)
      )
        o.fail(id, -32602, "Invalid history source or id");
      else {
        const epoch = this.#invalidate();
        o.run(
          () => this.#queue(() => this.#open(id, input.data, epoch, sessions)),
          (error) => o.failOperation(id, error),
        );
      }
    } else if (method === "session/historyRead") {
      const sources = sessionHistorySourceReadParamsSchema.safeParse(params);
      const modern = sessionHistoryAttachmentReadParamsSchema.safeParse(params);
      const input = sources.success
        ? sources
        : modern.success
          ? modern
          : sessionHistoryReadParamsSchema.safeParse(params);
      const reader = this.#reader,
        epoch = this.#readerEpoch;
      if (!input.success) o.fail(id, -32602, "Invalid params");
      else if (!reader || reader.handle !== input.data.handle || epoch !== this.#epoch) {
        o.fail(id, -32022, "历史读取句柄无效或已关闭，已读内容保留，请按Home重新打开。");
      } else
        o.run(
          async () => {
            this.#check(epoch);
            const page = await sessions.readHistory(reader, input.data.cursor, sources.success);
            this.#check(epoch);
            if (this.#reader !== reader || this.#readerEpoch !== epoch)
              throw new ConfigError("历史读取归属已变化，已读内容保留，请按Home重新打开。");
            // Validate/project the cached business result intact, independently of this request id.
            const withoutSources = page.fragments.filter(
              (fragment) => fragment.kind !== "zhipuSource" && fragment.kind !== "zhipuSourceEnd",
            );
            this.#reply(
              id,
              sources.success
                ? sessionHistorySourceReadResponseSchema.parse({
                    ...page,
                    attachments: true,
                    sourceDetails: true,
                  })
                : modern.success
                  ? sessionHistoryAttachmentReadResponseSchema.parse({
                      ...page,
                      fragments: withoutSources,
                      attachments: true,
                    })
                  : sessionHistoryReadResponseSchema.parse({
                      ...page,
                      fragments: withoutSources.filter(
                        (fragment) =>
                          fragment.kind !== "attachment" && fragment.kind !== "attachmentEnd",
                      ),
                    }),
            );
          },
          (error) => o.failOperation(id, error),
        );
    } else if (method === "session/historyImage") {
      const input = sessionHistoryImageParamsSchema.safeParse(params);
      const reader = this.#reader;
      const epoch = this.#readerEpoch;
      const load = sessions.readHistoryImage;
      if (!input.success) o.fail(id, -32602, "Invalid params");
      else if (typeof load !== "function")
        o.fail(id, -32601, "Original history image preview is unavailable");
      else if (!reader || reader.handle !== input.data.handle || epoch !== this.#epoch)
        o.fail(id, -32022, "历史图片不属于当前原历史句柄。");
      else
        o.run(
          () => this.#imageRequest(id, input.data, reader, epoch, load.bind(sessions)),
          (error) => o.failOperation(id, error),
        );
    } else {
      const input = sessionHistoryCloseParamsSchema.safeParse(params);
      if (!input.success) o.fail(id, -32602, "Invalid params");
      else if (
        input.data.handle !== this.#publishedHandle &&
        input.data.handle !== this.#reader?.handle
      )
        o.fail(id, -32022, "历史读取句柄不属于本连接或已关闭。");
      else {
        this.#invalidate();
        o.run(
          () =>
            this.#queue(async () => {
              await this.#release();
              this.#publishedHandle = undefined;
              this.#check();
              this.#reply(id, sessionHistoryCloseResponseSchema.parse({ ok: true }));
            }),
          (error) => o.failOperation(id, error),
        );
      }
    }
    return true;
  }

  endInput(): void {
    // The connection has stopped admitting requests. Keep accepted reads and their reader
    // valid until their replies drain or the connection physically closes.
  }

  dispose(): Promise<void> {
    if (!this.#disposed) {
      this.#disposed = true;
      this.#invalidate();
    }
    if (this.#disposal) return this.#disposal;
    const operation = this.#queue(async () => {
      await this.#release();
      this.#publishedHandle = undefined;
    });
    this.#disposal = operation;
    // Keep the caller's actual rejection; only allow a later disposal to retry physical release.
    void operation.then(undefined, () => {
      if (this.#disposal === operation) this.#disposal = undefined;
    });
    return operation;
  }

  #invalidate(): number {
    this.#readerEpoch = undefined;
    this.#releaseImage();
    return ++this.#epoch;
  }

  #releaseImage(): void {
    const image = this.#image;
    if (image === undefined) return;
    this.#image = undefined;
    clearTimeout(image.timer);
    activeImagePreviews--;
  }

  #keepImage(image: HistoryImageTransfer): void {
    clearTimeout(image.timer);
    image.timer = setTimeout(() => {
      if (this.#image === image) this.#releaseImage();
    }, IMAGE_IDLE_MS);
    image.timer.unref();
  }

  async #imageRequest(
    id: string,
    input: SessionHistoryImageParams,
    reader: SessionHistoryReader,
    epoch: number,
    load: NonNullable<HistorySessions["readHistoryImage"]>,
  ): Promise<void> {
    this.#check(epoch);
    if (input.action === "probe") {
      this.#reply(id, sessionHistoryImageResponseSchema.parse(input));
      return;
    }
    if (input.action === "open") {
      if (
        this.#image !== undefined ||
        this.#openingImage ||
        activeImagePreviews >= MAX_ACTIVE_IMAGE_PREVIEWS
      )
        throw new ConfigError("历史图片预览正在读取或达到容量上限。");
      this.#openingImage = true;
      activeImagePreviews++;
      let retained = false;
      try {
        const image = await load(reader, input.lineOffset, input.partIndex);
        this.#check(epoch);
        if (this.#reader !== reader || this.#readerEpoch !== epoch)
          throw new ConfigError("原历史图片读取归属已变化。");
        if (
          !Buffer.isBuffer(image.bytes) ||
          image.bytes.length < 1 ||
          image.bytes.length > HISTORY_IMAGE_MAX_BYTES
        )
          throw new ConfigError("原历史图片超出预览大小预算。");
        const transfer = { id: randomUUID(), bytes: image.bytes, timer: undefined };
        const opened = sessionHistoryImageResponseSchema.parse({
          ...input,
          previewId: transfer.id,
          mime: image.mime,
          bytes: image.bytes.length,
          sha256: createHash("sha256").update(image.bytes).digest("hex"),
        });
        this.#image = transfer;
        retained = true;
        this.#keepImage(transfer);
        try {
          this.#reply(id, opened);
        } catch (error) {
          if (this.#image === transfer) this.#releaseImage();
          throw error;
        }
      } finally {
        this.#openingImage = false;
        if (!retained) activeImagePreviews--;
      }
      return;
    }
    const image = this.#image;
    if (image === undefined || image.id !== input.previewId)
      throw new ConfigError("历史图片预览不属于原记录或已关闭。");
    if (input.action === "close") {
      this.#releaseImage();
      this.#reply(id, sessionHistoryImageResponseSchema.parse(input));
    } else {
      if (input.offset >= image.bytes.length)
        throw new ConfigError("历史图片读取偏移超出原图范围。");
      this.#keepImage(image);
      this.#reply(
        id,
        sessionHistoryImageResponseSchema.parse({
          ...input,
          dataB64: image.bytes
            .subarray(input.offset, input.offset + HISTORY_IMAGE_CHUNK_BYTES)
            .toString("base64"),
        }),
      );
    }
  }

  #check(epoch?: number): void {
    if (this.#disposed || (epoch !== undefined && epoch !== this.#epoch))
      throw new ConfigError("历史读取已关闭或被新的打开操作取消，已读内容保留，请按Home重新打开。");
  }

  #queue(operation: () => Promise<void>): Promise<void> {
    const queued = this.#maintenance.then(operation);
    // A failed request must not poison later release retries; its own promise still rejects.
    this.#maintenance = queued.then(
      () => undefined,
      () => undefined,
    );
    return queued;
  }

  async #release(): Promise<void> {
    const reader = this.#reader;
    if (!reader) return;
    const sessions = this.#options.sessions;
    if (!sessions?.closeHistory) throw new ConfigError("历史释放管理器不可用，释放未确认。");
    await sessions.closeHistory(reader); // Manager retains the owner on failure, including after stop.
    if (this.#reader === reader) this.#reader = undefined;
  }

  async #open(
    id: string,
    input: ReturnType<typeof sessionHistoryOpenParamsSchema.parse>,
    epoch: number,
    sessions: HistorySessions,
  ): Promise<void> {
    this.#check(epoch);
    await this.#release();
    this.#check(epoch);
    const reader = await sessions.openHistory(input.id, input.source);
    this.#reader = reader; // Own even a superseded capture until its real close succeeds.
    const previousHandle = this.#publishedHandle;
    try {
      this.#check(epoch);
      const result = sessionHistoryOpenResponseSchema.parse({
        handle: reader.handle,
        source: reader.source,
        id: reader.id,
        size: reader.size,
        capturedAt: reader.capturedAt,
      });
      this.#readerEpoch = epoch;
      this.#publishedHandle = reader.handle;
      this.#reply(id, result);
    } catch (error) {
      this.#readerEpoch = undefined;
      if (this.#publishedHandle === reader.handle) this.#publishedHandle = previousHandle;
      try {
        await this.#release();
      } catch (closeError) {
        throw new ConfigError(
          `历史打开未完成，关闭历史来源失败，释放未确认：${closeError instanceof Error ? closeError.message : String(closeError)}`,
          { cause: new AggregateError([error, closeError], "历史打开与释放失败") },
        );
      }
      throw error;
    }
  }

  async #catalog(id: string, input: CatalogInput, sessions: HistorySessions): Promise<void> {
    this.#check();
    const page = await sessions.historyCatalog({
      source: input.source,
      limit: input.limit,
      direction: input.direction,
      ...(input.cursor === undefined ? {} : { cursor: input.cursor }),
    });
    this.#check();
    this.#reply(id, this.#catalogResult(page, input));
  }

  #catalogResult(page: HistoryCatalogPage, input: CatalogInput): CatalogResult {
    if (page.rowCursors.length !== page.data.length || page.data.length > 20)
      throw new ConfigError("历史列表的精确位置不一致。");
    const rows = page.data.map((row, index) => {
      const cursor = page.rowCursors[index];
      if (!cursor || cursor.source !== input.source || cursor.id !== row.id)
        throw new ConfigError("历史列表的来源或精确位置不一致。");
      // Explicit public projection: never expose rowCursors, filesystem identity or core fields.
      return {
        id: row.id,
        messages: row.messages,
        size: row.size,
        updatedAt: Math.floor(row.updatedAt / 1000),
        ...(row.firstUserMessage === undefined ? {} : { firstUserMessage: row.firstUserMessage }),
      };
    });
    if (rows.length === 0) {
      const result = sessionCatalogResponseSchema.parse({
        data: [],
        ...(page.nextCursor === undefined ? {} : { nextCursor: page.nextCursor }),
        ...(page.previousCursor === undefined ? {} : { previousCursor: page.previousCursor }),
      });
      if (Buffer.byteLength(JSON.stringify(result)) <= RESULT_BYTES) return result;
    }
    const nearestSuffix = input.direction === "newer" && input.cursor !== undefined;
    for (let count = rows.length; count > 0; count--) {
      const start = nearestSuffix ? rows.length - count : 0,
        end = start + count;
      const first = page.rowCursors[start],
        last = page.rowCursors[end - 1];
      if (!first || !last) throw new ConfigError("历史列表缺少精确游标。");
      const result = sessionCatalogResponseSchema.parse({
        data: rows.slice(start, end),
        ...(end < rows.length || page.nextCursor !== undefined
          ? {
              nextCursor: { source: last.source, id: last.id, mtimeMs: last.mtimeMs },
            }
          : {}),
        ...(start > 0 || page.previousCursor !== undefined
          ? {
              previousCursor: { source: first.source, id: first.id, mtimeMs: first.mtimeMs },
            }
          : {}),
      });
      if (Buffer.byteLength(JSON.stringify(result)) <= RESULT_BYTES) return result;
    }
    throw new ConfigError("单条历史列表及其游标超出传输预算，无法省略该项，请检查文件名长度。");
  }

  #reply(id: string, result: unknown): void {
    if (Buffer.byteLength(JSON.stringify(result)) > RESULT_BYTES)
      throw new ConfigError("历史响应超出14KiB业务预算，原文未截断。");
    const frame = { jsonrpc: "2.0", id, result };
    if (Buffer.byteLength(JSON.stringify(frame) + "\n") > FRAME_BYTES)
      throw new ConfigError("历史响应超出16KiB传输预算，原文未截断。");
    this.#options.send(frame);
  }
}
