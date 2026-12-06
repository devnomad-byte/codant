import { isAbsolute } from "node:path";

import { z } from "zod";

/** Stable IDs are shared with hunt 0.12; project suggestions never grant execution. */
export const huntCheckIdSchema = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/u);
const relativePath = z
  .string()
  .min(1)
  .max(4096)
  .refine(
    (value) =>
      !isAbsolute(value) &&
      !value.includes("\\") &&
      !value.includes("\0") &&
      value.split("/").every((part) => part !== "" && part !== "." && part !== ".."),
    "Check paths must be exact project-relative paths, using /",
  );
const uniquePaths = z
  .array(relativePath)
  .min(1)
  .max(4096)
  .refine((value) => new Set(value).size === value.length, "Check paths must not repeat");
const common = {
  id: huntCheckIdSchema,
  project_roots: z
    .array(
      z
        .string()
        .min(1)
        .max(4096)
        .refine(
          (value) => isAbsolute(value) && !value.includes("\0"),
          "Trusted project roots must be absolute",
        ),
    )
    .min(1)
    .max(32),
  input_paths: uniquePaths,
  timeout_ms: z.number().int().min(1000).max(600000).default(30000),
};
const jsonCondition = z.discriminatedUnion("operator", [
  z.strictObject({ operator: z.literal("equals"), value: z.json() }),
  z.strictObject({
    operator: z.literal("type"),
    value: z.enum(["null", "boolean", "number", "string", "array", "object"]),
  }),
  z.strictObject({ operator: z.literal("contains"), value: z.string().max(1048576) }),
]);
export const huntArtifactConditionSchema = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("exists"),
    path: relativePath,
    type: z.enum(["file", "directory", "symlink"]).optional(),
  }),
  z.strictObject({ kind: z.literal("absent"), path: relativePath }),
  z.strictObject({
    kind: z.literal("bytes"),
    path: relativePath,
    base64: z
      .string()
      .max(44739244)
      .refine(
        (value) => Buffer.from(value, "base64").toString("base64") === value,
        "Exact bytes must use canonical base64",
      ),
  }),
  z.strictObject({ kind: z.literal("utf8"), path: relativePath, text: z.string().max(33554432) }),
  z.strictObject({
    kind: z.literal("json"),
    path: relativePath,
    pointer: z
      .string()
      .max(4096)
      .refine(
        (value) => value === "" || /^\/(?:[^~]|~[01])*$/u.test(value),
        "JSON pointer must use RFC 6901 escapes",
      ),
    condition: jsonCondition,
  }),
]);
export const huntCheckDefinitionSchema = z
  .discriminatedUnion("checker", [
    z.strictObject({
      ...common,
      checker: z.literal("typescript"),
      tsconfigs: z.array(relativePath).min(1).max(64),
    }),
    z.strictObject({
      ...common,
      checker: z.literal("eslint"),
      files: uniquePaths,
      config_file: relativePath.optional(),
      max_warnings: z.number().int().min(0).max(100000).default(0),
    }),
    z.strictObject({
      ...common,
      checker: z.literal("vitest"),
      files: uniquePaths,
      config_file: relativePath.optional(),
      minimum_tests: z.number().int().min(1).max(1000000).default(1),
    }),
    z.strictObject({
      ...common,
      checker: z.literal("artifact"),
      conditions: z.array(huntArtifactConditionSchema).min(1).max(4096),
    }),
    z.strictObject({
      ...common,
      checker: z.literal("command"),
      argv: z
        .array(
          z
            .string()
            .min(1)
            .max(65536)
            .refine((value) => !value.includes("\0")),
        )
        .min(1)
        .max(256)
        .optional(),
      script: z
        .string()
        .regex(/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/u)
        .optional(),
      output_paths: z.array(relativePath).max(4096).default([]),
    }),
  ])
  .superRefine((value, context) => {
    if (value.checker === "command" && (value.argv === undefined) === (value.script === undefined))
      context.addIssue({
        code: "custom",
        message: "Command checks require exactly one argv or project script",
      });
  });
export const huntChecksSchema = z
  .array(huntCheckDefinitionSchema)
  .max(128)
  .refine(
    (value) => new Set(value.map((entry) => entry.id)).size === value.length,
    "Hunt check IDs must be unique",
  );
export type HuntCheckDefinition = z.infer<typeof huntCheckDefinitionSchema>;
export type HuntArtifactCondition = z.infer<typeof huntArtifactConditionSchema>;
