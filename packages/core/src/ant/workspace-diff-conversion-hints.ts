import { createHash } from "node:crypto";
import { relative, resolve, sep } from "node:path";
import { workspaceDiffConversionHintsSchema } from "../context/workspace-diff-schema.js";
import type { WorkspaceDiffConversionHints } from "../context/workspace-diff-schema.js";
import type { WorkspaceDiffCapture } from "./workspace-diff-capture.js";
import type { WorkspaceDiffSource } from "./workspace-diff-source.js";
import type { WorkspaceDiffGitBudget } from "./workspace-diff-git-budget.js";
import { readWorkspaceDiffBlob, workspaceDiffPath } from "./workspace-diff-records.js";

type HintSource = WorkspaceDiffConversionHints["sources"][number];
const digest = (raw: Buffer): string => createHash("sha256").update(raw).digest("hex");
const relevant =
  /^(?:core\.(?:autocrlf|eol|safecrlf|checkroundtripencoding|attributesfile)|filter\..+\.(?:clean|smudge|process|required))$/iu;
function original(raw: Buffer): Pick<HintSource, "encoding" | "body" | "bytes" | "sha256"> {
  try {
    const body = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(raw);
    return { encoding: "utf8", body, bytes: raw.length, sha256: digest(raw) };
  } catch {
    return {
      encoding: "base64",
      body: raw.toString("base64"),
      bytes: raw.length,
      sha256: digest(raw),
    };
  }
}

