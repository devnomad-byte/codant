import assert from "node:assert/strict";
import test from "node:test";
import { withImageRuntime } from "./fixtures/image-runtime-loader.mjs";
import { modelConfig, sizedPng, tinyImages } from "./fixtures/image-runtime-data.mjs";

const aliases = ["chat", "responses", "anthropic"];
const methods = ["complete", "stream"];
const MiB = 1024 * 1024;

async function bind(f, alias, capabilities) {
  f.ports.setConfig(modelConfig(capabilities));
  const { ModelClient } = await f.load("packages/core/src/model/client.ts");
  const client = new ModelClient({ configFile: f.ports.configPath, fetchImpl: f.ports.fetch });
  const bound = await client.bind(alias);
  return { client, bound, adapter: client.adapterFor(bound) };
}

async function invoke(f, adapter, bound, method, messages) {
  const request = f.clone({ messages, tools: [] }, 64 * MiB);
  if (method === "complete") {
    const result = await adapter.complete(bound, request);
    assert.equal(result.text, "ordinary image reply");
    assert.equal(result.finishReason, "stop");
    assert.equal(result.toolCalls.length, 0);
    return;
  }
  const events = [];
  for await (const event of adapter.stream(bound, request)) {
    assert.ok(events.length < 16);
    events.push(event);
  }
  assert.equal(
    events
      .filter((event) => event.kind === "text-delta")
      .map((event) => event.text)
      .join(""),
    "ordinary image reply",
  );
  assert.equal(events.filter((event) => event.kind === "finish").length, 1);
  assert.equal(events.find((event) => event.kind === "finish").reason, "stop");
}

async function rejected(f, adapter, bound, method, messages, message, reason) {
  const before = f.ports.image.requests.length;
  await assert.rejects(
    invoke(f, adapter, bound, method, messages),
    (error) => {
      if (reason) assert.match(error?.message ?? "", reason);
      return error?.name !== "AssertionError" && error?.code === "INVALID";
    },
    message,
  );
  assert.equal(f.ports.image.requests.length, before, message + ": zero HTTP");
}

