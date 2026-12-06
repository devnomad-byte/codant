import { sep } from "node:path";

import type {
  CapturedGitMetadata,
  GitMetadataDescriptor,
  GitPrivateView,
  GitRefRoot,
  GitRepositoryContext,
} from "./hunt-git-context.js";
import type { HuntGitContextReader, GitContextReadOutput } from "./hunt-git-context-reader.js";
import type { HuntGitMetadataRoutes } from "./hunt-git-metadata-routes.js";
import type { HuntGit } from "./hunt-git.js";
import type { HuntSnapshot } from "./hunt-snapshot.js";

/** The original backend is captured at each hop before the same native parser can follow it. */
export class HuntGitRefClosure {
  readonly #captured = new Set<CapturedGitMetadata>();
  readonly #stacks = new Map<GitRefRoot, Promise<void>>();
  constructor(
    private readonly refs: {
      git: HuntGit;
      snapshot: HuntSnapshot;
      routes: HuntGitMetadataRoutes;
      view: GitPrivateView;
      reader: HuntGitContextReader;
      guard: () => void;
    },
  ) {}

  assert(): void {
    this.refs.guard();
    this.refs.routes.roots.assert();
    for (const captured of this.#captured) {
      this.refs.guard();
      captured.assert();
    }
    this.refs.view.assert();
  }

  async #capture(descriptor: GitMetadataDescriptor): Promise<CapturedGitMetadata> {
    this.refs.guard();
    const captured = await this.refs.snapshot.captureGitMetadata(this.refs.git, descriptor);
    this.#captured.add(captured);
    if (captured.proof.state === "not-directory") {
      const blocking = captured.proof.ancestors.find((item) => {
        const type = BigInt(item.version.mode) & 0o170000n;
        return (
          type !== 0o040000n &&
          type !== 0o120000n &&
          descriptor.sourcePath.startsWith(item.path + sep)
        );
      });
      if (blocking === undefined) throw new Error("原ENOTDIR缺实际blocking ancestor版本");
      await this.#capture(this.refs.routes.blockingAncestor(descriptor, blocking.path));
    }
    await this.refs.view.map(captured);
    this.refs.guard();
    captured.assert();
    return captured;
  }

  #stack(root: GitRefRoot): Promise<void> {
    this.refs.guard();
    root.assert();
    const cached = this.#stacks.get(root);
    if (cached !== undefined) return cached;
    const original = Promise.resolve().then(async () => {
      const list = await this.#capture(this.refs.routes.tableList(root));
      if (list.proof.state !== "file" && list.proof.state !== "absent")
        throw new Error("原reftable tables.list类型无效");
      if (
        list.bytes.includes(0) ||
        (list.bytes.length > 0 && list.bytes[list.bytes.length - 1] !== 10)
      )
        throw new Error("原tables.list不能作为完整native名称列表");
      let offset = 0,
        tables = 0;
      while (offset < list.bytes.length) {
        this.refs.guard();
        const lf = list.bytes.indexOf(10, offset);
        if (lf < offset || ++tables > 100_000) throw new Error("原table列表边界/10万预算未确认");
        const name = list.bytes.subarray(offset, lf);
        offset = lf + 1;
        if (name.length === 0) continue; // Same native parse_names empty-line rule; order retained.
        const table = await this.#capture(this.refs.routes.table(root, name));
        if (table.proof.state !== "file") throw new Error("原tables.list列出的表缺真实完整文件");
      }
      list.assert();
      root.assert();
    });
    this.#stacks.set(root, original);
    return original;
  }

  #line(output: GitContextReadOutput): Buffer {
    if (
      output.code !== 0 ||
      output.bytes.length === 0 ||
      output.bytes.length > 4097 ||
      output.bytes[output.bytes.length - 1] !== 10 ||
      output.bytes.subarray(0, -1).includes(10) ||
      output.bytes.includes(0)
    )
      throw new Error("私有ref输出并非单完整原字节行");
    return output.bytes.subarray(0, output.bytes[output.bytes.length - 2] === 13 ? -2 : -1);
  }

  async captureHead(): Promise<Pick<GitRepositoryContext, "head" | "branch">> {
    this.refs.guard();
    const { routes, view, reader } = this.refs,
      { format } = routes;
    await this.#capture(routes.setupHead());
    if (format.refStorage === "files") await this.#capture(routes.packed());
    else {
      await this.#stack(routes.roots.common);
      await this.#stack(routes.roots.current);
    }
    const storage = this.#line(await reader.read(view, "storage")).toString("ascii");
    const backend = this.#line(await reader.read(view, "backend")).toString("ascii");
    if (storage !== format.objectFormat || backend !== format.refStorage)
      throw new Error("私有native完整格式与原已验证格式不一致");
    let name = Buffer.from("HEAD"),
      final: string | null = null;
    let terminal: CapturedGitMetadata | undefined,
      complete = false;
    const seen = new Set<string>();
    for (let depth = 0; depth < 5; depth++) {
      this.refs.guard();
      const text = name.toString("utf8");
      if (seen.has(text)) throw new Error("原HEAD symbolic链形成循环");
      seen.add(text);
      const routed = await routes.reference(name);
      if (format.refStorage === "files") terminal = await this.#capture(routed.descriptor);
      else await this.#stack(routed.root);
      const next = await reader.read(view, "symbolic-one", text);
      if (next.code === 1) {
        complete = true;
        break;
      }
      name = Buffer.from(this.#line(next));
      final = name.toString("utf8");
    }
    if (!complete) throw new Error("原HEAD symbolic链超过同Git五节点深度");
    this.assert();
    const symbolic = await reader.read(view, "symbolic-final");
    if (
      final === null
        ? symbolic.code !== 1
        : symbolic.code !== 0 || !this.#line(symbolic).equals(Buffer.from(final))
    )
      throw new Error("原单hop closure与私有recursive HEAD终核不一致");
    const oid = await reader.read(view, "oid");
    let head: GitRepositoryContext["head"];
    if (oid.code === 0) {
      const value = this.#line(oid).toString("ascii"),
        width = format.objectFormat === "sha1" ? 40 : 64;
      if (value.length !== width || !/^[0-9a-f]+$/.test(value) || /^0+$/.test(value))
        throw new Error("原HEAD native OID格式未确认");
      head = Object.freeze({
        kind: "oid",
        oid: value,
        symbolicReference: final,
      });
    } else {
      // Private absence alone is never evidence: files retain the actual negative/directory + packed input;
      // reftable absence is the same native result over complete original immutable list/table stacks.
      if (
        final === null ||
        (format.refStorage === "files" &&
          (terminal === undefined ||
            !["absent", "directory", "not-directory"].includes(terminal.proof.state)))
      )
        throw new Error("原HEAD缺真实unborn backend终点，不把objects缺失当unborn");
      head = Object.freeze({ kind: "unborn", reference: final });
    }
    this.assert();
    return Object.freeze({
      head,
      branch: final?.startsWith("refs/heads/") === true ? final.slice(11) : null,
    });
  }
}
