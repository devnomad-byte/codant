import {
  workspaceDiffFileMetadataSchema,
  workspaceDiffConversionHintsSchema,
  workspaceDiffPageSchema,
  workspaceDiffScopeSchema,
} from "@codant/core/workspace-diff";
import type {
  WorkspaceDiffChunk,
  WorkspaceDiffConversionHints,
  WorkspaceDiffFileMetadata,
  WorkspaceDiffPage,
  WorkspaceDiffScope,
} from "@codant/core/workspace-diff";

export interface WorkspaceDiffDecodedRecord {
  readonly record: number;
  readonly metadata: WorkspaceDiffFileMetadata;
  readonly patch: Uint8Array<ArrayBuffer> | undefined;
  readonly stderr: Uint8Array<ArrayBuffer> | undefined;
}
interface Fragment {
  readonly kind: WorkspaceDiffChunk["kind"];
  readonly record: number;
  readonly sha256: string;
  readonly bytes: Uint8Array<ArrayBuffer>;
  offset: number;
}
const emptyHash = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";
async function hash(bytes: Uint8Array<ArrayBuffer>): Promise<string> {
  const digest = new Uint8Array(await globalThis.crypto.subtle.digest("SHA-256", bytes));
  return Array.from(digest, (value) => value.toString(16).padStart(2, "0")).join("");
}
function decode(body: string): Uint8Array<ArrayBuffer> {
  const binary = atob(body);
  if (btoa(binary) !== body) throw new Error("原差异分段base64不是无损规范编码。");
  return Uint8Array.from(binary, (character) => character.charCodeAt(0));
}
function text(bytes: Uint8Array<ArrayBuffer>): string {
  return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
}

