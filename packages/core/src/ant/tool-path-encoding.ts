import { Buffer } from "node:buffer";

const PATH_TOKEN_PREFIX = "codant-path-v1:";

/** Canonical ASCII JSON preserves the original UTF-16 units, including surrogate pairs. */
export function escapedPathJson(path: string): string {
  return JSON.stringify(path).replace(
    /[\u007f-\uffff]/g,
    (unit) => `\\u${unit.charCodeAt(0).toString(16).padStart(4, "0")}`,
  );
}

const unsafePathDisplay =
  /[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}"]|[^\S ]/u;

export function isUnsafeToolPathDisplay(path: string): boolean {
  return unsafePathDisplay.test(path);
}

export function isWellFormedToolPath(path: string): boolean {
  return Buffer.from(path, "utf8").toString("utf8") === path;
}

export function displayToolPath(path: string): string {
  if (!isUnsafeToolPathDisplay(path)) return path;
  return path.length <= 80
    ? `JSON转义：${escapedPathJson(path)}`
    : `JSON转义（已截断，不可用作路径）：${escapedPathJson(path.slice(0, 80))}…`;
}

export function encodeExactToolPath(path: string): string {
  return PATH_TOKEN_PREFIX + Buffer.from(escapedPathJson(path), "ascii").toString("base64");
}

type NormalizedToolPath =
  | { readonly ok: true; readonly args: string }
  | {
      readonly ok: false;
      readonly error: string;
    };

/** Decode only the explicitly requested representation; all normal path gates run afterwards. */
export function normalizeToolPathArguments(name: string, args: string): NormalizedToolPath {
  if (name !== "read_file" && name !== "edit_file" && name !== "list_dir")
    return { ok: true, args };
  let input: unknown;
  try {
    input = JSON.parse(args);
  } catch {
    return { ok: true, args };
  }
  if (input === null || typeof input !== "object" || Array.isArray(input))
    return { ok: true, args };
  const fields = input as Record<string, unknown>;
  if (!Object.hasOwn(fields, "path_encoding")) return { ok: true, args };
  const fail = (): NormalizedToolPath => ({
    ok: false,
    error: "错误：路径编码无效，未读取、列目录或编辑；请复制候选中的完整参数，必要时缩小目录列表。",
  });
  const encoded = fields["path"];
  if (
    fields["path_encoding"] === "json-base64" &&
    typeof encoded === "string" &&
    !encoded.startsWith(PATH_TOKEN_PREFIX)
  ) {
    return {
      ok: false,
      error:
        "错误：路径编码无效，未读取、列目录或编辑。只有确认 path 是普通文件名时才删除 path_encoding 后重试；如需编码路径，请原样复制带 codant-path-v1: 的完整候选参数，不要猜测文件名。",
    };
  }
  if (
    fields["path_encoding"] !== "json-base64" ||
    typeof encoded !== "string" ||
    encoded.length === 0 ||
    encoded.length > 32768 ||
    !encoded.startsWith(PATH_TOKEN_PREFIX)
  )
    return fail();
  const payload = encoded.slice(PATH_TOKEN_PREFIX.length);
  if (!/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/u.test(payload))
    return fail();
  const bytes = Buffer.from(payload, "base64");
  if (bytes.toString("base64") !== payload || bytes.some((byte) => byte > 0x7f)) return fail();
  let path: unknown;
  try {
    path = JSON.parse(bytes.toString("ascii"));
  } catch {
    return fail();
  }
  if (
    typeof path !== "string" ||
    path.length === 0 ||
    path.length > 4096 ||
    path.includes("\0") ||
    !isWellFormedToolPath(path) ||
    encodeExactToolPath(path) !== encoded
  )
    return fail();
  const normalized: Record<string, unknown> = { ...fields, path };
  delete normalized["path_encoding"];
  try {
    return { ok: true, args: JSON.stringify(normalized) };
  } catch {
    return fail();
  }
}
