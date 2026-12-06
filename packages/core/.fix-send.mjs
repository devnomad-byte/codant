import { readFileSync, writeFileSync } from "node:fs";

// 1) core session.ts：send 前 autoManage
let p = "src/ant/session.ts";
let s = readFileSync(p, "utf8");
const old =
  "    entry.session.lastActivity = Date.now();\n    const turn = await entry.scout.runMessage({";
const nw =
  "    entry.session.lastActivity = Date.now();\n" +
  "    // DDD13：轮前自动治理（microcompact/compact；note 以 system 消息入史对模型可见）\n" +
  "    const manageNote = await this.autoManageBeforeTurn(\n" +
  "      sessionId,\n" +
  "      entry.session.lastUsage?.contextWindow ?? 128_000,\n" +
  "    ).catch(() => undefined);\n" +
  "    if (manageNote !== undefined && manageNote.length > 0) {\n" +
  '      entry.session.history.push({ role: "system", content: `（${manageNote}）` });\n' +
  "    }\n" +
  "    const turn = await entry.scout.runMessage({";
if (!s.includes(old)) {
  console.log("SEND SITE NOT FOUND");
  process.exit(1);
}
s = s.replace(old, nw);
writeFileSync(p, s);
console.log("send ok");

// 2) api protocol：session/compact
p = "../api/src/protocol.ts";
s = readFileSync(p, "utf8");
s = s.replace(
  "export const sessionListParamsSchema = z.strictObject({});",
  "export const sessionCompactParamsSchema = z.strictObject({\n  sessionId: z.string().min(1),\n  instructions: z.string().optional(),\n});\nexport const sessionCompactResponseSchema = z.strictObject({\n  compacted: z.boolean(),\n  note: z.string(),\n  warning: z.string().optional(),\n});\n\nexport const sessionListParamsSchema = z.strictObject({});",
);
s = s.replace(
  '  "session/list",\n  "session/refresh",',
  '  "session/list",\n  "session/compact",\n  "session/refresh",',
);
s = s.replace(
  "  sessionListParams: sessionListParamsSchema,",
  "  sessionCompactParams: sessionCompactParamsSchema,\n  sessionCompactResponse: sessionCompactResponseSchema,\n  sessionListParams: sessionListParamsSchema,",
);
writeFileSync(p, s);
console.log("protocol ok");

// 3) api connection：session/compact handler（挂在 session/list 前）
p = "../api/src/connection.ts";
s = readFileSync(p, "utf8");
const anchor = '      } else if (method === "session/list") {';
const add =
  '      } else if (method === "session/compact") {\n' +
  "        const parsed = sessionCompactParamsSchema.safeParse(params);\n" +
  '        if (!parsed.success) fail(id, -32602, "Invalid params");\n' +
  "        else {\n" +
  "          void (async () => {\n" +
  "            try {\n" +
  "              if (swarm.scoutRuntime === undefined) {\n" +
  '                fail(id, -32601, "Scout runtime not available");\n' +
  "                return;\n" +
  "              }\n" +
  "              const result = await swarm.scoutRuntime.sessions.compact(\n" +
  "                parsed.data.sessionId,\n" +
  "                parsed.data.instructions,\n" +
  "                { manual: true },\n" +
  "              );\n" +
  "              send({\n" +
  '                jsonrpc: "2.0",\n' +
  "                id,\n" +
  "                result: {\n" +
  "                  compacted: result.compacted,\n" +
  '                  note: result.compacted ? "已压缩上下文" : "未压缩",\n' +
  "                  ...(result.warning !== undefined ? { warning: result.warning } : {}),\n" +
  "                },\n" +
  "              });\n" +
  "            } catch (error) {\n" +
  "              failBus(id, error);\n" +
  "            }\n" +
  "          })();\n" +
  "        }\n" +
  '      } else if (method === "session/list") {';
if (!s.includes(anchor)) {
  console.log("LIST ANCHOR NOT FOUND");
  process.exit(1);
}
s = s.replace(anchor, add);
// import schema
s = s.replace(
  "  sessionResumeParamsSchema,",
  "  sessionCompactParamsSchema,\n  sessionResumeParamsSchema,",
);
// ScoutRuntimeLike 增 compact
s = s.replace(
  "    get?(sessionId: string):",
  "    compact(\n      sessionId: string,\n      instructions?: string,\n      options?: { manual?: boolean },\n    ): Promise<{ compacted: boolean; warning?: string }>;\n    get?(sessionId: string):",
);
writeFileSync(p, s);
console.log("connection ok");
