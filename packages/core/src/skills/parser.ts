import { parseDocument } from "yaml";
import { z } from "zod";

/** One bounded document parser serves discovery and body loading, including builtins. */
const MAX_DOCUMENT_BYTES = 256 * 1024;
const MAX_HEADER_BYTES = 16 * 1024;

function pointsAtMost(value: string, limit: number): boolean {
  return Array.from(value).length <= limit;
}

const metadataSchema = z
  .record(
    z
      .string()
      .min(1)
      .refine((value) => pointsAtMost(value, 64)),
    z.string().refine((value) => pointsAtMost(value, 1024)),
  )
  .refine((value) => Object.keys(value).length <= 32);

const fieldsSchema = z.object({
  name: z
    .string()
    .min(1)
    .max(64)
    .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/),
  description: z
    .string()
    .trim()
    .min(1)
    .refine((value) => pointsAtMost(value, 1024)),
  license: z.string().optional(),
  compatibility: z
    .string()
    .refine((value) => pointsAtMost(value, 500))
    .optional(),
  metadata: metadataSchema.optional(),
  "allowed-tools": z.string().optional(),
  policy: z.object({ "allow-implicit-invocation": z.boolean().optional() }).optional(),
});

export interface ParsedFrontmatter {
  readonly name: string;
  readonly description: string;
  readonly shortDescription?: string;
  readonly allowImplicit: boolean;
  readonly license?: string;
  readonly compatibility?: string;
  readonly metadata?: Readonly<Record<string, string>>;
  /** Advisory metadata only; never grants a tool or execution permission. */
  readonly allowedTools?: string;
  /** frontmatter 之后的 Markdown 正文（L2 注入源）。 */
  readonly body: string;
}

export type SkillDocumentResult =
  | { readonly ok: true; readonly value: ParsedFrontmatter }
  | { readonly ok: false; readonly issue: { readonly code: string; readonly message: string } };

function invalid(code: string, message: string): SkillDocumentResult {
  return { ok: false, issue: { code, message } };
}

/** Diagnostics contain categories and field names, never extracts of private asset contents. */
export function parseSkillDocument(content: string): SkillDocumentResult {
  if (Buffer.byteLength(content) > MAX_DOCUMENT_BYTES)
    return invalid("input-limit", "SKILL.md 超过256KiB；请将大段材料移入参考资源。");
  const normalized = content.replace(/^\uFEFF/, "").replace(/\r\n/g, "\n");
  const opening = /^---[ \t]*\n/.exec(normalized);
  if (opening === null) return invalid("missing-header", "SKILL.md 必须以完整的---分隔行开始。");
  const rest = normalized.slice(opening[0].length);
  const closing = /^---[ \t]*(?:\n|$)/m.exec(rest);
  if (closing === null)
    return invalid("unclosed-header", "SKILL.md frontmatter 缺少完整的---闭合行。");
  const header = rest.slice(0, closing.index);
  if (Buffer.byteLength(header) > MAX_HEADER_BYTES)
    return invalid("header-limit", "技能元数据超过16KiB；请精简frontmatter。");
  if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/u.test(header))
    return invalid("yaml", "技能元数据包含YAML不允许的控制字符。");
  let raw: unknown;
  try {
    const document = parseDocument(header, {
      version: "1.2",
      schema: "core",
      strict: true,
      uniqueKeys: true,
      stringKeys: true,
      merge: false,
      resolveKnownTags: false,
      prettyErrors: false,
    });
    // Unknown tags may be warnings in this locked version; neither path is accepted.
    if (document.errors.length > 0 || document.warnings.length > 0)
      return invalid("yaml", "技能元数据YAML无效，或含不支持的标签；请检查键与格式。");
    raw = document.toJS({ maxAliasCount: 0 });
  } catch {
    return invalid("yaml", "技能元数据无法安全解析；别名展开和自定义标签不受支持。");
  }
  const result = fieldsSchema.safeParse(raw);
  if (!result.success) {
    const field = result.error.issues[0]?.path[0];
    return invalid(
      "fields",
      `技能元数据字段无效：${typeof field === "string" ? field : "frontmatter"}。`,
    );
  }
  const fields = result.data;
  const shortRaw = fields.metadata?.["short-description"];
  return {
    ok: true,
    value: {
      name: fields.name,
      description: fields.description,
      ...(typeof shortRaw === "string" && shortRaw.trim().length > 0
        ? { shortDescription: shortRaw.trim() }
        : {}),
      allowImplicit: fields.policy?.["allow-implicit-invocation"] !== false,
      ...(fields.license === undefined ? {} : { license: fields.license }),
      ...(fields.compatibility === undefined ? {} : { compatibility: fields.compatibility }),
      ...(fields.metadata === undefined ? {} : { metadata: fields.metadata }),
      ...(fields["allowed-tools"] === undefined ? {} : { allowedTools: fields["allowed-tools"] }),
      body: rest.slice(closing.index + closing[0].length),
    },
  };
}

/** Preserve the existing best-effort caller contract without a second parsing implementation. */
export function parseSkillMd(content: string): ParsedFrontmatter | undefined {
  const result = parseSkillDocument(content);
  return result.ok ? result.value : undefined;
}
