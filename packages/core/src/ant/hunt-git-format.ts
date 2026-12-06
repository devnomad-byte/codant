import type { GitConfigRow } from "./hunt-git-inputs.js";
import type { HuntGitVersion } from "./hunt-git-probe-reader.js";

export type GitFormatKey =
  | "core.repositoryformatversion"
  | "extensions.worktreeconfig"
  | "core.bare"
  | "extensions.preciousobjects"
  | "extensions.relativeworktrees"
  | "extensions.submodulepathconfig";
export type GitFormatTypedValues = Readonly<Partial<Record<GitFormatKey, readonly string[]>>>;
export type GitRepositoryFormat = Readonly<{
  repositoryFormatVersion: number;
  objectFormat: "sha1" | "sha256";
  compatObjectFormat: "sha1" | "sha256" | null;
  refStorage: "files" | "reftable";
  refStoragePayload: string | null;
  worktreeConfig: boolean;
  preciousObjects: boolean;
  partialClone: string | null;
  bare: boolean | null;
  worktree: string | null;
  relativeWorktrees: boolean;
  submodulePathConfig: boolean;
}>;

/** Fixed keys depend on the completed actual Git version, never the repository's version marker. */
export function gitFormatTypedKeys(version: HuntGitVersion): readonly GitFormatKey[] {
  if (
    version.major !== 2 ||
    version.minor < 45 ||
    version.minor > 55 ||
    !["upstream", "windows", "apple"].includes(version.vendor)
  )
    throw new Error("原Git完整仓库格式规则缺已核实际版本能力");
  return Object.freeze([
    "core.repositoryformatversion",
    "extensions.worktreeconfig",
    "core.bare",
    "extensions.preciousobjects",
    ...(version.minor >= 48 ? ["extensions.relativeworktrees" as const] : []),
    ...(version.minor >= 54 ? ["extensions.submodulepathconfig" as const] : []),
  ]);
}

/** All original appearances are checked before defaults or private metadata are derived. */
export function validateGitRepositoryFormat(
  rows: readonly GitConfigRow[],
  typed: GitFormatTypedValues,
  version: HuntGitVersion,
  guard: () => void,
): GitRepositoryFormat {
  const keys = gitFormatTypedKeys(version),
    occurrences = new Map<string, number>();
  guard();
  if (rows.length > 100_000) throw new Error("原format记录超过10万预算");
  for (const row of rows) {
    guard();
    occurrences.set(row.key, (occurrences.get(row.key) ?? 0) + 1);
  }
  for (const key of keys) {
    guard();
    const values = typed[key];
    if (values === undefined || values.length !== (occurrences.get(key) ?? 0))
      throw new Error("原format typed值与实际全部出现记录不一致");
    if (key !== "core.repositoryformatversion") {
      for (const value of values) {
        guard();
        if (value !== "true" && value !== "false") throw new Error("原format布尔输出未确认");
      }
    }
  }
  let repositoryFormatVersion = -1;
  for (const value of typed["core.repositoryformatversion"] ?? []) {
    guard();
    if (value.length > 11 || !/^-?(?:0|[1-9][0-9]*)$/.test(value))
      throw new Error("原format整数规范输出未确认");
    const integer = BigInt(value);
    if (integer < -2147483648n || integer > 2147483647n)
      throw new Error("原format整数超Git signed32范围");
    repositoryFormatVersion = Number(integer);
  }
  let objectFormat: "sha1" | "sha256" = "sha1",
    compatObjectFormat: "sha1" | "sha256" | null = null;
  let refStorage: "files" | "reftable" = "files",
    refStoragePayload: string | null = null;
  let partialClone: string | null = null,
    worktree: string | null = null;
  let v1Only = 0,
    unknown = 0,
    compatCount = 0;
  for (const row of rows) {
    guard();
    if (row.key === "core.worktree" || row.key === "extensions.partialclone") {
      if (row.value === null) throw new Error("原format路径或partialClone缺非bool值");
      if (row.key === "core.worktree") worktree = row.value;
      else partialClone = row.value;
      continue;
    }
    if (!row.key.startsWith("extensions.")) continue;
    const extension = row.key.slice(11);
    if (extension === "noop" || extension === "preciousobjects" || extension === "worktreeconfig")
      continue;
    if (extension === "noop-v1") {
      v1Only++;
      continue;
    }
    if (extension === "objectformat" || extension === "compatobjectformat") {
      if (row.value !== "sha1" && row.value !== "sha256")
        throw new Error("原format object算法值未确认");
      if (extension === "objectformat") objectFormat = row.value;
      else {
        if (++compatCount > 1) throw new Error("原format compatObjectFormat重复声明");
        compatObjectFormat = row.value;
      }
      v1Only++;
    } else if (extension === "refstorage") {
      if (row.value === null) throw new Error("原format refStorage缺非bool值");
      const separator = version.minor >= 54 ? row.value.indexOf("://") : -1;
      const backend = separator < 0 ? row.value : row.value.slice(0, separator);
      if (backend !== "files" && backend !== "reftable")
        throw new Error("原format refStorage backend未确认");
      refStorage = backend;
      refStoragePayload = separator < 0 ? null : row.value.slice(separator + 3);
      v1Only++;
    } else if (
      (extension === "relativeworktrees" && version.minor >= 48) ||
      (extension === "submodulepathconfig" && version.minor >= 54)
    )
      v1Only++;
    else unknown++;
  }
  const lastBool = (key: GitFormatKey, absent: boolean | null): boolean | null => {
    const values = typed[key];
    return values === undefined || values.length === 0
      ? absent
      : values[values.length - 1] === "true";
  };
  // Only -1 clears all fields; other negative values retain parsed facts and original apply rules.
  if (repositoryFormatVersion === -1) {
    objectFormat = "sha1";
    compatObjectFormat = null;
    refStorage = "files";
    refStoragePayload = null;
    partialClone = null;
    worktree = null;
  } else {
    if (
      repositoryFormatVersion > 1 ||
      (repositoryFormatVersion >= 1 && unknown > 0) ||
      (repositoryFormatVersion === 0 && v1Only > 0)
    )
      throw new Error("原format版本或全部扩展集合未通过同Git setup规则");
  }
  if (compatObjectFormat === objectFormat)
    throw new Error("原format主算法与compat算法相同，拒绝触发Git内部失败");
  const cleared = repositoryFormatVersion === -1;
  guard();
  return Object.freeze({
    repositoryFormatVersion,
    objectFormat,
    compatObjectFormat,
    refStorage,
    refStoragePayload,
    worktreeConfig: cleared ? false : lastBool("extensions.worktreeconfig", false) === true,
    preciousObjects: cleared ? false : lastBool("extensions.preciousobjects", false) === true,
    partialClone,
    bare: cleared ? null : lastBool("core.bare", null),
    worktree,
    relativeWorktrees: cleared ? false : lastBool("extensions.relativeworktrees", false) === true,
    submodulePathConfig: cleared
      ? false
      : lastBool("extensions.submodulepathconfig", false) === true,
  });
}
