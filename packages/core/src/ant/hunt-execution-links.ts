import { dirname, join, parse, sep } from "node:path";

import { filesystemPathKey, gitMetadataPath } from "../platform.js";
import type { WorkingBaselineEntry } from "./hunt-snapshot-baseline.js";
type LinkEntry = Pick<WorkingBaselineEntry, "path" | "type" | "targetBytes">;

type Route = { base: Buffer[]; tokens: Buffer[]; absolute: boolean };
/** Dot-dot is evaluated after each real captured link, never before link expansion. */
export class HuntExecutionLinks {
  readonly #entries = new Map<string, LinkEntry>();
  constructor(
    private readonly baseline: Readonly<{ sourceRoot: string; entries: readonly LinkEntry[] }>,
    private readonly guard: () => void,
    private readonly resolveEntry: (path: string) => Promise<LinkEntry | undefined>,
    private readonly aliases: readonly string[],
  ) {
    for (const entry of baseline.entries) {
      const key = this.#key(this.#parts(Buffer.from(entry.path === "." ? "" : entry.path)));
      if (this.#entries.has(key)) throw new Error("链接原完整基线重复名称");
      this.#entries.set(key, entry);
    }
  }
  #parts(bytes: Buffer): Buffer[] {
    const output: Buffer[] = [];
    let begin = 0;
    for (let offset = 0; offset <= bytes.length; offset++)
      if (
        offset === bytes.length ||
        bytes[offset] === 47 ||
        (sep !== "/" && bytes[offset] === 92)
      ) {
        this.guard();
        if (offset !== begin) output.push(Buffer.from(bytes.subarray(begin, offset)));
        begin = offset + 1;
      }
    return output;
  }
  #join(parts: readonly Buffer[]): Buffer {
    return Buffer.concat(
      parts.flatMap((part, index) => (index === 0 ? [part] : [Buffer.from("/"), part])),
    );
  }
  #key(parts: readonly Buffer[]): string {
    const raw = this.#join(parts);
    if (sep === "/") return raw.toString("hex");
    const text = raw.toString("utf8");
    if (!Buffer.from(text).equals(raw)) throw new Error("Windows链接路径字节不可表达");
    return filesystemPathKey(text);
  }
  #route(own: readonly Buffer[], raw: Buffer): Route {
    this.guard();
    if (raw.length === 0 || raw.length > 4096 || raw.includes(0))
      throw new Error("原链接目标为空/NUL/超过4KiB");
    let absolute = raw[0] === 47,
      tokens = this.#parts(raw);
    if (sep !== "/") {
      const text = raw.toString("utf8");
      if (!Buffer.from(text).equals(raw)) throw new Error("Windows链接字节不可表达");
      const root = parse(text).root;
      absolute = root !== "";
      if (absolute) {
        const source = join(this.baseline.sourceRoot, ...own.map((part) => part.toString("utf8")));
        const prefix = gitMetadataPath(dirname(source), root, this.baseline.sourceRoot);
        tokens = [
          ...this.#parts(Buffer.from(prefix)),
          ...this.#parts(Buffer.from(text.slice(root.length))),
        ];
      }
    }
    if (!absolute)
      return {
        base: own.slice(0, -1).map((part) => Buffer.from(part)),
        tokens,
        absolute: false,
      };
    const roots = this.aliases
      .map((value) => this.#parts(Buffer.from(value)))
      .sort((a, b) => b.length - a.length);
    const root = roots.find(
      (parts) =>
        parts.length <= tokens.length &&
        parts.every((part, index) => {
          const token = tokens[index];
          if (token === undefined) throw new Error("原链接根组件缺实际原token");
          return this.#key([part]) === this.#key([token]);
        }),
    );
    if (root === undefined) throw new Error("原绝对链接未在同Snapshot真实已授权根/alias内");
    return { base: [], tokens: tokens.slice(root.length), absolute: true };
  }
  #text(entry: LinkEntry): Buffer {
    if (entry.type !== "symlink" || entry.targetBytes === undefined)
      throw new Error("原链接缺实际raw target");
    const raw = Buffer.from(entry.targetBytes, "base64");
    if (raw.toString("base64") !== entry.targetBytes) throw new Error("原链接Base64变化");
    return raw;
  }
  async resolve(entry: LinkEntry): Promise<
    Readonly<{
      original: Buffer;
      emitted: Buffer;
      type: "dir" | "file";
      mapped: boolean;
    }>
  > {
    this.guard();
    const own = this.#parts(Buffer.from(entry.path));
    if (this.#entries.get(this.#key(own)) !== entry)
      throw new Error("链接缺同原完整baseline实际entry");
    const original = this.#text(entry),
      initial = this.#route(own, original);
    let base = initial.base,
      queue = initial.tokens,
      final: LinkEntry | undefined;
    const seen = new Map<string, Buffer[]>();
    let expanded = 0,
      metadata = 0;
    while (queue.length !== 0) {
      this.guard();
      const [part, ...rest] = queue;
      if (part === undefined) throw new Error("原链接队列缺实际原组件");
      queue = rest;
      if (part.equals(Buffer.from("."))) continue;
      if (part.equals(Buffer.from(".."))) {
        if (base.length === 0) throw new Error("原链接展开后越过完整捕获根，依赖未隔离");
        base.pop();
        final = this.#entries.get(this.#key(base));
        continue;
      }
      const requested = [...base, part];
      let candidate = this.#entries.get(this.#key(requested));
      if (candidate === undefined) {
        const raw = this.#join(requested),
          text = raw.toString("utf8");
        if (!Buffer.from(text).equals(raw)) throw new Error("未捕获链接字节缺可表达的实际负事实");
        candidate = await this.resolveEntry(text);
        this.guard();
        if (candidate === undefined) {
          final = undefined;
          break;
        }
        const actual = this.#parts(Buffer.from(candidate.path === "." ? "" : candidate.path));
        if (this.#entries.get(this.#key(actual)) !== candidate)
          throw new Error("链接alias未对应同baseline实际entry");
      }
      const actual = this.#parts(Buffer.from(candidate.path === "." ? "" : candidate.path));
      if (candidate.type === "symlink") {
        const key = this.#key(actual),
          prior = seen.get(key);
        if (
          prior !== undefined &&
          queue.length >= prior.length &&
          prior.every((token, index) => {
            const current = queue[queue.length - prior.length + index];
            if (current === undefined) throw new Error("原链接闭包队列缺实际组件");
            return token.equals(current);
          })
        ) {
          final = undefined;
          break;
        }
        if (++expanded > this.baseline.entries.length + 1)
          throw new Error("原链接闭包超已捕entry预算");
        metadata += queue.reduce((bytes, token) => bytes + token.length, 0) + key.length;
        if (metadata > 32 * 1024 * 1024) throw new Error("原链接闭包元数据超过32MiB");
        seen.set(
          key,
          queue.map((token) => Buffer.from(token)),
        );
        const route = this.#route(actual, this.#text(candidate));
        base = route.base;
        queue = [...route.tokens, ...queue];
        final = undefined;
      } else {
        base = actual;
        final = candidate;
        if (candidate.type !== "directory" && queue.length !== 0) {
          final = undefined;
          break;
        }
      }
    }
    if (queue.length === 0 && base.length === 0) final = this.#entries.get(this.#key([]));
    let emitted: Buffer = Buffer.from(original);
    if (initial.absolute) {
      emitted = this.#join([...own.slice(0, -1).map(() => Buffer.from("..")), ...initial.tokens]);
      if (emitted.length === 0) emitted = Buffer.from(".");
    }
    if (emitted.length > 4096) throw new Error("映射链接完整文本超过4KiB");
    return Object.freeze({
      original,
      emitted,
      type: final?.type === "directory" ? "dir" : "file",
      mapped: !emitted.equals(original),
    });
  }
}
