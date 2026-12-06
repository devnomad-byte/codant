import { lstat, realpath, stat } from "node:fs/promises";
import { isAbsolute, relative, resolve, sep, win32 } from "node:path";
import { sessionFileReferencesSchema } from "@codant/api/daily-input-protocol";
import type { QueuedInputBody } from "@codant/api/session-queue-protocol";
import { fileMentionTokens, parseFileMentions } from "./file-mention-syntax.js";
import type { QueueDraftSummary } from "./queue-submissions.js";

type OriginalDetails = Pick<
  QueueDraftSummary,
  "mode" | "target" | "workspaceRoot" | "editPermissionCeiling"
> & {
  readonly attemptPermissionCeiling?: NonNullable<QueuedInputBody["permissionCeiling"]>;
  readonly memory?: boolean;
};

export function originalBodyText(
  body: QueuedInputBody,
  details?: Partial<OriginalDetails>,
  ascii = false,
): string {
  const target = details?.target;
  if (ascii) {
    const images = (body.images ?? []).map(
      (image, index) => `${index + 1}: ${image.mime} | Detail ${image.detail ?? "unrecorded"}`,
    );
    return [
      `Original workspace ${details?.workspaceRoot === undefined ? "unrecorded or unconfirmed" : JSON.stringify(details.workspaceRoot)}`,
      `Original send mode ${details?.mode ?? "unrecorded"}`,
      target === undefined
        ? `Original target ${details?.mode === "queue" ? "none (queued input)" : "unrecorded"}`
        : `Original target: Session ${JSON.stringify(target.sessionId)} | Task ${JSON.stringify(target.taskId)} | Agent ${JSON.stringify(target.agentId)} | Generation ${target.generation}`,
      `Original intent ${body.intent ?? "unrecorded"}${body.operation?.kind === "init" ? "/init" : ""}`,
      `Draft permission limit ${body.permissionCeiling ?? "unrecorded"}`,
      ...(details?.editPermissionCeiling === undefined
        ? []
        : [`Original edit permission limit ${details.editPermissionCeiling}`]),
      `Original attempt permission limit ${details?.attemptPermissionCeiling ?? (details?.memory ? "unconfirmed in memory" : "unrecorded")}`,
      "Current session permissions and approvals still apply. Missing information does not prove that the input was never sent.",
      body.text,
      images.length ? `Images: ${images.join(", ")} (format information only)` : "Images: 0",
      `File references ${JSON.stringify(body.files ?? [])}`,
      ...(body.files?.length
        ? [
            "Files may have changed at these paths. File references will be checked again at restore.",
          ]
        : []),
    ].join("\n");
  }
  const targetText =
    target === undefined
      ? details?.mode === "queue"
        ? "无（排队发送）"
        : "未记录"
      : `会话 ${JSON.stringify(target.sessionId)} · 任务 ${JSON.stringify(target.taskId)} · 码蚁 ${JSON.stringify(target.agentId)} · 世代 ${target.generation}`;
  const images =
    (body.images ?? [])
      .map((image, index) => `${index + 1}: ${image.mime} · 细节 ${image.detail ?? "未记录"}`)
      .join("；") || "0";
  return [
    `原工作区 ${details?.workspaceRoot === undefined ? "未记录或未确认" : JSON.stringify(details.workspaceRoot)}`,
    `原发送方式 ${details?.mode ?? "未记录"}`,
    `原目标 ${targetText}`,
    `原意图 ${body.intent ?? "未记录"}${body.operation?.kind === "init" ? "/init" : ""}`,
    `原稿权限上限 ${body.permissionCeiling ?? "未记录"}`,
    ...(details?.editPermissionCeiling === undefined
      ? []
      : [`原编辑项权限上限 ${details.editPermissionCeiling}`]),
    `原发送尝试权限上限 ${details?.attemptPermissionCeiling ?? (details?.memory ? "当前内存视图未确认" : "未记录")}`,
    "实际权限仍受当前会话和授权限制；未记录不代表未发送。",
    body.text,
    `图片 ${images}${images === "0" ? "" : "（仅格式信息，未显示图像）"}`,
    `文件引用 ${JSON.stringify(body.files ?? [])}`,
    ...(body.files?.length ? ["文件引用是路径，文件内容可能变化；恢复时会重新核对。"] : []),
  ].join("\n");
}

export function allReferences(body: QueuedInputBody): readonly { readonly path: string }[] {
  const files = [...(body.files ?? [])];
  for (const reference of parseFileMentions(body.text))
    if (!files.some((file) => file.path === reference.path)) files.push(reference);
  return sessionFileReferencesSchema.parse(files);
}