test("DDD26 A: actual binding, three wires and complete image budgets before HTTP", async () => {
  await withImageRuntime(async (f) => {
    const image = await f.load("packages/core/src/model/image.ts");
    const validation = await f.load("packages/core/src/model/image-validation.ts");
    assert.equal(image.MAX_IMAGE_BYTES, 5 * MiB);
    assert.equal(image.MAX_IMAGES_BYTES, 20 * MiB);
    assert.equal(image.MAX_IMAGE_B64_CHARS, 6990508);
    for (const part of tinyImages) {
      const bytes = validation.validateImage(f.clone(part));
      assert.equal(Buffer.from(bytes).toString("base64"), part.dataB64);
      assert.equal(validation.detectImageMime(bytes), part.mime);
      assert.equal(image.inferImageMime(bytes, "misleading.txt"), part.mime);
      const truncated = {
        ...part,
        dataB64: Buffer.from(part.dataB64, "base64").subarray(0, -4).toString("base64"),
      };
      assert.throws(() => validation.validateImage(f.clone(truncated)));
    }
    const four = image.guardImages(f.clone(tinyImages));
    assert.equal(four.kept.length, 4);
    assert.equal(four.errors.length, 0);
    const invalid = { ...tinyImages[0], mime: "image/jpeg" };
    const refused = image.guardImages(f.clone([tinyImages[0], invalid]));
    assert.equal(refused.kept.length, 0, "one invalid image refuses the complete group");
    assert.ok(refused.errors.length > 0);
    assert.equal(image.guardImages(f.clone([...tinyImages, tinyImages[0]])).kept.length, 0);
    assert.throws(
      () =>
        validation.validateImage(
          f.clone({ ...tinyImages[0], dataB64: tinyImages[0].dataB64.replace(/I=$/, "J=") }),
        ),
      "noncanonical unused bits",
    );
    assert.throws(() =>
      validation.validateImage(
        f.clone({ ...tinyImages[0], dataB64: tinyImages[0].dataB64 + "\n" }),
      ),
    );
    assert.throws(() => validation.validateImage(f.clone({ ...tinyImages[0], dataB64: "" })));
    assert.throws(() => validation.validateImage(f.clone({ ...tinyImages[0], detail: "guess" })));
    assert.equal(
      image.inferImageMime(Buffer.from([137, 80, 78, 71]), "looks-valid.png"),
      undefined,
      "filename and signature prefix cannot authorize an image",
    );
    const largest = sizedPng(5 * MiB);
    assert.equal(largest.dataB64.length, 6990508);
    assert.equal(validation.validateImage(f.clone(largest)).length, 5 * MiB);
    assert.throws(
      () => validation.validateImage(f.clone(sizedPng(5 * MiB + 1))),
      "decoded limit independently rejects within encoded ceiling",
    );
    assert.throws(
      () => validation.validateImage(f.clone({ ...largest, dataB64: largest.dataB64 + "AAAA" })),
      "encoded ceiling",
    );
    const selected = Array.from({ length: 16 }, () => ({
      role: "user",
      content: Array.from({ length: 4 }, () => tinyImages[0]),
    }));
    assert.equal(
      image.contentImages(f.clone(selected.flatMap((message) => message.content))).length,
      64,
      "contentImages preserves all selected images for the gate",
    );
  });

  await withImageRuntime(async (f) => {
    const { client, bound } = await bind(f, "chat");
    assert.equal(Object.isFrozen(bound), true);
    assert.equal(Object.isFrozen(bound.capabilities), true);
    assert.deepEqual(Array.from(bound.capabilities), [
      "vision",
      "vision_detail",
      "vision_original",
    ]);
    assert.throws(
      () => bound.capabilities.push("guessed"),
      (error) => error?.name === "TypeError",
    );
    const scope = Object.freeze({});
    const scoped = client.scopeBound(bound, scope);
    assert.equal(scoped.capabilities, bound.capabilities);
    assert.equal(scoped.budgetScope, scope);
    assert.equal(Object.isFrozen(scoped), true);
    f.ports.setConfig(modelConfig([]));
    const next = await client.bind("chat");
    assert.equal(next.capabilities.length, 0);
    assert.equal(bound.capabilities.length, 3, "old owned model capability snapshot stays frozen");
    const discovery = await client.list();
    assert.equal(discovery.find((row) => row.alias === "chat").capabilities.length, 0);
  });

  for (const alias of aliases)
    for (const method of methods) {
      await withImageRuntime(async (f) => {
        const { adapter, bound } = await bind(f, alias);
        const details = alias === "anthropic" ? ["auto"] : ["auto", "low", "high", "original"];
        const content = [
          { type: "text", text: "before 中文" },
          ...tinyImages.map((part, index) => ({
            ...part,
            detail: details[index % details.length],
          })),
          { type: "text", text: "after 🐜" },
        ];
        const original = JSON.stringify(content);
        await invoke(f, adapter, bound, method, [{ role: "user", content }]);
        assert.equal(JSON.stringify(content), original);
        const body = f.ports.image.requests[0].body;
        const blocks = alias === "responses" ? body.input[0].content : body.messages[0].content;
        assert.equal(blocks.length, 6);
        assert.equal(blocks[0].text, "before 中文");
        assert.equal(blocks[5].text, "after 🐜");
        for (let index = 0; index < 4; index++) {
          const block = blocks[index + 1],
            expected = content[index + 1];
          if (alias === "chat") {
            assert.equal(block.type, "image_url");
            assert.equal(block.image_url.url, `data:${expected.mime};base64,${expected.dataB64}`);
            assert.equal(block.image_url.detail, expected.detail);
          } else if (alias === "responses") {
            assert.equal(block.type, "input_image");
            assert.equal(block.image_url, `data:${expected.mime};base64,${expected.dataB64}`);
            assert.equal(block.detail, expected.detail);
          } else {
            assert.equal(block.type, "image");
            assert.deepEqual(block.source, {
              type: "base64",
              media_type: expected.mime,
              data: expected.dataB64,
            });
            assert.equal(Object.hasOwn(block, "detail"), false);
          }
        }
        await rejected(
          f,
          adapter,
          bound,
          method,
          [{ role: "user", content: [tinyImages[0], { ...tinyImages[1], mime: "image/png" }] }],
          "invalid group",
        );
        await rejected(
          f,
          adapter,
          bound,
          method,
          [{ role: "user", content: [...tinyImages, tinyImages[0]] }],
          "five image group",
        );
        if (alias === "anthropic")
          for (const detail of ["low", "high", "original"]) {
            await rejected(
              f,
              adapter,
              bound,
              method,
              [{ role: "user", content: [{ ...tinyImages[0], detail }] }],
              "Anthropic explicitly unsupported detail " + detail,
            );
          }
        const plain = "ordinary plain 中文 🐜";
        await invoke(f, adapter, bound, method, [{ role: "user", content: plain }]);
        const plainBody = f.ports.image.requests.at(-1).body;
        assert.equal(
          (alias === "responses" ? plainBody.input : plainBody.messages)[0].content,
          plain,
        );
        const dark = await bind(f, alias, []);
        await rejected(
          f,
          dark.adapter,
          dark.bound,
          method,
          [{ role: "user", content: [tinyImages[0]] }],
          "no trusted vision capability",
        );
        await invoke(f, dark.adapter, dark.bound, method, [
          { role: "user", content: "plain without vision" },
        ]);
        const vision = await bind(f, alias, ["vision"]);
        for (const detail of ["low", "original"]) {
          await rejected(
            f,
            vision.adapter,
            vision.bound,
            method,
            [{ role: "user", content: [{ ...tinyImages[0], detail }] }],
            "missing trusted detail capability " + detail,
          );
        }
        const selected = Array.from({ length: 16 }, () => ({
          role: "user",
          content: Array.from({ length: 4 }, () => tinyImages[0]),
        }));
        await invoke(f, adapter, bound, method, selected);
        const selectedBody = f.ports.image.requests.at(-1).body;
        assert.equal(
          (alias === "responses" ? selectedBody.input : selectedBody.messages).length,
          16,
        );
        await rejected(
          f,
          adapter,
          bound,
          method,
          [...selected, { role: "user", content: [tinyImages[0]] }],
          "selected sixty-five images",
          /64/,
        );
        const largest = sizedPng(5 * MiB);
        await invoke(f, adapter, bound, method, [{ role: "user", content: [largest] }]);
        const largeBody = f.ports.image.requests.at(-1).body;
        const largeBlock = (alias === "responses" ? largeBody.input : largeBody.messages)[0]
          .content[0];
        assert.equal(
          alias === "anthropic"
            ? largeBlock.source.data
            : (alias === "chat" ? largeBlock.image_url.url : largeBlock.image_url).split(",")[1],
          largest.dataB64,
          "full legal five MiB image reaches the real wire",
        );
        await rejected(
          f,
          adapter,
          bound,
          method,
          [
            { role: "user", content: [largest, largest, largest, largest] },
            { role: "user", content: [tinyImages[0]] },
          ],
          "selected decoded total above twenty MiB",
          /20MiB/,
        );
        const escaped = "\n".repeat(16 * MiB + 64);
        assert.ok(
          Buffer.byteLength(JSON.stringify(escaped)) > 32 * MiB,
          "real JSON escaping crosses the serialized budget",
        );
        await rejected(
          f,
          adapter,
          bound,
          method,
          [{ role: "user", content: [{ type: "text", text: escaped }, tinyImages[0]] }],
          "final serialized image body over thirty-two MiB",
          /32MiB/,
        );
        await invoke(f, adapter, bound, method, [{ role: "user", content: escaped }]);
        assert.ok(
          f.ports.image.requests.at(-1).serializedBytes > 32 * MiB,
          "plain text retains the original fast path",
        );
      });
    }
});
