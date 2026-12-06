import { expect, it } from "vitest";

import { TaskHistoryRecord } from "../src/ant/task-history-record.js";
import type { TaskHistoryText } from "../src/ant/task-history-record.js";
import { encodeExactToolPath } from "../src/ant/tool-path-encoding.js";

/** Exercises public history parsing entirely in memory. */
function publicFields(record: object, chunkSize: number): Map<string, string> {
  const parser = new TaskHistoryRecord(true);
  const input = JSON.stringify(record);
  const fields = new Map<string, string>();
  const finished = new Set<string>();
  const collect = (parts: readonly TaskHistoryText[]): void => {
    for (const part of parts) {
      expect(finished.has(part.field)).toBe(false);
      const previous = fields.get(part.field) ?? "";
      expect(part.textOffset).toBe(previous.length);
      fields.set(part.field, previous + part.text);
      if (part.end) finished.add(part.field);
    }
  };
  for (let offset = 0; offset < input.length; offset += chunkSize)
    collect(parser.push(input.slice(offset, offset + chunkSize)));
  const result = parser.finish();
  expect(result.failure).toBeUndefined();
  collect(result.text);
  return fields;
}

const prefix = "codant-path-v1:";
// The question mark is only in a string: this test creates no files on any platform.
const token = encodeExactToolPath("a?.txt");
const payload = token.slice(prefix.length);
const escapedPrefix = Array.from(
  prefix,
  (character) => `\\u${character.charCodeAt(0).toString(16).padStart(4, "0")}`,
).join("");
const escapedPayload = payload.replaceAll("/", "\\/");

it.each([
  ["normal", `{"path":"${token}","path_encoding":"json-base64"}`],
  ["escaped slash", `{"path":"${prefix}${escapedPayload}","path_encoding":"json-base64"}`],
  [
    "escaped prefix, slash and reversed fields",
    `{"path_encoding":"json-base64","path":"${escapedPrefix}${escapedPayload}"}`,
  ],
])("redacts the entire encoded path in public tool arguments: %s", (_name, args) => {
  expect(payload).toContain("/");
  expect((JSON.parse(args) as { path: string }).path).toBe(token);
  const fields = publicFields(
    {
      role: "assistant",
      toolCalls: [{ callId: "call-1", name: "read_file", arguments: args }],
    },
    1,
  );
  const result = JSON.parse(fields.get("toolCalls.0.arguments") ?? "") as {
    path: string;
    path_encoding: string;
  };
  expect(result).toEqual({ path: "[REDACTED_PATH]", path_encoding: "json-base64" });
});

it("redacts an encoded path in public tool content across input chunks", () => {
  const content = `candidate: {"path_encoding":"json-base64","path":"${escapedPrefix}${escapedPayload}"}`;
  const fields = publicFields({ role: "tool", content }, 3);
  const publicContent = fields.get("content");
  expect(publicContent).toBeDefined();
  expect(publicContent?.startsWith("candidate: ")).toBe(true);
  const result = JSON.parse(publicContent?.slice("candidate: ".length) ?? "") as {
    path: string;
    path_encoding: string;
  };
  expect(result).toEqual({ path: "[REDACTED_PATH]", path_encoding: "json-base64" });
});

it("redacts an escaped prefix in unquoted public text even after an unmatched quote", () => {
  const content = `unmatched " then ${escapedPrefix}${escapedPayload}`;
  const fields = publicFields({ role: "tool", content }, 3);
  expect(fields.get("content")).toBe('unmatched " then [REDACTED_PATH]');
});

it("preserves ordinary non-encoded tool arguments and content", () => {
  const args = JSON.stringify({ path: "folder/readme.md", offset: 2, limit: 5 });
  const content = "Read complete: folder/readme.md";
  const fields = publicFields(
    {
      role: "assistant",
      content,
      toolCalls: [{ callId: "call-2", name: "read_file", arguments: args }],
    },
    7,
  );
  expect(fields.get("toolCalls.0.arguments")).toBe(args);
  expect(fields.get("content")).toBe(content);
});
