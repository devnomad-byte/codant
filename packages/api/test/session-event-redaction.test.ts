import { expect, it } from "vitest";
import { TurnEmitter } from "@codant/core/ant";
import type { SessionEvent } from "@codant/core/ant";

import type { SessionEventWire } from "../src/protocol.js";
import { previewOf, SessionEventRouter, toolSummary } from "../src/session-events.js";

const secret = "FAKE_CREDENTIAL_ONLY_FOR_THIS_TEST_123456";
const marker = "[REDACTED_SECRET]";

it("Encoded path: displays the decoded path with redaction and safe controls", () => {
  const encode = (path: string) =>
    "codant-path-v1:" +
    Buffer.from(
      JSON.stringify(path).replace(
        /[\u007f-\uffff]/g,
        (unit) => `\\u${unit.charCodeAt(0).toString(16).padStart(4, "0")}`,
      ),
      "ascii",
    ).toString("base64");
  const encoded = encode(`dir/token=${secret}`);
  const summary = toolSummary(
    "read_file",
    JSON.stringify({ path: encoded, path_encoding: "json-base64" }),
  );
  expect(summary).toContain(marker);
  expect(summary).not.toContain(secret);
  expect(summary).not.toContain(encoded);
  expect(previewOf(`candidate: x${encoded}`)).toBe("candidate: x[REDACTED_PATH]");
  expect(previewOf(`candidate: \\u0063${encoded.slice(1)}`)).toBe("candidate: [REDACTED_PATH]");
  const unsafe = toolSummary(
    "edit_file",
    JSON.stringify({ path: encode("dir/a\u202e.txt"), path_encoding: "json-base64" }),
  );
  expect(unsafe).toContain("\\u202e");
  expect(unsafe).not.toContain("\u202e");
  expect(
    toolSummary("read_file", JSON.stringify({ path: "%%%", path_encoding: "json-base64" })),
  ).toBeUndefined();
  expect(toolSummary("read_file", JSON.stringify({ path: "ordinary.txt" }))).toBe("ordinary.txt");
});

it("preserves ordinary Basic and Bearer prose", () => {
  const prose = "Basic usage\nBasic authentication is enabled\nBearer of good news";
  expect(previewOf(prose)).toBe(prose);
});

it.each([
  `Authorization: Bearer ${secret}`,
  `Authorization: Basic ${secret}`,
  `OPENAI_API_KEY=${secret}`,
  `x-api-key: ${secret}`,
  `token='${secret} with spaces'`,
  `"password": "${secret} with spaces"`,
  `--access-token "${secret} with spaces"`,
  `--refresh_token=${secret}`,
  `sk-proj-${secret}`,
  `rk-${secret}`,
])("redacts a declared complete credential shape: %s", (command) => {
  const summary = toolSummary("bash", JSON.stringify({ command }));
  expect(summary).toContain(marker);
  expect(summary).not.toContain(secret);
});

it("parses URL userinfo and credential queries without changing harmless URLs", () => {
  const url = `https://user:${secret}@example.test/path?token=${secret}&q=ordinary&signature=${secret}`;
  const summary = toolSummary("web_fetch", JSON.stringify({ url }));
  expect(summary).not.toContain(secret);
  const parsed = new URL(summary ?? "");
  expect(parsed.username).toBe("");
  expect(parsed.password).toBe("");
  expect(parsed.searchParams.get("token")).toBe(marker);
  expect(parsed.searchParams.get("signature")).toBe(marker);
  expect(parsed.searchParams.get("q")).toBe("ordinary");
  const harmless = "https://example.test/p%20ath?q=a%20b&x=1";
  expect(toolSummary("web_fetch", JSON.stringify({ url: harmless }))).toBe(harmless);
  expect(previewOf(`See ${harmless}\nordinary token budget`)).toBe(
    `See ${harmless}\nordinary token budget`,
  );
});

