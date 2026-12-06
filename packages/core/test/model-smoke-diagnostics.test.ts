import { expect, it } from "vitest";

import { runSmoke } from "../src/model/smoke.js";
import type { BoundModel } from "../src/model/types.js";
import { capacityAdapter } from "./model-capacity-fixture.js";

const bound: BoundModel = {
  alias: "fixture",
  provider: "fixture",
  wire: "openai-chat-completions",
  model: "fixture",
  baseUrl: "https://fixture.invalid/v1",
  apiKey: "",
  contextWindow: 8192,
  retry: { maxRetries: 0, initialDelayMs: 1, maxDelayMs: 1 },
};
const secret = "private-upstream-sentinel";
const stream =
  'data: {"choices":[{"delta":{"content":"OK"}}]}\n\n' +
  'data: {"choices":[{"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n';

it("does not expose upstream model labels or invalid model JSON in a normal smoke report", async () => {
  const adapter = capacityAdapter("openai-chat-completions", async (_url, init) => {
    const request = JSON.parse(String(init?.body)) as {
      stream?: boolean;
      response_format?: unknown;
    };
    if (request.stream) return new Response(stream);
    return Response.json({
      model: secret,
      choices: [
        {
          finish_reason: "stop",
          message: { content: request.response_format ? secret : "OK" },
        },
      ],
    });
  });
  const report = await runSmoke(bound, adapter);
  expect(report.checks.find((check) => check.check === "plain")?.status).toBe("pass");
  expect(report.checks.find((check) => check.check === "json_mode")?.status).toBe("fail");
  expect(JSON.stringify(report)).not.toContain(secret);
});

it("does not expose malformed upstream JSON exceptions and keeps fixed AUTH guidance", async () => {
  let complete = 0;
  const adapter = capacityAdapter("openai-chat-completions", async (_url, init) => {
    const request = JSON.parse(String(init?.body)) as { stream?: boolean };
    if (request.stream) return new Response(stream);
    complete++;
    if (complete === 1) return new Response(secret);
    if (complete === 3) return Response.json({ error: { message: secret } }, { status: 401 });
    return Response.json({
      model: "fixture",
      choices: [{ finish_reason: "stop", message: { content: "{}" } }],
    });
  });
  const report = await runSmoke(bound, adapter);
  expect(report.checks.find((check) => check.check === "plain")?.status).toBe("fail");
  expect(report.checks.find((check) => check.check === "json_mode")).toMatchObject({
    status: "fail",
    detail: expect.stringContaining("AUTH"),
  });
  expect(JSON.stringify(report)).not.toContain(secret);
});

it("does not place an unescaped model alias in the vision capability instructions", async () => {
  const alias = "unsafe alias & echo sentinel";
  const adapter = capacityAdapter("openai-chat-completions", async () => {
    throw new Error("The undeclared vision check must not call the endpoint");
  });
  const report = await runSmoke({ ...bound, alias, capabilities: [] }, adapter, {
    check: "vision",
  });
  expect(report.checks[0]).toMatchObject({
    status: "fail",
    detail: expect.stringContaining("model capabilities"),
  });
  expect(JSON.stringify(report)).not.toContain(alias);
});
