import assert from "node:assert/strict";
import { createPatchPorts } from "./patch-runtime-ports.mjs";

// Reuse the proven original-Promise/AssertionError registry; no old test is imported.
export function createImagePorts() {
  const ports = createPatchPorts();
  const { guard, deny, step, ownOwner } = ports;
  const state = {
    requests: [],
    responses: [],
    requestBytes: 0,
    config: "",
    configReads: 0,
    uuid: 0,
  };
  const configPath = "/image-runtime/config.toml";
  const setConfig = guard((text) => {
    ports.bytes(text, 64 * 1024);
    state.config = text;
  });
  const readFile = guard(async (path, encoding) => {
    step("read original finite model configuration");
    assert.equal(path, configPath);
    assert.equal(encoding, "utf8");
    assert.ok(++state.configReads <= 64);
    return state.config;
  });
  const randomUUID = guard(() => {
    assert.ok(++state.uuid <= 128);
    return "00000000-0000-4000-8000-" + state.uuid.toString(16).padStart(12, "0");
  });
  const fetch = guard(async (url, init) => {
    step("finite model fetch");
    assert.equal(typeof url, "string");
    assert.ok(
      /^https:\/\/image\.invalid\/(?:v1\/)?(?:chat\/completions|responses|messages)$/.test(url),
    );
    assert.equal(init?.method, "POST");
    assert.equal(typeof init.body, "string");
    const requestBytes = ports.bytes(init.body, 36 * 1024 * 1024);
    assert.ok((state.requestBytes += requestBytes) <= 64 * 1024 * 1024);
    assert.ok(state.requests.length < 64);
    const body = JSON.parse(init.body);
    state.requests.push({ url, body, serializedBytes: Buffer.byteLength(init.body) });
    const wire = url.endsWith("chat/completions")
      ? "chat"
      : url.endsWith("responses")
        ? "responses"
        : "anthropic";
    const text = "ordinary image reply";
    const payload =
      wire === "chat"
        ? {
            model: "ordinary",
            choices: [{ message: { role: "assistant", content: text }, finish_reason: "stop" }],
          }
        : wire === "responses"
          ? {
              model: "ordinary",
              status: "completed",
              output: [
                { type: "message", role: "assistant", content: [{ type: "output_text", text }] },
              ],
            }
          : {
              type: "message",
              model: "ordinary",
              role: "assistant",
              content: [{ type: "text", text }],
              stop_reason: "end_turn",
            };
    const events =
      wire === "chat"
        ? [
            { choices: [{ delta: { content: text }, finish_reason: null }] },
            { choices: [{ delta: {}, finish_reason: "stop" }] },
            "[DONE]",
          ]
        : wire === "responses"
          ? [
              { type: "response.output_text.delta", delta: text },
              { type: "response.completed", response: payload },
            ]
          : [
              { type: "message_start", message: { usage: { input_tokens: 1, output_tokens: 0 } } },
              { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
              { type: "content_block_delta", index: 0, delta: { type: "text_delta", text } },
              { type: "content_block_stop", index: 0 },
              {
                type: "message_delta",
                delta: { stop_reason: "end_turn" },
                usage: { output_tokens: 1 },
              },
              { type: "message_stop" },
            ];
    const source = events
      .map(
        (event) => "data: " + (typeof event === "string" ? event : JSON.stringify(event)) + "\n\n",
      )
      .join("");
    ports.bytes(source, 16 * 1024);
    const owner = {
      consumed: false,
      reader: undefined,
      readCalls: 0,
      released: false,
      releasedByAdapter: false,
      cancelled: false,
    };
    state.responses.push(owner);
    const stream = new ReadableStream({
      start: guard((controller) => {
        controller.enqueue(new TextEncoder().encode(source));
        controller.close();
      }),
      cancel: guard(() => {
        owner.cancelled = true;
      }),
    });
    const bodyStream = {
      getReader: guard(() => {
        assert.equal(owner.reader, undefined);
        const original = stream.getReader();
        owner.reader = original;
        return {
          read: guard(() => {
            assert.ok(++owner.readCalls <= 16);
            return ports.ownPromise(original.read(), "original finite response reader");
          }),
          cancel: guard((reason) => {
            owner.cancelled = true;
            owner.consumed = true;
            return ports.ownPromise(
              original.cancel(reason),
              "original finite response cancellation",
            );
          }),
          releaseLock: guard(() => {
            original.releaseLock();
            owner.released = true;
            owner.releasedByAdapter = true;
          }),
        };
      }),
      cancel: guard(async (reason) => {
        await stream.cancel(reason);
        owner.consumed = true;
      }),
    };
    return {
      ok: true,
      status: 200,
      headers: new Headers({
        "content-type": body.stream ? "text/event-stream" : "application/json",
      }),
      body: bodyStream,
      json: guard(async () => {
        assert.equal(owner.reader, undefined);
        assert.equal(owner.consumed, false);
        owner.consumed = true;
        await stream.cancel();
        return JSON.parse(JSON.stringify(payload));
      }),
      text: () => deny("unexpected response text"),
    };
  });
  ownOwner(
    state,
    async () => {
      for (const owner of state.responses) {
        if (owner.reader && !owner.released) {
          await owner.reader.cancel();
          owner.reader.releaseLock();
          owner.released = true;
        }
      }
    },
    guard(() => {
      for (const owner of state.responses) {
        assert.equal(owner.consumed, true, "original adapter consumed or cancelled response");
        if (owner.reader) {
          assert.equal(owner.released, true, "same original reader physically released");
          assert.equal(
            owner.releasedByAdapter,
            true,
            "original SseReader released reader before fixture finally",
          );
        }
      }
    }),
    "original finite response owners",
  );
  return { ...ports, image: state, configPath, setConfig, readFile, randomUUID, fetch };
}