it("does not echo an unparseable suspected URL", () => {
  expect(previewOf(`https://user:${secret}@[invalid`)).toBe(marker);
});

it.each(["'", '"'])("redacts the whole URL query value containing %s", (quote) => {
  const url = `https://example.test/?password=${secret}${quote}FAKE_REMAINDER`;
  expect(previewOf(url)).not.toContain("FAKE_REMAINDER");
  const userinfo = `https://user:${secret}${quote}FAKE_REMAINDER@example.test/path`;
  expect(previewOf(userinfo)).toBe("https://example.test/path");
  const surrounded = `${quote}https://example.test/?password=${secret}${quote}`;
  expect(previewOf(surrounded)).toBe(`${quote}https://example.test/?password=${marker}${quote}`);
});

it("does not mistake an escaped URL quote for the closing delimiter", () => {
  const command = `curl "https://example.test/?password=${secret}\\"FAKE_REMAINDER"`;
  expect(previewOf(command)).not.toContain("FAKE_REMAINDER");
});

it("redacts each adjacent JSON URL instead of echoing the unprocessed suffix", () => {
  const text = JSON.stringify({
    home: "https://example.test/",
    endpoint: `https://user:${secret}@example.test/`,
  });
  expect(previewOf(text)).toBe(
    '{"home":"https://example.test/","endpoint":"https://example.test/"}',
  );
});

it("redacts before summary and result preview clipping", () => {
  const text = `${"x".repeat(94)} token=${secret}`;
  const summary = toolSummary("bash", JSON.stringify({ command: text }));
  const preview = previewOf(`${text}\nsecond\nthird\nfourth`);
  expect(summary).toContain(marker);
  expect(summary).not.toContain(secret.slice(0, 10));
  expect(preview).toContain(marker);
  expect(preview).not.toContain(secret.slice(0, 10));
  expect(preview).toContain("+1 行");
});

it("projects all display text through the actual emitter and router without changing the source", () => {
  const frames: SessionEventWire[] = [];
  const sources: SessionEvent[] = [];
  const router = new SessionEventRouter();
  router.bind("s", {
    alive: true,
    backlogged: () => false,
    writeNotification: (event) => frames.push(event),
  });
  const sink = router.sinkFor("s");
  const emitter = new TurnEmitter("s", "t", {
    emit: (event) => {
      sources.push(event);
      sink.emit(event);
    },
  });
  const text = `token=${secret}`;
  const plan = [{ step: text, status: "in_progress" as const }];
  emitter.emit("tool/completed", {
    delta: text,
    tool: text,
    args: JSON.stringify({ command: text }),
    result: text,
    reply: text,
    error: text,
    summaryPreview: text,
    planExplanation: text,
    plan,
    query: `${"x".repeat(94)} ${text}`,
    isError: false,
    usage: { inputTokens: 1, outputTokens: 2 },
  });
  const wire = frames[0];
  expect(wire).toMatchObject({
    sessionId: "s",
    turnId: "t",
    seq: 1,
    type: "tool/completed",
    isError: false,
    usage: { inputTokens: 1, outputTokens: 2 },
  });
  for (const field of [
    "delta",
    "tool",
    "summary",
    "preview",
    "reply",
    "error",
    "summaryPreview",
    "planExplanation",
    "query",
  ] as const) {
    expect(wire?.[field]).toContain(marker);
    expect(wire?.[field]).not.toContain(secret.slice(0, 10));
  }
  expect(wire?.plan).toEqual([{ step: `token=${marker}`, status: "in_progress" }]);
  expect(wire).not.toHaveProperty("args");
  expect(wire).not.toHaveProperty("result");
  expect(sources[0]?.reply).toBe(text);
  expect(sources[0]?.result).toBe(text);
  expect(sources[0]?.plan).toBe(plan);
  expect(plan[0]?.step).toBe(text);
  emitter.emit("turn/completed", { reply: "ordinary reply" });
  expect(frames[1]?.reply).toBe("ordinary reply");
});
