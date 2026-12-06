import { z } from "zod";

export const projectDocFilenamesSchema = z
  .array(
    z
      .string()
      .refine(
        (name) =>
          name.length > 0 &&
          Buffer.byteLength(name) <= 255 &&
          name !== "." &&
          name !== ".." &&
          !name.includes("/") &&
          !name.includes("\\") &&
          !name.includes(":") &&
          !name.includes("\0"),
        { message: "项目指令配置只接受不超过255字节的简单文件名" },
      ),
  )
  .max(16);

export const projectDocConfigSchema = z.strictObject({
  rootMarkers: projectDocFilenamesSchema.default([".git"]),
  fallbackFilenames: projectDocFilenamesSchema.default([]),
});
