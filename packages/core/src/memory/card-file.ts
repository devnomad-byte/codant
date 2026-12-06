import type { MemoryCard, MemoryType } from "./store.js";
import { createHash, randomUUID } from "node:crypto";
import {
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rename,
  writeFile,
} from "node:fs/promises";
import type { Stats } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

function inside(root: string, path: string): void {
  const part = relative(resolve(root), resolve(path));
  if (part === "" || part === ".." || part.startsWith(`..${sep}`) || isAbsolute(part))
    throw new Error("Memory archive path is outside its scope");
}

export async function archiveMemorySource(
  memoryRoot: string,
  scopeDir: string,
  row: MemoryRow,
  eligible: () => boolean,
): Promise<string | undefined> {
  const topics = join(scopeDir, "topics");
  const source = resolve(row.path);
  inside(memoryRoot, scopeDir);
  if (relative(resolve(topics), dirname(source)) !== "")
    throw new Error("Memory archive source is outside its topics directory");
  const root = await realpath(memoryRoot);
  const actualScope = await realpath(scopeDir);
  if (
    relative(join(root, relative(memoryRoot, scopeDir)), actualScope) !== "" ||
    relative(join(actualScope, "topics"), await realpath(topics)) !== ""
  )
    throw new Error("Memory archive source directory is linked");
  const info = await lstat(source);
  if (!info.isFile() || info.isSymbolicLink())
    throw new Error("Memory archive source must be a regular file");
  const raw = await readFile(source, "utf8");
  const { data } = parseFrontmatter(raw);
  if (data.id !== row.id)
    throw new Error("Memory archive source identity does not match its index");
  if (data.origin === "manual") return undefined;
  const archive = join(scopeDir, "archive");
  await mkdir(archive, { recursive: true });
  if (relative(join(actualScope, "archive"), await realpath(archive)) !== "")
    throw new Error("Memory archive directory is linked");
  const hash = createHash("sha256").update(row.id).digest("hex").slice(0, 8);
  const container = await mkdtemp(join(archive, `card-${hash}-`));
  const destination = join(container, basename(source));
  inside(scopeDir, source);
  inside(scopeDir, destination);
  const latest = await lstat(source);
  if (
    !latest.isFile() ||
    latest.isSymbolicLink() ||
    latest.dev !== info.dev ||
    latest.ino !== info.ino ||
    latest.size !== info.size ||
    latest.mtimeMs !== info.mtimeMs
  )
    throw new Error("Memory archive source changed before moving");
  if (!eligible()) return undefined;
  await rename(source, destination);
  return destination;
}

export interface MemorySource {
  readonly path: string;
  readonly raw: Buffer;
  readonly info: Stats;
}

async function assertDirectories(root: string, scope: string): Promise<void> {
  const actualRoot = await realpath(root).catch((error: unknown) => {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  });
  if (actualRoot === undefined) return;
  for (const dir of [dirname(scope), scope, join(scope, "topics")]) {
    const actual = await realpath(dir).catch((error: unknown) => {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw error;
    });
    if (actual !== undefined && relative(join(actualRoot, relative(root, dir)), actual) !== "")
      throw new Error("记忆目录是链接，未应用自动操作");
  }
}

/** Validate the bucket used for generated metadata as well as card files. */
export async function assertMemoryDirectories(root: string, scope: string): Promise<void> {
  inside(root, scope);
  await assertDirectories(root, scope);
}

export async function assertNewMemoryFile(
  root: string,
  scope: string,
  path: string,
): Promise<void> {
  await assertDirectories(root, scope);
  const info = await lstat(path).catch((error: unknown) => {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  });
  if (info !== undefined) throw new Error(`记忆新增路径已有文件，未覆盖原卡：${path}`);
}

