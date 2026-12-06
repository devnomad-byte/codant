import { createHash } from "node:crypto";
import { constants, type Dir } from "node:fs";
import { lstat, open, opendir, realpath } from "node:fs/promises";
import type { FileHandle } from "node:fs/promises";
import { isAbsolute, join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { z } from "zod";
import { runtimePaths } from "@codant/core/platform";
import { sandboxResourceFactSchema } from "@codant/core/sandbox";
import {
  SANDBOX_RESPONSE_BYTES,
  sandboxResourcesParamsSchema,
  sandboxResourcesResponseSchema,
} from "./sandbox-protocol.js";
import type {
  SandboxResource,
  SandboxResourcesParams,
  SandboxResourcesResponse,
} from "./sandbox-protocol.js";

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;
const cursorSchema = z.strictObject({
  version: z.literal(1),
  key: z.string().regex(/^[0-9a-f]{64}$/u),
  after: z.string().max(128),
  at: z.int().nonnegative(),
});
const hash = (value: unknown): string =>
  createHash("sha256").update(JSON.stringify(value)).digest("hex");
const absent = (error: unknown): boolean =>
  error !== null && typeof error === "object" && "code" in error && error.code === "ENOENT";
type CatalogRow = readonly [string, string, SandboxResource["retention"], "directory" | "file"];
const catalog: readonly CatalogRow[] = [
  ["sessions", "可恢复对话原始历史、分段及带来源的模型视图", "history", "directory"],
  ["exec-audit", "非归档执行的任务与安全审计", "history", "directory"],
  ["task-history", "子任务和蚁群的原始执行历史", "history", "directory"],
  ["tasks", "任务持久资源及关联记录", "history", "directory"],
  ["artifacts", "围猎快照、候选、检查与交付证据", "history", "directory"],
  ["inputs", "用户待发消息、指导正文及附件引用", "history", "directory"],
  ["attachments", "原图片及附件资源（按实际入口创建）", "history", "directory"],
  ["changes", "按任务保存的文件成果和差异", "history", "directory"],
  ["memory", "项目与用户记忆、来源和整理记录", "history", "directory"],
  ["memory.db", "记忆索引及持久整理队列", "history", "file"],
  ["task-state.sqlite", "任务、动作及原授权状态数据库", "history", "file"],
  ["skills", "用户安装的技能", "configuration", "directory"],
  ["logs", "按日和体积保存的脱敏模型/运行日志", "history", "directory"],
  ["run", "daemon锁、发现及连接资源", "runtime", "directory"],
  ["sandbox/state", "原生沙箱初始化的非敏感状态", "configuration", "directory"],
  [
    "sandbox/secrets",
    "由原生DACL与DPAPI保护的沙箱凭证（不读取内容）",
    "configuration",
    "directory",
  ],
  ["sandbox/runtime", "每实例/执行的私有资源与追加事实", "retained", "directory"],
  ["sessions/attachments", "普通及恢复会话原图片附件", "history", "directory"],
  ["exec-audit/attachments", "非归档执行原图片附件", "history", "directory"],
];

/** Bounded-memory enumeration. Only fixed resource names and UUID execution facts are readable. */
export class SandboxResources {
  readonly #files = new Set<FileHandle>();
  readonly #dirs = new Set<Dir>();
  #closing = false;
  constructor(
    readonly dataRoot: string,
    readonly source: "daemon" | "offline",
  ) {}
  async #state(path: string, kind: "directory" | "file"): Promise<SandboxResource["diskState"]> {
    try {
      const facts = await lstat(path);
      if (facts.isSymbolicLink() || (kind === "directory" ? !facts.isDirectory() : !facts.isFile()))
        return "unsafe";
      if (resolve(await realpath(path)) !== resolve(path)) return "unsafe";
      return "present";
    } catch (error) {
      return absent(error) ? "absent" : "unreadable";
    }
  }
  async #entries(
    path: string,
    visit: (name: string) => Promise<void>,
    signal?: AbortSignal,
  ): Promise<void> {
    signal?.throwIfAborted();
    if (this.#closing) throw new Error("原沙箱资源读者已关闭。");
    const state = await this.#state(path, "directory");
    if (state === "absent") return;
    if (state !== "present") throw new Error("沙箱资源目录不可确认。");
    const directory = await opendir(path);
    this.#dirs.add(directory);
    try {
      for (;;) {
        signal?.throwIfAborted();
        const entry = await directory.read();
        if (!entry) break;
        if (entry.isDirectory() && !entry.isSymbolicLink() && uuid.test(entry.name))
          await visit(entry.name);
      }
    } finally {
      await directory.close();
      this.#dirs.delete(directory);
    }
  }
  async #executionIds(
    after: string,
    maximum: number,
    at: number,
    signal?: AbortSignal,
  ): Promise<string[]> {
    const ids: string[] = [];
    const base = join(this.dataRoot, "sandbox", "runtime");
    if ((await this.#state(join(this.dataRoot, "sandbox"), "directory")) === "absent") return ids;
    await this.#entries(
      base,
      async (ownerId) => {
        if (ids.length === maximum && ownerId > (ids.at(-1)?.slice(0, 36) ?? "")) return;
        await this.#entries(
          join(base, ownerId),
          async (executionId) => {
            const id = `${ownerId}/${executionId}`;
            if (id <= after || (ids.length === maximum && id >= (ids.at(-1) ?? ""))) return;
            const facts = await lstat(join(base, ownerId, executionId));
            if (facts.birthtimeMs > at) return;
            ids.push(id);
            ids.sort();
            if (ids.length > maximum) ids.pop();
          },
          signal,
        );
      },
      signal,
    );
    return ids;
  }
  async #execution(id: string): Promise<SandboxResource> {
    const [ownerId, executionId] = id.split("/");
    if (!ownerId || !executionId || !uuid.test(ownerId) || !uuid.test(executionId))
      throw new Error("沙箱资源来源无效。");
    const namespace = join(this.dataRoot, "sandbox", "runtime", ownerId, executionId);
    const row: SandboxResource = {
      id: `execution:${id}`,
      kind: "execution",
      path: join(namespace, "work"),
      purpose: "原执行私有资源，跨重启仅观察，不重新派发或自动回收",
      owner: ownerId,
      diskState: "unknown",
      retention: "retained",
      phase: "unknown",
      reason: "原执行事实未确认。",
    };
    const path = join(namespace, "facts.jsonl");
    let file: FileHandle | undefined;
    try {
      for (const dir of [
        join(this.dataRoot, "sandbox"),
        join(this.dataRoot, "sandbox", "runtime"),
        join(this.dataRoot, "sandbox", "runtime", ownerId),
        namespace,
      ])
        if ((await this.#state(dir, "directory")) !== "present") throw new Error("来源已变化。");
      const before = await lstat(path, { bigint: true });
      if (
        !before.isFile() ||
        before.isSymbolicLink() ||
        before.nlink !== 1n ||
        before.size > 65536n
      )
        throw new Error("无效记录文件。");
      file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      this.#files.add(file);
      const captured = await file.stat({ bigint: true });
      if (
        captured.ino !== before.ino ||
        captured.dev !== before.dev ||
        captured.size !== before.size
      )
        throw new Error("来源已变化。");
      const buffer = Buffer.alloc(Number(captured.size));
      let offset = 0;
      while (offset < buffer.length) {
        const result = await file.read(buffer, offset, buffer.length - offset, offset);
        if (result.bytesRead === 0) throw new Error("来源末行不完整。");
        offset += result.bytesRead;
      }
      const raw = new TextDecoder("utf-8", { fatal: true }).decode(buffer);
      if (!raw.endsWith("\n")) throw new Error("原记录末行尚未完成。");
      const lines = raw.slice(0, -1).split("\n");
      if (lines.length < 1 || lines.length > 6) throw new Error("记录数量异常。");
      const facts = lines.map((line) => {
        const fact = sandboxResourceFactSchema.parse(JSON.parse(line));
        if (
          JSON.stringify(fact) !== line ||
          fact.ownerId !== ownerId ||
          fact.executionId !== executionId
        )
          throw new Error("原记录身份或编码不符。");
        return fact;
      });
      const current = await file.stat({ bigint: true });
      if (current.size !== captured.size || current.mtimeNs !== captured.mtimeNs)
        throw new Error("原记录正在更新，请重查。");
      const first = facts[0],
        last = facts.at(-1);
      if (
        !first ||
        !last ||
        first.phase !== "prepared" ||
        facts.some((fact) => fact.workspaceRoot !== first.workspaceRoot || fact.mode !== first.mode)
      )
        throw new Error("原执行来源不符。");
      row.diskState = await this.#state(row.path, "directory");
      row.phase = last.phase;
      row.reason =
        last.phase === "closed"
          ? "原owner已记录执行关闭；文件保留，原生隔离仍需独立验收。"
          : `原owner记录 ${last.phase}/${last.reason}；当前物理状态未确认，保留原资源。`;
    } catch (error) {
      row.diskState = absent(error) ? "absent" : "unknown";
    } finally {
      if (file) {
        await file.close();
        this.#files.delete(file);
      }
    }
    return row;
  }
  async list(
    input: SandboxResourcesParams,
    signal?: AbortSignal,
    installationDirectory?: string | null,
  ): Promise<SandboxResourcesResponse> {
    if (this.#closing) throw new Error("原资源读者已关闭。");
    const params = sandboxResourcesParamsSchema.parse(input);
    const workspace = params.workspace ?? process.cwd();
    if (!isAbsolute(workspace)) throw new Error("工作区必须是绝对路径。");
    const key = hash([this.dataRoot, workspace, this.source]);
    const cursor = params.cursor
      ? cursorSchema.parse(JSON.parse(Buffer.from(params.cursor, "base64url").toString("utf8")))
      : { version: 1 as const, key, after: "", at: Date.now() };
    if (cursor.key !== key || cursor.at > Date.now()) throw new Error("沙箱资源游标与原查询不符。");
    const response: SandboxResourcesResponse = {
      version: 1,
      source: this.source,
      dataRoot: this.dataRoot,
      workspace,
      snapshotId: hash([cursor.key, cursor.at]),
      data: [],
      nextCursor: null,
    };
    let after = cursor.after;
    const rows: SandboxResource[] = [];
    for (const [index, [name, purpose, retention, kind]] of catalog.entries()) {
      const id = `d:${String(index).padStart(3, "0")}`;
      if (id <= after) continue;
      rows.push({
        id,
        kind,
        path: join(this.dataRoot, name),
        purpose,
        owner: "Codant对应持久模块",
        diskState: "unknown",
        retention,
        phase: null,
        reason: "按需创建，原始历史长期保留。",
      });
    }
    rows.push(
      {
        id: "d:097",
        kind: "directory",
        path: join(resolve(workspace), ".codant-backup"),
        purpose: "项目文件写入前像备份",
        owner: "原文件工具",
        diskState: "unknown",
        retention: "history",
        phase: null,
        reason: "不属于用户数据根；保留既有内容。",
      },
      {
        id: "d:098",
        kind: "directory",
        path: join(tmpdir(), "codant-sandbox"),
        purpose: "旧版本沙箱临时位置",
        owner: "历史owner未知",
        diskState: "unknown",
        retention: "retained",
        phase: null,
        reason: "不自动接管、复用或回收。",
      },
      {
        id: "d:099",
        kind: "endpoint",
        path: runtimePaths(this.dataRoot).endpoint,
        purpose: "同一daemon的本地连接端点",
        owner: "daemon",
        diskState: "unknown",
        retention: "runtime",
        phase: null,
        reason: "路径展示不证明daemon正在运行。",
      },
    );
    if (installationDirectory)
      rows.push({
        id: "d:100",
        kind: "directory",
        path: installationDirectory,
        purpose: "本平台固定原生执行器安装位置",
        owner: "产品安装/系统执行器",
        diskState: "unknown",
        retention: "installation",
        phase: null,
        reason: "仅检查目录元数据，不读取产物正文；存在不证明版本、完整性或原生隔离通过。",
      });
    const accept = (row: SandboxResource): boolean => {
      if (response.data.length >= params.limit) return false;
      const candidate = { ...response, data: [...response.data, row] };
      if (Buffer.byteLength(JSON.stringify(candidate)) > SANDBOX_RESPONSE_BYTES - 3072)
        return false;
      response.data.push(row);
      after = row.id;
      return true;
    };
    let more = false;
    for (const row of rows.filter((row) => row.id > cursor.after)) {
      signal?.throwIfAborted();
      if (row.kind === "file" || row.kind === "directory")
        row.diskState = await this.#state(row.path, row.kind);
      if (!accept(row)) {
        more = true;
        break;
      }
    }
    if (!more) {
      const ids = await this.#executionIds(
        after.startsWith("execution:") ? after.slice(10) : "",
        params.limit - response.data.length + 1,
        cursor.at,
        signal,
      );
      for (const id of ids) {
        signal?.throwIfAborted();
        if (!accept(await this.#execution(id))) {
          more = true;
          break;
        }
      }
    }
    if (more && response.data.length === 0) throw new Error("单个沙箱资源超过页预算，未截断路径。");
    response.nextCursor = more
      ? Buffer.from(JSON.stringify({ ...cursor, after })).toString("base64url")
      : null;
    return sandboxResourcesResponseSchema.parse(response);
  }
  async close(): Promise<void> {
    this.#closing = true;
    const failures: unknown[] = [];
    for (const file of this.#files) {
      try {
        await file.close();
        this.#files.delete(file);
      } catch (error) {
        failures.push(error);
      }
    }
    for (const directory of this.#dirs) {
      try {
        await directory.close();
        this.#dirs.delete(directory);
      } catch (error) {
        failures.push(error);
      }
    }
    if (failures.length) throw new AggregateError(failures, "原沙箱资源读者关闭未确认。");
  }
}
