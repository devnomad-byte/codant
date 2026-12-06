import { isAbsolute, parse, resolve } from "node:path";
import { z } from "zod";

import { filesystemPathKey } from "../platform.js";

function fullyQualified(path: string): boolean {
  return isAbsolute(path) && (process.platform !== "win32" || parse(path).root.length > 1);
}

/** Host configuration only: literal files, never globs, directories or model input. */
export const gitMetadataConfigSchema = z.strictObject({
  metadata_read_files: z
    .array(
      z
        .string()
        .refine(
          (path) =>
            fullyQualified(path) &&
            !path.includes("\0") &&
            Buffer.byteLength(path) <= 4096 &&
            Buffer.from(path).toString("utf8") === path &&
            resolve(path) !== parse(path).root,
          "Git元数据授权须为UTF8不超过4096字节的绝对文件路径",
        ),
    )
    .max(128)
    .default([]),
});

/** One daemon owns a frozen user-config policy. Actual source owners still verify file identity. */
export class GitMetadataPolicy {
  readonly #files: ReadonlySet<string>;

  constructor(
    files: readonly string[],
    readonly configSource: string,
    private readonly assertCurrent: () => void,
  ) {
    const config = gitMetadataConfigSchema.parse({ metadata_read_files: files });
    this.#files = new Set(
      config.metadata_read_files.map((file) => filesystemPathKey(resolve(file))),
    );
  }

  allows(path: string): boolean {
    this.assertCurrent();
    return fullyQualified(path) && this.#files.has(filesystemPathKey(resolve(path)));
  }
}

export class GitMetadataReadDenied extends Error {
  constructor(
    path: string,
    readonly purpose: "include" | "excludes",
  ) {
    super(
      `Git外部元数据未获读取授权：${JSON.stringify(path)}。请在用户config.toml的[git].metadata_read_files中明确列出该文件，重启daemon后生效；目录和项目配置不能授权。`,
      { cause: { reason: purpose + "-read-scope-required" } },
    );
  }
}

export function gitMetadataReadDenied(path: string, purpose: "include" | "excludes"): Error {
  return new GitMetadataReadDenied(path, purpose);
}
