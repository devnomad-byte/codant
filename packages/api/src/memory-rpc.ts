import { memoryUsageParamsSchema, memoryUsageResponseSchema } from "./memory-usage-protocol.js";
import { createHash } from "node:crypto";
import { projectMemoryScopes, rollbackMemory } from "@codant/core/memory";
import type { MemoryStore } from "@codant/core/memory";

import { DAILY_PROTOCOL_VERSION } from "./daily-protocol.js";

import {
  memorySaveParamsSchema,
  memoryListParamsSchema,
  memoryShowParamsSchema,
  memoryRollbackParamsSchema,
  memoryForgetParamsSchema,
  memorySetParamsSchema,
  memoryCatalogParamsSchema,
  memoryCatalogResponseSchema,
  memoryReadParamsSchema,
  memoryReadResponseSchema,
  MEMORY_PROTOCOL_VERSION,
  SCHEDULER_PROTOCOL_VERSION,
  SKILLS_PROTOCOL_VERSION,
  MCP_PROTOCOL_VERSION,
  EXEC_PROTOCOL_VERSION,
  IMAGE_PROTOCOL_VERSION,
  NETWORK_PROTOCOL_VERSION,
  HUNT_PROTOCOL_VERSION,
} from "./protocol.js";

export async function handleMemoryRequest(
  method: string,
  params: unknown,
  memory: MemoryStore | undefined,
  reply: (result: unknown) => void,
  fail: (code: number, message: string, idOverride?: null) => void,
  setEnabled?: (write?: boolean, read?: boolean) => Promise<void>,
  context?: { id: string; protocolVersion: string; memoryUsageEnabled?: boolean },
): Promise<void> {
  function available(valid: boolean): MemoryStore | undefined {
    if (!valid) fail(-32602, "Invalid params");
    else if (memory === undefined) fail(-32601, "Memory not available");
    return valid ? memory : undefined;
  }

  const resultBytes = (value: unknown): number => Buffer.byteLength(JSON.stringify(value));
  const budget = 32 * 1024;
  if (method === "memory/usage") {
    if (context?.memoryUsageEnabled !== true) {
      fail(-32601, "后台记忆用量需要显式能力协商，请升级 daemon/client。");
      return;
    }
    if (resultBytes(context.id) > 1024) {
      fail(-32602, "Memory usage request id exceeds 1KiB", null);
      return;
    }
    const parsed = memoryUsageParamsSchema.safeParse(params);
    const store = available(parsed.success);
    if (!parsed.success || store === undefined) return;
    const result = memoryUsageResponseSchema.parse(store.usage(parsed.data));
    if (resultBytes({ jsonrpc: "2.0", id: context.id, result }) + 1 > 48 * 1024) {
      fail(-32000, "后台记忆用量页超过响应预算，未返回不完整结果。");
      return;
    }
    reply(result);
    return;
  }
  if (method === "memory/catalog" || method === "memory/read") {
    if (context !== undefined && resultBytes(context.id) > 1024) {
      const message = "Memory request id exceeds 1KiB JSON encoding";
      const frame = { jsonrpc: "2.0", id: context.id, error: { code: -32602, message } };
      fail(-32602, message, resultBytes(frame) + 1 <= 64 * 1024 ? undefined : null);
      return;
    }
    if (
      context === undefined ||
      ![
        MEMORY_PROTOCOL_VERSION,
        SCHEDULER_PROTOCOL_VERSION,
        SKILLS_PROTOCOL_VERSION,
        MCP_PROTOCOL_VERSION,
        EXEC_PROTOCOL_VERSION,
        IMAGE_PROTOCOL_VERSION,
        NETWORK_PROTOCOL_VERSION,
        HUNT_PROTOCOL_VERSION,
        DAILY_PROTOCOL_VERSION,
      ].includes(context.protocolVersion)
    ) {
      fail(-32601, "Memory browsing requires protocol 0.5; please upgrade the daemon/client");
      return;
    }
  }

  if (method === "memory/catalog") {
    const parsed = memoryCatalogParamsSchema.safeParse(params);
    const store = available(parsed.success);
    if (!parsed.success || store === undefined) return;
    const { cwd, scope, titleQuery, cursor, limit } = parsed.data;
    if (scope === "project" && cwd === undefined) {
      fail(-32602, "Project memory browsing requires cwd");
      return;
    }
    const [target, exactV2] =
      scope === "project" && cwd !== undefined
        ? projectMemoryScopes(cwd)
        : [scope === "user" ? "user" : undefined];
    const cursorScope =
      exactV2 === undefined ? (target ?? null) : JSON.stringify([target, exactV2]);
    let after = "";
    if (cursor !== undefined) {
      try {
        const token: unknown = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8"));
        if (
          !Array.isArray(token) ||
          token.length !== 4 ||
          token[0] !== 1 ||
          token[1] !== cursorScope ||
          token[2] !== (titleQuery ?? null) ||
          typeof token[3] !== "string"
        )
          throw new Error("Invalid cursor");
        after = token[3];
      } catch {
        fail(-32602, "Memory cursor does not match this scope/filter; reopen the list");
        return;
      }
    }
    const rows = await store.catalog(target, after, limit + 1, titleQuery, exactV2);
    let count = Math.min(limit, rows.length);
    for (;;) {
      const last = rows[count - 1];
      const result = {
        data: rows.slice(0, count),
        currentScope: target ?? "all",
        ...(last !== undefined && count < rows.length
          ? {
              nextCursor: Buffer.from(
                JSON.stringify([1, cursorScope, titleQuery ?? null, last.id]),
              ).toString("base64url"),
            }
          : {}),
      };
      if (resultBytes(result) <= budget) {
        reply(memoryCatalogResponseSchema.parse(result));
        return;
      }
      if (count <= 1)
        throw new Error("单条记忆元数据超过浏览预算，请在原Markdown文件中核对；未跳过记录");
      count--;
    }
  } else if (method === "memory/read") {
    const parsed = memoryReadParamsSchema.safeParse(params);
    const store = available(parsed.success);
    if (!parsed.success || store === undefined) return;
    const { id, cursor, version } = parsed.data;
    if (cursor > 0 && version === undefined) {
      fail(-32602, "Memory continuation requires a version");
      return;
    }
    const card = await store.show(id);
    if (card === undefined) {
      reply(null);
      return;
    }
    const { content, ...metadata } = card;
    const actualVersion = createHash("sha256").update(content).digest("hex");
    if (version !== undefined && version !== actualVersion)
      throw new Error("记忆正文已变更，请重新打开后读取");
    const splitsPair = (offset: number): boolean =>
      /[\uD800-\uDBFF]/.test(content.charAt(offset - 1)) &&
      /[\uDC00-\uDFFF]/.test(content.charAt(offset));
    if (cursor > content.length || splitsPair(cursor)) {
      fail(-32602, "Invalid memory character cursor; reopen the card");
      return;
    }
    let end = Math.min(content.length, cursor + 4096);
    if (splitsPair(end)) end--;
    const minimum = cursor + (splitsPair(cursor + 1) ? 2 : 1);
    for (;;) {
      const result = {
        id,
        cursor,
        content: content.slice(cursor, end),
        version: actualVersion,
        totalCharacters: content.length,
        ...(cursor === 0 ? { metadata } : {}),
        ...(end < content.length ? { nextCursor: end } : {}),
      };
      if (resultBytes(result) <= budget) {
        reply(memoryReadResponseSchema.parse(result));
        return;
      }
      if (end <= minimum) throw new Error("记忆元数据或标识超过浏览预算，请在原Markdown文件中核对");
      end = Math.max(minimum, cursor + Math.floor((end - cursor) / 2));
      if (splitsPair(end)) end--;
    }
  } else if (method === "memory/save") {
    const parsed = memorySaveParamsSchema.safeParse(params);
    const store = available(parsed.success);
    if (!parsed.success || store === undefined) return;
    const scope = parsed.data.cwd === undefined ? "user" : projectMemoryScopes(parsed.data.cwd)[0];
    const firstLine = parsed.data.text.split("\n")[0] ?? "";
    const title = parsed.data.title ?? (firstLine.slice(0, 40) || "note");
    const card = await store.save({
      scope,
      type: parsed.data.type ?? "feedback",
      title,
      content: parsed.data.text,
      importance: 8,
      manual: true,
    });
    reply({ id: card.id, title: card.title });
  } else if (method === "memory/list") {
    const parsed = memoryListParamsSchema.safeParse(params);
    const store = available(parsed.success);
    if (!parsed.success || store === undefined) return;
    const [scope, exactV2] =
      parsed.data.cwd !== undefined ? projectMemoryScopes(parsed.data.cwd) : [undefined];
    const cards = await store.list(scope, exactV2);
    reply({ cards, currentScope: scope ?? "user" });
  } else if (method === "memory/show") {
    const parsed = memoryShowParamsSchema.safeParse(params);
    const store = available(parsed.success);
    if (!parsed.success || store === undefined) return;
    reply((await store.show(parsed.data.id)) ?? null);
  } else if (method === "memory/rollback") {
    const parsed = memoryRollbackParamsSchema.safeParse(params);
    const store = available(parsed.success);
    if (!parsed.success || store === undefined) return;
    // DDD19 E2: log-driven recovery; manual cards remain protected.
    reply(await rollbackMemory(store.root, store, parsed.data.cardId));
  } else if (method === "memory/forget") {
    const parsed = memoryForgetParamsSchema.safeParse(params);
    const store = available(parsed.success);
    if (!parsed.success || store === undefined) return;
    reply({ ok: await store.forget(parsed.data.id) });
  } else if (method === "memory/set") {
    const parsed = memorySetParamsSchema.safeParse(params);
    const store = available(parsed.success);
    if (!parsed.success || store === undefined) return;
    await (setEnabled ?? store.setEnabled.bind(store))(parsed.data.write, parsed.data.read);
    reply({ write: store.writeEnabled, read: store.readEnabled });
  } else fail(-32601, "Method not found");
}
