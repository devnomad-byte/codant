import { createHash } from "node:crypto";
import { dirname, join } from "node:path";
import { z } from "zod";
import { coldGraphNodeSchema, coldRelativePath } from "./hunt-cold-schemas.js";
import type { HuntColdFile, HuntColdSelection, HuntColdTreeEntry } from "./hunt-cold-types.js";
import type { HuntColdReader } from "./hunt-cold-reader.js";

const hash = z.string().regex(/^[a-f0-9]{64}$/u);
const graphHeader = z.strictObject({
  kind: z.literal("header"),
  base: hash,
  ours: hash,
  theirs: hash,
  status: z.literal("clean"),
  complete: z.literal(true),
});
const stageSchema = z.object({
  kind: z.literal("stage"),
  path: coldRelativePath,
  mode: z.enum(["100644", "100755", "120000"]),
  stage: z.literal(0),
  raw: z.string(),
  rawPath: z.string(),
});
type Node = z.infer<typeof coldGraphNodeSchema>;
/** Full graph and physical bytes are verified together; no tree is reconstructed from query summaries. */
export class HuntColdCandidate {
  readonly #nodes: Node[] = [];
  readonly #paths = new Set<string>();
  readonly #stages = new Map<string, z.infer<typeof stageSchema>>();
  readonly #payloads = new Map<
    HuntColdTreeEntry,
    { path: string; bytes: number; sha256: string }
  >();
  #graph: HuntColdFile | undefined;
  #loaded = false;
  constructor(
    private readonly selection: HuntColdSelection,
    private readonly reader: HuntColdReader,
    private readonly guard: () => void,
  ) {}
  async load(): Promise<
    Readonly<{
      graph: HuntColdFile;
      entries: readonly HuntColdTreeEntry[];
      payloads: ReadonlyMap<HuntColdTreeEntry, { path: string; bytes: number; sha256: string }>;
    }>
  > {
    if (this.#loaded) throw new Error("冷完整candidate不得替换原读取");
    this.#loaded = true;
    let tail = Buffer.alloc(0),
      records = 0,
      bytes = 0,
      metadata = 0;
    this.#graph = await this.reader.file(
      this.selection.graph.path,
      this.selection.graph,
      async (raw) => {
        this.guard();
        const block = Buffer.concat([tail, raw]);
        let begin = 0;
        for (let at = 0; at < block.length; at++)
          if (block[at] === 10) {
            const row = block.subarray(begin, at);
            begin = at + 1;
            if (
              row.length === 0 ||
              row.length > 65536 ||
              !Buffer.from(row.toString("utf8")).equals(row)
            )
              throw new Error("冷graph原行不完整/UTF8/64KiB预算");
            const value: unknown = JSON.parse(row.toString("utf8"));
            if (records++ === 0) {
              const header = graphHeader.parse(value);
              if (header.base !== this.selection.baseSHA256)
                throw new Error("冷graph原base版本变化");
            } else if (typeof value === "object" && value !== null && "kind" in value) {
              if (value.kind === "node") {
                const node = coldGraphNodeSchema.parse(value);
                metadata += row.length;
                if (metadata > 32 * 1024 * 1024)
                  throw new Error("冷完整节点/阶段描述超原32MiB预算，未截为完整");
                if (this.#nodes.length >= 100000 || this.#paths.has(node.path))
                  throw new Error("冷graph完整节点重复/超10万预算");
                this.#paths.add(node.path);
                this.#nodes.push(node);
                bytes += node.type === "file" ? node.bytes : 0;
                if (bytes > 2 * 1024 ** 3) throw new Error("冷candidate完整文件超过原2GiB树预算");
              } else if (value.kind === "stage") {
                const stage = stageSchema.parse(value),
                  path = Buffer.from(stage.rawPath, "base64");
                metadata += row.length;
                if (metadata > 32 * 1024 * 1024)
                  throw new Error("冷完整节点/阶段描述超原32MiB预算，未截为完整");
                if (
                  path.toString("base64") !== stage.rawPath ||
                  path.toString("utf8") !== stage.path ||
                  this.#stages.has(stage.path)
                )
                  throw new Error("冷native stage原路径/重复事实不闭合");
                this.#stages.set(stage.path, stage);
              } else if (!["native", "native-stderr"].includes(String(value.kind)))
                throw new Error("冷完整clean candidate不能含未知/冲突图行");
            } else throw new Error("冷graph节点缺真实kind");
          }
        tail = Buffer.from(block.subarray(begin));
        if (tail.length > 65536) throw new Error("冷graph未结束原行超过64KiB");
      },
      2147483648,
    );
    if (
      tail.length !== 0 ||
      records === 0 ||
      this.#nodes[0]?.path !== "." ||
      this.#nodes[0].type !== "directory"
    )
      throw new Error("冷graph缺完整原root/尾行");
    const expected = new Map<string, Set<string>>();
    for (const node of this.#nodes)
      if (node.type === "directory") expected.set(node.path, new Set());
    for (const node of this.#nodes)
      if (node.path !== ".") {
        const parent = dirname(node.path).replaceAll("\\", "/"),
          name = node.path.slice(node.path.lastIndexOf("/") + 1),
          names = expected.get(parent);
        if (names === undefined) throw new Error("冷graph缺完整真实父目录");
        names.add(name);
      }
    const seal = createHash("sha256"),
      entries: HuntColdTreeEntry[] = [];
    for (const node of this.#nodes) {
      this.guard();
      const absolute =
        node.path === "."
          ? this.selection.candidateRoot
          : join(this.selection.candidateRoot, ...node.path.split("/"));
      let names: readonly string[] | null = null,
        link: string | null = null;
      if (node.type === "directory") {
        if (
          node.bytes !== 0 ||
          node.sha256 !== null ||
          node.comparisonSHA256 !== null ||
          node.targetBytes !== null
        )
          throw new Error("冷candidate目录元事实不闭合");
        const actual = await this.reader.directory(absolute),
          declared = expected.get(node.path);
        if (
          declared === undefined ||
          actual.length !== declared.size ||
          actual.some((name) => !declared.has(name))
        )
          throw new Error("冷candidate所有目录names与完整图不一致");
        names = [...actual].sort();
      } else if (node.type === "symlink") {
        const actual = await this.reader.link(absolute),
          raw = node.materializedTargetBytes ?? node.targetBytes;
        if (raw === null || node.targetBytes === null || !actual.equals(Buffer.from(raw, "base64")))
          throw new Error("冷candidate原完整materialized link变化");
        const original = Buffer.from(node.targetBytes, "base64");
        if (
          original.length !== node.bytes ||
          createHash("sha256").update(original).digest("hex") !== node.sha256 ||
          createHash("sha256").update(actual).digest("hex") !== node.comparisonSHA256
        )
          throw new Error("冷candidate链接原字节/比较hash不闭合");
        link = actual.toString("base64");
      } else {
        if (
          node.sha256 === null ||
          node.comparisonSHA256 !== node.sha256 ||
          node.targetBytes !== null
        )
          throw new Error("冷candidate文件原SHA/比较事实不闭合");
        await this.reader.file(absolute, { bytes: node.bytes, sha256: node.sha256 });
      }
      seal.update(
        JSON.stringify({
          path: node.path,
          type: node.type,
          mode: node.mode,
          bytes: node.bytes,
          sha256: node.sha256,
          link,
          names,
          version: this.reader.version(absolute),
        }) + "\n",
      );
      const stage = this.#stages.get(node.path);
      if (
        this.selection.mode === "git" &&
        node.type !== "directory" &&
        node.gitMode === undefined &&
        stage === undefined
      )
        throw new Error("旧candidate缺可恢复native path/mode审计；未猜alias");
      const entry: HuntColdTreeEntry = Object.freeze({
        path: node.path,
        type: node.type,
        mode: node.mode,
        bytes: node.bytes,
        sha256: node.sha256,
        comparisonSHA256: node.comparisonSHA256,
        targetBytes: node.targetBytes,
        comparisonTargetBytes: node.type === "symlink" ? link : null,
        repositoryPath: node.repositoryPath ?? stage?.path ?? node.path,
        gitMode: node.gitMode ?? stage?.mode ?? null,
      });
      entries.push(entry);
      if (entry.type === "file") {
        if (entry.sha256 === null) throw new Error("冷candidate真实file缺SHA");
        this.#payloads.set(entry, { path: absolute, bytes: entry.bytes, sha256: entry.sha256 });
      }
    }
    if (seal.digest("hex") !== this.selection.candidateSHA256)
      throw new Error("冷candidate完整原目录/模式/link/8facts seal SHA变化");
    await this.reader.check();
    this.guard();
    if (this.#graph === undefined) throw new Error("冷graph原FD读取未确认");
    return Object.freeze({
      graph: this.#graph,
      entries: Object.freeze(entries),
      payloads: this.#payloads,
    });
  }
}
