import { join, sep } from "node:path";

import type { HuntGitConfig } from "./hunt-git-config.js";
import type { GitConfigRow } from "./hunt-git-inputs.js";
import type { GitRepositoryContext } from "./hunt-git-context.js";
import { sanitizeGitUrl } from "./git-url.js";

// Only settings consumed by the fixed read commands belong in the temporary file.
// Original credentials, command bodies and unrelated application settings stay in RAM.
const READ_KEYS =
  /^(?:core\.(?:filemode|symlinks|ignorecase|precomposeunicode|autocrlf|eol|safecrlf|checkroundtripencoding|protecthfs|protectntfs|ignorestat|trustctime|checkstat|sparsecheckout|sparsecheckoutcone|abbrev|quotepath|bigfilethreshold|whitespace)|branch\..+\.(?:remote|merge)|remote\..+\.fetch|diff\.(?:context|interhunkcontext|algorithm|indentheuristic|compactionheuristic|renamelimit|renames|mnemonicprefix|noprefix|srcprefix|dstprefix|wordregex|statnamewidth|statgraphwidth|statcount|dirstat|wserrorhighlight|suppressblankempty|relative|merges|outputindicatornew|outputindicatorold|outputindicatorcontext)|diff\..+\.(?:binary|xfuncname|funcname|wordregex|algorithm)|status\.(?:renames|renamelimit)|blame\.(?:showroot|blankboundary|showemail|date|markunblamablelines|markignoredlines))$/u;
const LIMIT = 4 * 1024 * 1024;

function quoted(bytes: Buffer, subsection = false): Buffer {
  if (bytes.length > LIMIT) throw new Error("Git派生配置值超过读取预算");
  const output = Buffer.alloc(bytes.length * 2 + 2);
  let used = 0;
  output[used++] = 34;
  for (const byte of bytes) {
    if (byte === 0 || (subsection && (byte === 10 || byte === 13)))
      throw new Error("Git派生配置含不可表达的键或值");
    if (byte === 92 || byte === 34 || (!subsection && [8, 9, 10].includes(byte))) {
      output[used++] = 92;
      output[used++] = byte === 8 ? 98 : byte === 9 ? 116 : byte === 10 ? 110 : byte;
    } else output[used++] = byte;
  }
  output[used++] = 34;
  return output.subarray(0, used);
}

/** Freeze the effective original graph without reopening includes or persisting authentication. */
export function projectGitReadConfig(
  rows: HuntGitConfig["rows"],
  input: {
    worktree: string;
    commonDir: string;
    refRoot: string;
    context: GitRepositoryContext;
    paths?: ReadonlyMap<GitConfigRow, string>;
    assertCurrent: () => void;
  },
): Buffer {
  if (rows.length > 100_000) throw new Error("Git派生配置记录超过预算");
  const output: Buffer[] = [];
  let bytes = 0;
  const append = (key: Buffer, value: Buffer | null): void => {
    input.assertCurrent();
    const first = key.indexOf(46),
      last = key.lastIndexOf(46);
    const section = key.subarray(0, first),
      variable = key.subarray(last + 1);
    if (
      first < 1 ||
      !/^[a-z][a-z0-9-]*$/iu.test(section.toString("ascii")) ||
      !/^[a-z][a-z0-9-]*$/iu.test(variable.toString("ascii")) ||
      section.some((byte) => byte > 127) ||
      variable.some((byte) => byte > 127)
    )
      throw new Error("Git派生配置键无效");
    const parts = [Buffer.from("["), section];
    if (last !== first) parts.push(Buffer.from(" "), quoted(key.subarray(first + 1, last), true));
    parts.push(Buffer.from("]\n\t"), variable);
    if (value !== null) parts.push(Buffer.from(" = "), quoted(value));
    parts.push(Buffer.from("\n"));
    for (const part of parts) {
      bytes += part.length;
      if (bytes > LIMIT) throw new Error("Git派生配置超过4MiB，未截断");
      output.push(part);
    }
  };
  const set = (key: string, value: string): void => append(Buffer.from(key), Buffer.from(value));
  const rewrites = rows.flatMap((row) => {
    input.assertCurrent();
    if (!/^url\..+\.insteadof$/u.test(row.key) || row.rawValue === null) return [];
    return [{ base: row.rawKey.subarray(4, -10), prefix: row.rawValue }];
  });
  const filters = new Map<string, Buffer>();
  for (const row of rows) {
    input.assertCurrent();
    if (/^filter\..+\.(?:clean|process|required)$/u.test(row.key)) {
      const driver = row.rawKey.subarray(7, row.rawKey.lastIndexOf(46));
      if (driver.length > 256 || (filters.size >= 64 && !filters.has(driver.toString("hex"))))
        throw new Error("Git过滤器覆盖预算超界");
      filters.set(driver.toString("hex"), driver);
    } else if (/^remote\..+\.url$/u.test(row.key)) {
      if (row.rawValue === null) throw new Error("Git远程URL缺实际值");
      let rewritten = row.rawValue,
        match: (typeof rewrites)[number] | undefined;
      for (const rewrite of rewrites) {
        input.assertCurrent();
        if (
          row.rawValue.subarray(0, rewrite.prefix.length).equals(rewrite.prefix) &&
          (match === undefined || rewrite.prefix.length > match.prefix.length)
        )
          match = rewrite;
      }
      if (match !== undefined)
        rewritten = Buffer.concat([match.base, row.rawValue.subarray(match.prefix.length)]);
      append(row.rawKey, Buffer.from(sanitizeGitUrl(rewritten.toString("utf8"))));
    } else if (row.key === "blame.ignorerevsfile" || row.key === "diff.orderfile") {
      if (row.rawValue?.length === 0) append(row.rawKey, row.rawValue);
      else {
        const mapped = input.paths?.get(row);
        if (mapped === undefined) throw new Error("Git路径配置缺本次已授权私有副本：" + row.key);
        append(row.rawKey, Buffer.from(mapped.split(sep).join("/")));
      }
    } else if (READ_KEYS.test(row.key)) append(row.rawKey, row.rawValue);
  }
  for (const driver of filters.values())
    for (const [name, value] of [
      ["clean", ""],
      ["process", ""],
      ["required", "false"],
    ] as const)
      append(
        Buffer.concat([Buffer.from("filter."), driver, Buffer.from("." + name)]),
        Buffer.from(value),
      );
  const format = input.context.format;
  set("core.repositoryformatversion", String(Math.max(0, format.repositoryFormatVersion)));
  set("core.bare", "false");
  set("core.worktree", input.worktree.split(sep).join("/"));
  set(
    "core.excludesfile",
    join(input.commonDir, "codant-excludes", "global-ignore").split(sep).join("/"),
  );
  if (format.objectFormat !== "sha1") set("extensions.objectformat", format.objectFormat);
  if (format.compatObjectFormat !== null)
    set("extensions.compatobjectformat", format.compatObjectFormat);
  if (format.refStorage !== "files" || format.refStoragePayload !== null)
    set(
      "extensions.refstorage",
      format.refStoragePayload === null
        ? format.refStorage
        : format.refStorage + "://" + input.refRoot.split(sep).join("/"),
    );
  if (format.preciousObjects) set("extensions.preciousobjects", "true");
  if (format.relativeWorktrees) set("extensions.relativeworktrees", "true");
  if (format.submodulePathConfig) set("extensions.submodulepathconfig", "true");
  // Per-worktree values are already flattened in their original order.
  set("extensions.worktreeconfig", "false");
  return Buffer.concat(output, bytes);
}