/** Editing must remain possible even when a saved text contains incomplete @ syntax. */
export function repairReferences(body: QueuedInputBody): {
  readonly references: readonly { readonly path: string }[];
  readonly needsEditing: boolean;
} {
  const references = [...(body.files ?? [])];
  let needsEditing = false;
  for (const mention of fileMentionTokens(body.text)) {
    if (mention.error !== undefined) {
      needsEditing = true;
      continue;
    }
    if (!mention.path) {
      if (mention.quoted) needsEditing = true;
      continue;
    }
    if (references.some((file) => file.path === mention.path)) continue;
    // The original is still preserved; bound filesystem work and disclose omitted preview entries.
    if (references.length >= 16) needsEditing = true;
    else references.push({ path: mention.path });
  }
  if (!sessionFileReferencesSchema.safeParse(references).success) needsEditing = true;
  return { references, needsEditing };
}

function contains(root: string, target: string): boolean {
  const part = relative(root, target);
  return part !== "" && part !== ".." && !part.startsWith(`..${sep}`) && !isAbsolute(part);
}

export interface WorkspaceIdentity {
  readonly dev: bigint;
  readonly ino: bigint;
}

async function workspaceIdentity(root: string): Promise<WorkspaceIdentity> {
  if ((await realpath(root)) !== root) throw new Error("当前工作区路径已变化");
  const value = await stat(root, { bigint: true });
  if (!value.isDirectory() || value.ino <= 0n) throw new Error("工作区身份无法确认");
  return { dev: value.dev, ino: value.ino };
}

export async function assertWorkspaceIdentity(
  root: string,
  expected: WorkspaceIdentity,
): Promise<void> {
  const actual = await workspaceIdentity(root);
  if (actual.dev !== expected.dev || actual.ino !== expected.ino)
    throw new Error("当前工作区身份已变化；原稿保留。");
}

/** A repair preview may show unconfirmed references; it never grants access or reads file contents. */
export async function previewRepairReferences(
  root: string,
  references: readonly { readonly path: string }[],
  allowAbsolute: boolean,
): Promise<{ readonly identity: WorkspaceIdentity; readonly targets: readonly (string | null)[] }> {
  const identity = await workspaceIdentity(root);
  const targets: (string | null)[] = [];
  for (const reference of references) {
    try {
      const [target] = await resolveReferences(root, [reference], allowAbsolute);
      if (target === undefined) throw new Error("文件目标未确认");
      targets.push(target);
    } catch {
      // A failed root check must not be presented as just one unavailable file.
      await assertWorkspaceIdentity(root, identity);
      targets.push(null);
    }
  }
  await assertWorkspaceIdentity(root, identity);
  return { identity, targets };
}

/** Repair drafts can only be submitted after all current references pass the original boundary. */
export async function resolveRestoredReferences(
  root: string,
  references: readonly { readonly path: string }[],
  allowAbsolute: boolean,
  identity: WorkspaceIdentity,
): Promise<string[]> {
  await assertWorkspaceIdentity(root, identity);
  const targets = await resolveReferences(root, references, allowAbsolute);
  await assertWorkspaceIdentity(root, identity);
  return targets;
}

export async function resolveReferences(
  root: string,
  references: readonly { readonly path: string }[],
  allowAbsolute: boolean,
): Promise<string[]> {
  try {
    if ((await realpath(root)) !== root) throw new Error("当前工作区路径已变化");
    const before = await stat(root, { bigint: true });
    if (!before.isDirectory() || before.ino <= 0n) throw new Error("工作区身份无法确认");
    const targets: string[] = [];
    for (const { path } of references) {
      const absolute = isAbsolute(path) || win32.isAbsolute(path);
      if (
        (absolute && (!allowAbsolute || !isAbsolute(path))) ||
        (!absolute && /^[a-zA-Z]:/u.test(path))
      )
        throw new Error(`绝对路径不能重绑：${JSON.stringify(path)}`);
      const logical = resolve(root, path);
      if (!contains(root, logical)) throw new Error(`文件引用越出工作区：${JSON.stringify(path)}`);
      const target = await realpath(logical);
      if (!contains(root, target) || !(await lstat(target)).isFile())
        throw new Error(`文件目标越界或不是普通文件：${JSON.stringify(path)}`);
      targets.push(target);
    }
    const after = await stat(root, { bigint: true });
    if (
      !after.isDirectory() ||
      before.dev !== after.dev ||
      before.ino !== after.ino ||
      (await realpath(root)) !== root
    )
      throw new Error("工作区在确认时发生变化");
    return targets;
  } catch (error) {
    throw new Error(
      `文件引用无法安全确认，请重新选择或编辑原稿：${error instanceof Error ? error.message : "未知错误"}`,
    );
  }
}