/** One captured query streams full validated records; buffers only one bounded byte stream and one current record. */
export class WorkspaceDiffDecoder {
  #identity: string | undefined;
  #scope: WorkspaceDiffScope | undefined;
  #hints: WorkspaceDiffConversionHints | undefined;
  #requiresHints = false;
  #fragment: Fragment | undefined;
  #metadata: WorkspaceDiffFileMetadata | undefined;
  #patch: Uint8Array<ArrayBuffer> | undefined;
  #stderr: Uint8Array<ArrayBuffer> | undefined;
  #record = 0;
  #outputBytes = 0;
  #lastPage: string | undefined;
  #busy = false;
  #failed = false;
  #finished = false;
  readonly #paths = new Set<string>();
  readonly #views = {
    staged: { records: 0, compared: 0, equal: 0, changed: 0, partial: 0 },
    worktree: { records: 0, compared: 0, equal: 0, changed: 0, partial: 0 },
    untracked: { records: 0, compared: 0, equal: 0, changed: 0, partial: 0 },
  };
  get scope(): WorkspaceDiffScope | undefined {
    return this.#scope;
  }
  get conversionHints(): WorkspaceDiffConversionHints | undefined {
    return this.#hints;
  }
  get finished(): boolean {
    return this.#finished && !this.#failed;
  }

  #expected(): WorkspaceDiffChunk["kind"] {
    if (this.#scope === undefined) return "scope";
    if (this.#requiresHints && this.#hints === undefined) return "hints";
    if (this.#metadata === undefined) return "file";
    if (this.#patch === undefined) return "patch";
    return "stderr";
  }
  #finishRecord(output: WorkspaceDiffDecodedRecord[]): void {
    const metadata = this.#metadata;
    if (metadata === undefined) throw new Error("原差异记录缺完整元数据。");
    if (
      metadata.comparison !== undefined &&
      (this.#patch === undefined || this.#stderr === undefined)
    )
      return;
    const view = this.#views[metadata.view];
    view.records++;
    if (metadata.comparison !== undefined) view.compared++;
    if (!metadata.complete) view.partial++;
    else if (metadata.status === "equal") view.equal++;
    else if (metadata.status !== "sparse-absent") view.changed++;
    this.#paths.add(metadata.path);
    output.push(
      Object.freeze({ record: this.#record, metadata, patch: this.#patch, stderr: this.#stderr }),
    );
    this.#record++;
    this.#metadata = undefined;
    this.#patch = undefined;
    this.#stderr = undefined;
  }
  #adoptMetadata(bytes: Uint8Array<ArrayBuffer>, output: WorkspaceDiffDecodedRecord[]): void {
    const metadata = workspaceDiffFileMetadataSchema.parse(JSON.parse(text(bytes)));
    this.#metadata = metadata;
    if (metadata.comparison !== undefined) {
      const comparison = metadata.comparison;
      if (comparison.patch.bytes + comparison.stderr.bytes > 4 * 1024 * 1024)
        throw new Error("原差异单记录超过查询Git输出总预算。");
      for (const kind of ["patch", "stderr"] as const) {
        if (comparison[kind].bytes !== 0) continue;
        if (comparison[kind].sha256 !== emptyHash) throw new Error("原差异空输出摘要不符。");
        if (kind === "patch") this.#patch = new Uint8Array(0);
        else this.#stderr = new Uint8Array(0);
      }
    }
    this.#finishRecord(output);
  }
  async #adopt(fragment: Fragment, output: WorkspaceDiffDecodedRecord[]): Promise<void> {
    if ((await hash(fragment.bytes)) !== fragment.sha256)
      throw new Error("原差异完整字节摘要不符，未采用记录。");
    if (fragment.kind === "scope") {
      this.#scope = workspaceDiffScopeSchema.parse(JSON.parse(text(fragment.bytes)));
      return;
    }
    if (fragment.kind === "hints") {
      const hints = workspaceDiffConversionHintsSchema.parse(JSON.parse(text(fragment.bytes)));
      for (const source of hints.sources) {
        if (source.state !== "captured") continue;
        if (
          source.body === undefined ||
          source.encoding === undefined ||
          source.bytes === undefined ||
          source.sha256 === undefined
        )
          throw new Error("原转换声明缺完整字节证据，未采用提示。");
        const bytes =
          source.encoding === "utf8" ? new TextEncoder().encode(source.body) : decode(source.body);
        if (
          bytes.length !== source.bytes ||
          (source.encoding === "utf8" && text(bytes) !== source.body) ||
          (await hash(bytes)) !== source.sha256
        )
          throw new Error("原转换声明字节、编码或摘要不符，未采用提示。");
      }
      this.#hints = hints;
      return;
    }
    if (fragment.kind === "file") {
      this.#adoptMetadata(fragment.bytes, output);
      return;
    }
    const declared = this.#metadata?.comparison?.[fragment.kind];
    if (
      declared === undefined ||
      declared.bytes !== fragment.bytes.length ||
      declared.sha256 !== fragment.sha256
    )
      throw new Error("原差异输出不是当前记录声明的完整字节。");
    if (declared.encoding === "utf8") text(fragment.bytes);
    this.#outputBytes += fragment.bytes.length;
    if (this.#outputBytes > 4 * 1024 * 1024) throw new Error("同原差异快照Git输出总预算超过4MiB。");
    if (fragment.kind === "patch") this.#patch = fragment.bytes;
    else this.#stderr = fragment.bytes;
    this.#finishRecord(output);
  }
  async accept(raw: WorkspaceDiffPage): Promise<readonly WorkspaceDiffDecodedRecord[]> {
    if (this.#busy || this.#failed) throw new Error("原差异解码正在进行或已失败，不能继续拼接。");
    const page = workspaceDiffPageSchema.parse(raw);
    const serialized = JSON.stringify(page);
    if (serialized === this.#lastPage) return [];
    if (this.#finished) throw new Error("原差异快照已经读完，不能拼接新页。");
    const identity = JSON.stringify([
      page.sessionId,
      page.queryId,
      page.version,
      page.capturedAt,
      page.summary,
    ]);
    if (this.#identity !== undefined && this.#identity !== identity)
      throw new Error("原差异页身份和完整计数不符，未采用记录。");
    this.#identity = identity;
    this.#requiresHints = page.summary.conversionHints === "captured";
    this.#busy = true;
    try {
      const output: WorkspaceDiffDecodedRecord[] = [];
      for (const chunk of page.chunks) {
        if (this.#fragment === undefined) {
          const expected = this.#expected();
          if (
            chunk.kind !== expected ||
            chunk.record !== (expected === "scope" || expected === "hints" ? 0 : this.#record) ||
            chunk.offset !== 0
          )
            throw new Error("原差异字节流顺序或记录范围不符。");
          this.#fragment = {
            kind: chunk.kind,
            record: chunk.record,
            sha256: chunk.sha256,
            bytes: new Uint8Array(chunk.totalBytes),
            offset: 0,
          };
        }
        const fragment = this.#fragment;
        if (
          fragment.kind !== chunk.kind ||
          fragment.record !== chunk.record ||
          fragment.sha256 !== chunk.sha256 ||
          fragment.bytes.length !== chunk.totalBytes ||
          fragment.offset !== chunk.offset
        )
          throw new Error("原差异分段缺连续的同来源完整字节。");
        const bytes = decode(chunk.body);
        if (bytes.length !== chunk.bytes) throw new Error("原差异分段真实长度不符。");
        fragment.bytes.set(bytes, fragment.offset);
        fragment.offset += bytes.length;
        if (fragment.offset === fragment.bytes.length) {
          await this.#adopt(fragment, output);
          this.#fragment = undefined;
        }
      }
      if (page.nextCursor === undefined) {
        const totals = Object.values(this.#views).reduce(
          (sum, view) => ({
            records: sum.records + view.records,
            compared: sum.compared + view.compared,
            equal: sum.equal + view.equal,
            changed: sum.changed + view.changed,
            partial: sum.partial + view.partial,
          }),
          { records: 0, compared: 0, equal: 0, changed: 0, partial: 0 },
        );
        if (
          Object.entries(totals).some(
            ([key, value]) => page.summary.counts[key as keyof typeof totals] !== value,
          )
        )
          throw new Error("原差异总计数未覆盖完整已知记录。");
        if (
          this.#scope === undefined ||
          (this.#requiresHints && this.#hints === undefined) ||
          this.#fragment !== undefined ||
          this.#metadata !== undefined ||
          this.#record !== page.summary.counts.records ||
          this.#paths.size !== page.summary.counts.paths ||
          JSON.stringify(this.#views) !== JSON.stringify(page.summary.views)
        )
          throw new Error("原差异尾页未覆盖声明的完整已知清单，不能当作读完。");
        this.#finished = true;
      }
      this.#lastPage = serialized;
      return output;
    } catch (error) {
      this.#failed = true;
      throw error;
    } finally {
      this.#busy = false;
    }
  }
}
