import { contentImages, MAX_IMAGES_BYTES, MAX_IMAGES_PER_MESSAGE } from "./image.js";
import { validateImage } from "./image-validation.js";
import { imageWireMessages } from "./image-tool-bridge.js";
import { ModelFailure } from "./types.js";
import type { BoundModel, ModelRequest } from "./types.js";

export const MAX_REQUEST_IMAGES = 64;
export const MAX_IMAGE_REQUEST_BYTES = 32 * 1024 * 1024;

/** Trusted bind snapshot only; provider/model names and discovery never grant image capability. */
export function assertImageRequest(bound: BoundModel, request: ModelRequest): number {
  let count = 0;
  let bytes = 0;
  for (const message of imageWireMessages(request.messages)) {
    if (message.role !== "user") continue;
    const images = contentImages(message.content);
    if (images.length > MAX_IMAGES_PER_MESSAGE)
      throw new ModelFailure("INVALID", "单条用户消息最多4张图片；整组未发送，请减少图片。");
    for (const image of images) {
      if (++count > MAX_REQUEST_IMAGES)
        throw new ModelFailure("INVALID", "选中历史超过64张图片；请减少所选历史，本轮未发送。");
      if (!bound.capabilities?.includes("vision"))
        throw new ModelFailure(
          "INVALID",
          "模型图片能力未确认；请在可信用户配置声明 vision 或选择支持图片的模型。",
        );
      const detail = image.detail ?? "auto";
      if (bound.wire === "anthropic-messages" && detail !== "auto")
        throw new ModelFailure(
          "INVALID",
          "Anthropic原生图片不支持非auto detail；请选择auto，本轮未发送。",
        );
      if ((detail === "low" || detail === "high") && !bound.capabilities.includes("vision_detail"))
        throw new ModelFailure(
          "INVALID",
          "模型未声明 vision_detail；不能发送low/high档位，请检查可信用户配置。",
        );
      if (detail === "original" && !bound.capabilities.includes("vision_original"))
        throw new ModelFailure(
          "INVALID",
          "模型未声明 vision_original；不能发送original档位，请检查可信用户配置。",
        );
      try {
        bytes += validateImage(image).byteLength;
      } catch (error) {
        throw new ModelFailure(
          "INVALID",
          "图片 " +
            count +
            " 校验失败：" +
            (error instanceof Error ? error.message : "无有效图片数据") +
            " 整组未发送。",
        );
      }
      if (bytes > MAX_IMAGES_BYTES)
        throw new ModelFailure(
          "INVALID",
          "选中历史图片 decoded 合计超过20MiB；请减少所选历史，本轮未发送。",
        );
    }
  }
  return count;
}

/** Check the actual final serialized body before HTTP, including tools and JSON escaping. */
export function assertImageRequestBody(request: ModelRequest, body: string): void {
  const hasImages = request.messages.some(
    (message) =>
      (message.role === "user" && contentImages(message.content).length > 0) ||
      (message.role === "tool" && (message.images?.length ?? 0) > 0),
  );
  if (hasImages && Buffer.byteLength(body, "utf8") > MAX_IMAGE_REQUEST_BYTES)
    throw new ModelFailure(
      "INVALID",
      "图片请求实际JSON超过32MiB；请减少正文、所选历史或图片，本轮未发送。",
    );
  if (hasImages) request.onImagesPrepared?.();
}
