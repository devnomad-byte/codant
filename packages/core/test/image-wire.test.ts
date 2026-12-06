import { fixtureCapacity } from "./model-capacity-fixture.js";
/** DDD26 A：三 wire 图片序列化+纯字符串零变化回归+护栏+contentText/mime 推断（注入 fetch）。 */
import { describe, expect, it } from "vitest";

import type { BoundModel, ModelRequest, WireType } from "../src/model/types.js";
import { adapterForWire } from "../src/model/client.js";
import {
  contentImages,
  contentText,
  guardImages,
  imageDataUri,
  inferImageMime,
  MAX_IMAGE_BYTES,
  mimeExtension,
} from "../src/model/image.js";
import type { ImagePart } from "../src/model/image.js";

function bound(wire: WireType): BoundModel {
  return {
    alias: "m",
    provider: "mock",
    wire,
    baseUrl: "http://mock",
    model: "mock-model",
    apiKey: "k",
    retry: { maxRetries: 0, initialDelayMs: 1, maxDelayMs: 1 },
    contextWindow: 128_000,
    capabilities: ["vision", "vision_detail", "vision_original"],
  };
}

const IMG: ImagePart = {
  type: "image",
  mime: "image/png",
  dataB64:
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
  detail: "high",
};

async function captureBody(
  adapter: "chat" | "responses" | "anthropic",
  messages: ModelRequest["messages"],
  baseUrl = "http://mock",
): Promise<Record<string, unknown>> {
  const wire: WireType =
    adapter === "chat"
      ? "openai-chat-completions"
      : adapter === "anthropic"
        ? "anthropic-messages"
        : "openai-responses";
  const model = { ...bound(wire), baseUrl };
  const capacity = fixtureCapacity();
  const reference = capacity(model);
  let captured: Record<string, unknown> = {};
  let requests = 0;
  const fetchImpl = (async (input: unknown, init?: RequestInit) => {
    requests += 1;
    expect(String(input)).toBe(
      adapter === "chat"
        ? baseUrl + "/chat/completions"
        : adapter === "anthropic"
          ? baseUrl + "/v1/messages"
          : baseUrl + "/responses",
    );
    expect(init?.method).toBe("POST");
    captured = JSON.parse(String(init?.body)) as Record<string, unknown>;
    const payload =
      adapter === "chat"
        ? {
            choices: [{ message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
            usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
          }
        : adapter === "anthropic"
          ? {
              type: "message",
              role: "assistant",
              content: [{ type: "text", text: "ok" }],
              stop_reason: "end_turn",
              usage: { input_tokens: 1, output_tokens: 1 },
            }
          : {
              status: "completed",
              output: [
                {
                  type: "message",
                  role: "assistant",
                  content: [{ type: "output_text", text: "ok" }],
                },
              ],
              usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
            };
    return new Response(JSON.stringify(payload), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  }) as unknown as typeof fetch;
  const adapterInstance = adapterForWire(wire, fetchImpl, capacity);
  let failure: unknown;
  try {
    const result = await adapterInstance.complete(model, { messages, tools: [] });
    expect(result).toMatchObject({ text: "ok", finishReason: "stop" });
    expect(requests).toBe(1);
    return captured;
  } catch (cause) {
    failure = cause;
    throw cause;
  } finally {
    try {
      reference.owner.close();
      await reference.owner.drain();
      expect(reference.owner.hasActiveWork).toBe(false);
    } catch (close) {
      throw Object.assign(
        new AggregateError(
          failure === undefined ? [close] : [failure, close],
          "Original image wire owner retained",
          { cause: failure ?? close },
        ),
        { capacity: reference },
      );
    }
  }
}

describe("W-I1 三 wire 图片序列化", () => {
  const userContent = [{ type: "text" as const, text: "这是什么" }, IMG];

  it("chat（智谱/Kimi/DS）：image_url data URI", async () => {
    const body = await captureBody("chat", [{ role: "user", content: userContent }]);
    const content = (body.messages as { role: string; content: unknown }[])[0]?.content as Record<
      string,
      unknown
    >[];
    expect(content?.[0]).toEqual({ type: "text", text: "这是什么" });
    expect(content?.[1]).toEqual({
      type: "image_url",
      image_url: { url: "data:image/png;base64," + IMG.dataB64, detail: "high" },
    });
  });

  it.each([
    ["https://api.moonshot.ai/v1", true],
    ["https://api.moonshot.cn/v1", true],
    ["https://api.moonshot.ai.example.net/v1", false],
    ["https://api.moonshot.ai:8443/v1", false],
    ["https://api.moonshot.ai/custom/v1", false],
  ] as const)(
    "chat keeps Moonshot auto detail local only where documented (%s)",
    async (endpoint, omitAuto) => {
      const auto = Object.freeze({ ...IMG, detail: "auto" as const });
      const text = { type: "text" as const, text: "Describe the attached images." };
      const body = await captureBody(
        "chat",
        [
          {
            role: "user",
            content: [auto, text, { ...IMG, detail: "low" }, IMG, { ...IMG, detail: "original" }],
          },
        ],
        endpoint,
      );
      const [{ content }] = body.messages as [{ content: unknown[] }];
      const url = "data:image/png;base64," + IMG.dataB64;
      expect(content).toEqual([
        { type: "image_url", image_url: omitAuto ? { url } : { url, detail: "auto" } },
        text,
        { type: "image_url", image_url: { url, detail: "low" } },
        { type: "image_url", image_url: { url, detail: "high" } },
        { type: "image_url", image_url: { url, detail: "original" } },
      ]);
      expect(auto.detail).toBe("auto");
    },
  );

  it("responses：input_image+detail", async () => {
    const body = await captureBody("responses", [{ role: "user", content: userContent }]);
    const input = body.input as { role: string; content: Record<string, unknown>[] }[];
    const content = input?.[0]?.content;
    expect(content?.[0]).toEqual({ type: "input_text", text: "这是什么" });
    expect(content?.[1]).toEqual({
      type: "input_image",
      image_url: "data:image/png;base64," + IMG.dataB64,
      detail: "high",
    });
  });

  it("anthropic：source base64 块（无 detail）", async () => {
    const body = await captureBody("anthropic", [
      {
        role: "user",
        content: userContent.map((part) =>
          part.type === "image" ? { ...part, detail: "auto" as const } : part,
        ),
      },
    ]);
    const messages = body.messages as { role: string; content: Record<string, unknown>[] }[];
    const content = messages?.[0]?.content;
    expect(content?.[0]).toEqual({ type: "text", text: "这是什么" });
    expect(content?.[1]).toEqual({
      type: "image",
      source: { type: "base64", media_type: "image/png", data: IMG.dataB64 },
    });
  });

  it("纯字符串零变化回归（三 wire）", async () => {
    const plain: ModelRequest["messages"] = [{ role: "user", content: "纯文本" }];
    const chatBody = await captureBody("chat", plain);
    expect((chatBody.messages as { content: string }[])[0]?.content).toBe("纯文本");
    const respBody = await captureBody("responses", plain);
    expect((respBody.input as { content: string }[])[0]?.content).toBe("纯文本");
    const anthBody = await captureBody("anthropic", plain);
    expect((anthBody.messages as { content: string }[])[0]?.content).toBe("纯文本");
  });
});

describe("W-I2 护栏与工具函数", () => {
  it("guardImages：合法4张保留；超4张整组拒绝；decoded超5MiB拒绝", () => {
    expect(MAX_IMAGE_BYTES).toBe(5 * 1024 * 1024);
    const four = Array.from({ length: 4 }, () => IMG);
    expect(guardImages(four)).toEqual({ kept: four, errors: [] });
    const oversized = Buffer.alloc(MAX_IMAGE_BYTES + 1);
    const big: ImagePart = {
      type: "image",
      mime: "image/png",
      dataB64: oversized.toString("base64"),
    };
    expect(Buffer.from(big.dataB64, "base64").byteLength).toBe(MAX_IMAGE_BYTES + 1);
    const many = Array.from({ length: 6 }, () => IMG);
    const guardedMany = guardImages(many);
    expect(guardedMany.kept).toHaveLength(0);
    expect(guardedMany.errors[0]).toContain("整组未发送");
    const guardedBig = guardImages([big]);
    expect(guardedBig.kept).toHaveLength(0);
    expect(guardedBig.errors[0]).toContain("decoded 超过 5MiB");
  });

  it("contentText/contentImages/imageDataUri/mime", () => {
    expect(contentText("str")).toBe("str");
    expect(contentText([{ type: "text", text: "a" }, IMG])).toBe("a\n[图片]");
    expect(contentImages([{ type: "text", text: "a" }])).toHaveLength(0);
    expect(contentImages([IMG])).toHaveLength(1);
    expect(imageDataUri(IMG)).toBe("data:image/png;base64," + IMG.dataB64);
    expect(mimeExtension("image/jpeg")).toBe("jpg");
    expect(inferImageMime(Buffer.from(IMG.dataB64, "base64"), "photo.JPG")).toBe("image/png");
    expect(
      inferImageMime(new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), "x.bin"),
    ).toBeUndefined();
    expect(inferImageMime(new Uint8Array([0]), "photo.JPG")).toBeUndefined();
    expect(inferImageMime(new Uint8Array([0]), "x.txt")).toBeUndefined();
  });
});