function sameIdentity(a: Stats, b: Stats): boolean {
  return (
    b.isFile() &&
    !b.isSymbolicLink() &&
    a.dev === b.dev &&
    a.ino === b.ino &&
    a.size === b.size &&
    a.mtimeMs === b.mtimeMs
  );
}

export async function readMemorySource(
  root: string,
  scope: string,
  path: string,
): Promise<MemorySource> {
  if (relative(resolve(scope, "topics"), dirname(resolve(path))) !== "")
    throw new Error("记忆源不在当前项目topics内，未应用自动操作");
  await assertDirectories(root, scope);
  const info = await lstat(path);
  if (!info.isFile() || info.isSymbolicLink()) throw new Error("记忆源不是普通文件");
  const raw = await readFile(path);
  if (!sameIdentity(info, await lstat(path))) throw new Error("记忆源在读取期间变化");
  return { path, raw, info };
}

export async function assertMemorySource(
  root: string,
  scope: string,
  source: MemorySource,
): Promise<void> {
  const current = await readMemorySource(root, scope, source.path);
  if (!sameIdentity(source.info, current.info) || !source.raw.equals(current.raw))
    throw new Error("记忆源在模型处理期间变化，保留原卡");
}

export function assertAutomaticRow(
  row: MemoryRow | undefined,
  before: MemoryCard,
): asserts row is MemoryRow {
  if (
    row === undefined ||
    row.scope !== before.scope ||
    row.manual === 1 ||
    before.manual ||
    (row.status !== null && row.status !== "active") ||
    row.modified !== before.modified
  )
    throw new Error("自动记忆目标已变化、非活跃或手编，未应用操作");
}

export async function replaceMemoryCard(
  root: string,
  scope: string,
  source: MemorySource,
  card: MemoryCard,
  guard: () => void,
): Promise<void> {
  guard();
  const temporary = join(dirname(source.path), `.memory-${randomUUID()}.tmp`);
  await writeFile(
    temporary,
    serializeCard(card, parseFrontmatter(source.raw.toString("utf8")).data),
    { encoding: "utf8", flag: "wx" },
  );
  guard();
  await assertMemorySource(root, scope, source);
  guard();
  await rename(temporary, source.path);
}

export interface MemoryRow {
  id: string;
  scope: string;
  topic: string;
  type: string;
  title: string;
  importance: number;
  strength: number;
  created: string;
  modified: string;
  origin_session: string | null;
  manual: number;
  path: string;
  last_used: number;
  status: string | null;
  replaced_by: string | null;
  usage_count: number;
}

export function cardFromFile(
  row: MemoryRow,
  raw: string,
  types: readonly MemoryType[],
): MemoryCard {
  const { data, body } = parseFrontmatter(raw);
  if (data.id !== row.id || !data.title?.trim())
    throw new Error("记忆源身份或标题与索引不一致，请保留原ID");
  const type = data.type ?? row.type;
  const importance = Number(data.importance ?? row.importance);
  const origin = data.origin_session ?? row.origin_session;
  return {
    id: row.id,
    scope: row.scope,
    topic: row.topic,
    type: (types as readonly string[]).includes(type) ? (type as MemoryType) : "reference",
    title: data.title ?? row.title,
    importance: Number.isFinite(importance)
      ? Math.max(1, Math.min(10, importance))
      : row.importance,
    strength: row.strength,
    created: data.created || row.created,
    modified: data.modified || row.modified,
    ...(origin !== null ? { originSession: origin } : {}),
    manual: row.manual === 1 || data.origin === "manual",
    content: body.trim(),
    ...(row.status === "merged" || row.status === "superseded" || row.status === "active"
      ? { status: row.status }
      : {}),
  };
}

