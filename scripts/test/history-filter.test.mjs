// Pure published tokenizer + actual whitelist filter. No disk mutations or external execution.
import assert from "node:assert/strict";
import test from "node:test";
await import("./fixtures/history-parser-fixture-loader.mjs");
const { HistoryJsonlFilter } = await import("../../packages/core/src/ant/history-jsonl-filter.ts");

function fragments(raw, chunkBytes = 1000) {
  const parser = new HistoryJsonlFilter(42);
  const output = [];
  let chunk = "",
    size = 0;
  for (const character of raw) {
    const bytes = Buffer.byteLength(character);
    if (size + bytes > chunkBytes) {
      output.push(...parser.push(chunk));
      chunk = "";
      size = 0;
    }
    chunk += character;
    size += bytes;
  }
  if (chunk) output.push(...parser.push(chunk));
  output.push(...parser.finish());
  return output;
}
function text(parts, field, toolIndex) {
  const selected = parts.filter(
    (p) => p.kind === "text" && p.field === field && p.toolIndex === toolIndex,
  );
  let offset = 0;
  for (const part of selected) {
    assert.equal(part.lineOffset, 42);
    assert.equal(part.textOffset, offset);
    offset += part.text.length;
  }
  return selected.map((p) => p.text).join("");
}

test("full long content and tool arguments survive bounded published tokenizer chunks", () => {
  const content = "历史🙂".repeat(14000),
    args = "参数中文🙂".repeat(12000);
  const parts = fragments(
    JSON.stringify({
      role: "assistant",
      content,
      toolCalls: [{ callId: "call-1", name: "read_file", arguments: args }],
      searchCalls: [{ encryptedContent: "SECRET_REPLAY" }],
    }),
  );
  assert.equal(text(parts, "content"), content);
  assert.equal(text(parts, "toolCalls.arguments", 0), args);
  assert.equal(text(parts, "toolCalls.callId", 0), "call-1");
  assert.equal(text(parts, "toolCalls.name", 0), "read_file");
  assert.ok(!JSON.stringify(parts).includes("SECRET_REPLAY"));
  assert.equal(parts.at(-1).kind, "record");
  assert.equal(parts.at(-1).valid, true);
});

test("escaped surrogate pairs and late role or compacted metadata remain exact", () => {
  const raw = '{"content":"A\\uD83D\\uDE42B\\ud800C","role":"user","compacted":true}';
  const parts = fragments(raw, 1);
  assert.equal(text(parts, "content"), JSON.parse(raw).content);
  const body = parts.filter((p) => p.kind === "text" && p.field === "content");
  assert.ok(
    body.some((p) => p.text.includes("🙂")),
    "The pair must stay in one published fragment",
  );
  assert.deepEqual(parts.at(-1), {
    kind: "record",
    lineOffset: 42,
    role: "user",
    compacted: true,
    valid: true,
  });
});

test("exact keys and direct tool paths exclude unknown nested and encrypted fields", () => {
  const raw = JSON.stringify({
    role: "assistant",
    content: "公开",
    ["content" + "x".repeat(10000)]: "SECRET_LONG_KEY",
    searchCalls: [{ name: "SECRET_NAME", encryptedContent: "SECRET_CIPHER" }],
    unknown: { content: "SECRET_NESTED" },
    toolCalls: [
      { callId: "id", name: "tool", arguments: "{}", unknown: { arguments: "SECRET_ARGUMENTS" } },
    ],
  });
  const parts = fragments(raw, 97);
  assert.equal(text(parts, "content"), "公开");
  assert.equal(text(parts, "toolCalls.arguments", 0), "{}");
  assert.ok(!JSON.stringify(parts).includes("SECRET"));
  assert.equal(parts.at(-1).valid, true);
});

test("corrupt and excessively nested records finish with visible invalid metadata", () => {
  for (const raw of [
    '{"role":"user","content":"broken',
    '{"role":"user","content":12}',
    '{"role":"unknown","content":"bad"}',
    '{"role":"user","unknown":' + "[".repeat(66) + "0" + "]".repeat(66) + "}",
  ]) {
    const parts = fragments(raw, 13);
    assert.equal(parts.at(-1).kind, "record");
    assert.equal(parts.at(-1).valid, false);
    assert.ok(parts.some((p) => p.kind === "notice"));
  }
  const parser = new HistoryJsonlFilter(11);
  parser.push('{"role":"user","content":"start');
  parser.invalidate("坏UTF8");
  assert.deepEqual(parser.push('ignored"}'), []);
  const last = parser.finish();
  assert.ok(last.some((p) => p.kind === "notice"));
  assert.equal(last.at(-1).valid, false);
});
