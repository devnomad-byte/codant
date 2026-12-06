import { createHash } from "node:crypto";

import { projectModelList } from "./model-list-protocol.js";
import type {
  ModelListPageParams,
  ModelListPageResponse,
  ModelListSource,
} from "./model-list-protocol.js";

export class ModelListPageError extends Error {
  constructor(
    readonly code: -32602 | -32000,
    message: string,
  ) {
    super(message);
  }
}

/** Include the actual request identity and framing, not just the result body. */
export function modelListFrameFits(id: string, result: unknown): boolean {
  return Buffer.byteLength(JSON.stringify({ jsonrpc: "2.0", id, result }) + "\n") <= 48 * 1024;
}

/** A cursor binds the current projection; no second model directory is retained. */
export function projectModelListPage(
  models: readonly ModelListSource[],
  params: ModelListPageParams,
  id: string,
): ModelListPageResponse {
  if (models.length > 16_384)
    throw new ModelListPageError(
      -32000,
      "模型列表超过16384条读取预算；请缩小用户配置中的模型目录。",
    );
  const rows = projectModelList(models, true).models.sort((a, b) =>
    a.alias < b.alias ? -1 : a.alias > b.alias ? 1 : 0,
  );
  for (let i = 1; i < rows.length; i++)
    if (rows[i - 1]?.alias === rows[i]?.alias)
      throw new ModelListPageError(-32000, "模型列表包含重复别名，未返回不完整目录。");
  const serialized = JSON.stringify(rows);
  if (Buffer.byteLength(serialized) > 16 * 1024 * 1024)
    throw new ModelListPageError(-32000, "模型列表超过16MiB读取预算；请缩小用户配置中的模型目录。");
  const revision = createHash("sha256").update(serialized).digest("hex");
  const [requestedRevision, offsetText] = params.cursor?.split(":") ?? [];
  const offset = offsetText === undefined ? 0 : Number(offsetText);
  if (
    params.cursor !== undefined &&
    (requestedRevision !== revision || !Number.isSafeInteger(offset) || offset >= rows.length)
  )
    throw new ModelListPageError(-32602, "模型目录已变化或游标无效，请重新读取列表。");
  const result: ModelListPageResponse = {
    models: [],
    revision,
    nextCursor: null,
    total: rows.length,
  };
  const limit = params.limit ?? 64;
  for (let index = offset; index < rows.length && result.models.length < limit; index++) {
    const row = rows[index];
    if (row === undefined) throw new ModelListPageError(-32000, "模型目录读取位置无效。");
    result.models.push(row);
    result.nextCursor = index + 1 < rows.length ? revision + ":" + String(index + 1) : null;
    if (!modelListFrameFits(id, result)) {
      result.models.pop();
      result.nextCursor = revision + ":" + String(index);
      break;
    }
  }
  if ((offset < rows.length && result.models.length === 0) || !modelListFrameFits(id, result))
    throw new ModelListPageError(-32000, "单条模型信息超过响应预算，未截断；请检查用户模型配置。");
  return result;
}