/** Same-source declarations only: no pattern evaluation, conversion, global source IO or filter execution. */
export class WorkspaceDiffConversionHintsCapture {
  readonly #sources: HintSource[] = [];
  readonly #unresolved = new Set<string>([
    "全局、系统和Git info属性未获本次来源授权，未读取；Git逻辑关系未比较。",
    "text/eol/working-tree-encoding/ident/filter仅保留声明；未执行匹配、宏展开或转换。",
  ]);
  readonly #attributes = new Set<string>();
  readonly #index = new Map<string, WorkspaceDiffSource["objects"]["stages"][number][]>();
  #bounded = false;
  constructor(
    private readonly source: WorkspaceDiffSource,
    private readonly capture: WorkspaceDiffCapture,
    private readonly budget: WorkspaceDiffGitBudget,
  ) {
    for (const stage of source.objects.stages) {
      if (stage.path !== ".gitattributes" && !stage.path.endsWith("/.gitattributes")) continue;
      const rows = this.#index.get(stage.path) ?? [];
      rows.push(stage);
      this.#index.set(stage.path, rows);
    }
  }
  #value(): WorkspaceDiffConversionHints {
    return {
      kind: "not-compared",
      conversionExecuted: false,
      matchingEvaluated: false,
      complete: this.#unresolved.size === 0,
      sources: this.#sources,
      unresolved: [...this.#unresolved],
    };
  }
  #add(value: HintSource): boolean {
    if (this.#bounded) return false;
    const candidate = { ...this.#value(), sources: [...this.#sources, value] };
    if (
      candidate.sources.length > 1024 ||
      Buffer.byteLength(JSON.stringify(candidate)) > 176 * 1024
    ) {
      this.#bounded = true;
      this.#unresolved.add("转换来源提示达到数量或字节预算；其余声明未知、未比较。");
      return false;
    }
    this.#sources.push(Object.freeze(value));
    return true;
  }
  #configuration(): void {
    for (const row of this.source.configurationRows) {
      if (!relevant.test(row.key)) continue;
      if (this.#bounded) break;
      const raw = row.rawValue ?? Buffer.alloc(0);
      if (raw.length > 128 * 1024 || row.key.length > 4096) {
        this.#unresolved.add("已捕获转换配置声明超提示预算，未解释或执行。");
        continue;
      }
      this.#add({
        kind: "configuration",
        origin: row.origin,
        row: row.row,
        key: row.key,
        state: "captured",
        ...original(raw),
        ...(row.rawValue === null ? { reason: "原Git配置为无显式值的布尔声明。" } : {}),
      });
    }
  }
  async #attribute(path: string): Promise<void> {
    this.source.assert();
    this.budget.assertCurrent();
    if (this.source.excludedPath(path)) {
      this.#unresolved.add("属性来源位于原宿主排除域，未读取、未比较。");
      this.#add({ kind: "attributes", origin: path, state: "excluded" });
      return;
    }
    try {
      const result = await this.capture.readSourceBytes(path, 128 * 1024);
      if (result.entry.kind === "file" && result.bytes !== undefined) {
        const version = {
          dev: String(result.entry.version.dev),
          ino: String(result.entry.version.ino),
          size: String(result.entry.version.size),
          mtimeNs: String(result.entry.version.mtimeNs),
          ctimeNs: String(result.entry.version.ctimeNs),
          mode: String(result.entry.version.mode),
          uid: String(result.entry.version.uid),
          nlink: String(result.entry.version.nlink),
        };
        this.#add({
          kind: "attributes",
          origin: path,
          state: "captured",
          version,
          ...original(result.bytes),
        });
        return;
      }
      if (result.entry.kind !== "absent") {
        this.#unresolved.add("属性来源不是可解释的原regularfile；链接未跟随、转换未比较。");
        this.#add({ kind: "attributes", origin: path, state: "unsupported" });
        return;
      }
      const context = this.source.context;
      const repository = context.worktree.root;
      if (repository === null) throw new Error("原属性回退缺当前仓库根。");
      const repositoryPath = relative(repository, resolve(context.layout.sourceRoot, path))
        .split(sep)
        .join("/");
      workspaceDiffPath(Buffer.from(repositoryPath));
      const stages = this.#index.get(repositoryPath) ?? [];
      const stage = stages.length === 1 && stages[0]?.stage === 0 ? stages[0] : undefined;
      if (stage === undefined) {
        if (stages.length !== 0) this.#unresolved.add("index属性回退存在冲突stage，未知、未比较。");
        this.#add({
          kind: "attributes",
          origin: path,
          state: stages.length === 0 ? "absent" : "unsupported",
        });
        return;
      }
      if (stage.mode !== "100644" && stage.mode !== "100755") {
        this.#unresolved.add("index属性回退不是regular blob，未比较。");
        this.#add({ kind: "attributes", origin: path, state: "unsupported", oid: stage.oid });
        return;
      }
      const blob = await readWorkspaceDiffBlob(
        this.source.reader(),
        stage.oid,
        context.format.objectFormat,
        Math.max(
          0,
          Math.min(
            128 * 1024,
            this.budget.remainingBytes,
            32 * 1024 * 1024 - this.capture.capturedBytes,
          ),
        ),
      );
      await this.capture.bytes(blob.bytes);
      this.#add({
        kind: "attributes",
        origin: path,
        state: "captured",
        oid: stage.oid,
        reason: "工作树属性缺失；此为同原index stage0的原始blob回退声明。",
        ...original(blob.bytes),
      });
    } catch (cause) {
      this.source.assert();
      this.#unresolved.add("属性来源预算、版本或读取未确认；声明未知、Git逻辑关系未比较。");
      this.#add({
        kind: "attributes",
        origin: path,
        state: "unavailable",
        reason:
          cause instanceof RangeError ? "完整声明超过原有界捕获预算。" : "原来源或资源未确认。",
      });
    }
  }
  async collect(paths: Iterable<string>): Promise<WorkspaceDiffConversionHints> {
    this.source.assert();
    this.#configuration();
    const context = this.source.context;
    if (resolve(context.layout.sourceRoot) !== resolve(context.worktree.root ?? ""))
      this.#unresolved.add("Session上方的仓库属性目录未获授权，未读取、未比较。");
    for (const path of paths) {
      if (this.source.excludedPath(path)) continue;
      workspaceDiffPath(Buffer.from(path));
      const parts = path.split("/");
      for (let index = 0; index < parts.length; index++) {
        const attribute = [...parts.slice(0, index), ".gitattributes"].join("/");
        if (this.#attributes.has(attribute)) continue;
        if (this.#attributes.size >= 10_000 || this.#bounded) {
          this.#unresolved.add("其余属性祖先达到同查询预算，未读取、未比较。");
          break;
        }
        this.#attributes.add(attribute);
        try {
          await this.#attribute(attribute);
        } catch {
          this.#unresolved.add("原属性读取资源或查询时间未收束，停止新声明读取。");
          this.#bounded = true;
          break;
        }
      }
      if (this.#bounded) break;
    }
    return workspaceDiffConversionHintsSchema.parse(this.#value());
  }
}