/** Read a whole bucket before publishing any derived rows. Markdown stays untouched. */
export async function scanMemoryScope(
  root: string,
  scopeDir: string,
  scope: string,
  rows: readonly MemoryRow[],
  types: readonly MemoryType[],
): Promise<{ card: MemoryCard; path: string; lastUsed: number }[]> {
  inside(root, scopeDir);
  await assertDirectories(root, scopeDir);
  const topics = join(scopeDir, "topics");
  const files = await readdir(topics).catch((error: unknown) => {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [] as string[];
    throw error;
  });
  const byId = new Map(rows.map((row) => [row.id, row]));
  const byPath = new Map(rows.map((row) => [row.path, row]));
  const pending: { card: MemoryCard; path: string; lastUsed: number }[] = [];
  for (const file of files.filter((name) => name.endsWith(".md"))) {
    const path = join(topics, file);
    const source = await readMemorySource(root, scopeDir, path).catch((error: unknown) => {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw error;
    });
    if (source === undefined) continue;
    const raw = source.raw.toString("utf8");
    const { data } = parseFrontmatter(raw);
    const owner = byPath.get(path);
    if (owner !== undefined && (owner.id !== data.id || !data.title?.trim()))
      throw new Error(`记忆源身份或标题已损坏，请保留原ID：${path}`);
    if (!data.id?.trim() || !data.title?.trim()) continue;
    const previous = byId.get(data.id);
    const now = new Date().toISOString();
    const strength = Number(data.strength ?? 3);
    const row: MemoryRow = previous ?? {
      id: data.id,
      scope,
      topic: "",
      type: "reference",
      title: data.title,
      importance: 5,
      strength: Number.isFinite(strength) ? Math.max(1, Math.min(10, strength)) : 3,
      created: now,
      modified: now,
      origin_session: null,
      manual: 0,
      path,
      last_used: Date.parse(data.modified ?? "") || Date.now(),
      status: null,
      replaced_by: null,
      usage_count: 0,
    };
    const card = {
      ...cardFromFile(row, raw, types),
      topic: file.replace(/\.md$/, "").replace(/-(?:[0-9a-f]{32}|[0-9a-f]{8})$/, ""),
    };
    pending.push({ card, path, lastUsed: row.last_used });
  }
  return pending;
}

export function topicSlug(title: string): string {
  const slug = title
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9\u4e00-\u9fff]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40);
  return slug.length > 0 ? slug : "note";
}

export function parseFrontmatter(raw: string): { data: Record<string, string>; body: string } {
  const match = /^---\n([\s\S]*?)\n---\n?([\s\S]*)$/.exec(
    raw.replace(/^\uFEFF/, "").replace(/\r\n/g, "\n"),
  );
  if (match === null) return { data: {}, body: raw };
  const data: Record<string, string> = {};
  for (const line of match[1]?.split("\n") ?? []) {
    // Nested/multiline unknown metadata must not impersonate an owned top-level field.
    if (/^\s/u.test(line)) continue;
    const idx = line.indexOf(":");
    if (idx > 0) data[line.slice(0, idx).trim()] = line.slice(idx + 1).trim();
  }
  return { data, body: match[2] ?? "" };
}

export function serializeCard(card: MemoryCard, previous?: Record<string, string>): string {
  const fm = [
    `id: ${card.id}`,
    `type: ${card.type}`,
    `title: ${card.title}`,
    `importance: ${card.importance}`,
    `created: ${card.created}`,
    `modified: ${card.modified}`,
    ...(card.originSession !== undefined ? [`origin_session: ${card.originSession}`] : []),
    ...(card.manual ? ["origin: manual"] : []),
    `strength: ${card.strength}`,
  ].join("\n");
  const known = parseFrontmatter(`---\n${fm}\n---\n`).data;
  if (previous?.created !== undefined) known.created = previous.created;
  if (previous?.origin_session !== undefined) known.origin_session = previous.origin_session;
  const fields =
    previous === undefined
      ? fm
      : Object.entries({ ...previous, ...known })
          .map(([key, value]) => `${key}: ${value}`)
          .join("\n");
  return `---\n${fields}\n---\n\n${card.content.trim()}\n`;
}
