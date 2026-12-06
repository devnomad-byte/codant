import { createHash } from "node:crypto";
import { beforeEach, expect, it, vi } from "vitest";
import type { ImageFiles } from "../src/ant/image-files.js";
import type * as ImageSession from "../src/ant/image-session.js";
import type { ImagePart } from "../src/model/image.js";
import { hydrateImageMessages, storeUserImageMessage } from "../src/ant/image-history.js";

const ram = vi.hoisted(() => ({ files: new Map<string, ImagePart>(), next: 0 }));
vi.mock("../src/ant/image-session.js", async (original) => {
  const actual = await original<typeof ImageSession>();
  return {
    ...actual,
    persistImage: async (sessionId: string, image: ImagePart) => {
      const file = `00000000-0000-4000-8000-${String(++ram.next).padStart(12, "0")}.png`;
      const bytes = Buffer.from(image.dataB64, "base64");
      ram.files.set(file, image);
      return {
        version: 1 as const,
        sourceSessionId: sessionId,
        file,
        mime: image.mime,
        sizeBytes: bytes.length,
        sha256: createHash("sha256").update(bytes).digest("hex"),
        ...(image.detail === undefined ? {} : { detail: image.detail }),
      };
    },
    loadImage: async (_sessionId: string, reference: { file: string }) => {
      const image = ram.files.get(reference.file);
      if (image === undefined) throw new Error("missing test image");
      return image;
    },
  };
});

const imageA: ImagePart = {
  type: "image",
  mime: "image/png",
  dataB64:
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
};
const imageB: ImagePart = {
  type: "image",
  mime: "image/png",
  dataB64:
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jZfQAAAAASUVORK5CYII=",
  detail: "low",
};
const owner = { files: {} as ImageFiles, scope: {} };

beforeEach(() => {
  ram.files.clear();
  ram.next = 0;
});

it("renders each stored image once in its original text order and hydrates the same parts", async () => {
  const content = [
    { type: "text" as const, text: "前文 [图片]\n保留" },
    imageA,
    { type: "text" as const, text: "中间\n\n末段" },
    imageB,
    imageA,
  ];
  const stored = await storeUserImageMessage(
    { role: "user", content },
    "session-image",
    undefined,
    owner,
  );
  expect(stored.content).toMatchInlineSnapshot(`
    "前文 [图片]
    保留
    [图片：00000000-0000-4000-8000-000000000001.png（68B）]
    中间

    末段
    [图片：00000000-0000-4000-8000-000000000002.png（68B）]
    [图片：00000000-0000-4000-8000-000000000003.png（68B）]"
  `);
  const refs = stored.contentParts?.flatMap((part) =>
    part.type === "imageRef" ? [part.image] : [],
  );
  expect(refs?.map((ref) => ref.sha256)).toEqual(
    [imageA, imageB, imageA].map((image) =>
      createHash("sha256").update(Buffer.from(image.dataB64, "base64")).digest("hex"),
    ),
  );
  expect(refs?.map((ref) => ref.detail)).toEqual([undefined, "low", undefined]);
  const hydrated = await hydrateImageMessages([stored], "session-image", undefined, owner);
  expect(hydrated[0]).toMatchObject({ role: "user", content });
});

it("keeps prior text and existing image references unchanged", async () => {
  const created = await storeUserImageMessage(
    { role: "user", content: [imageA] },
    "session-image",
    undefined,
    owner,
  );
  const old = { ...created, content: "旧正文 [图片]\n旧摘要保持原样" };
  const result = await storeUserImageMessage(old, "session-image", undefined, owner);
  expect(result.content).toBe(old.content);
  expect(result.contentParts).toEqual(old.contentParts);
  expect(ram.next).toBe(1);
});
