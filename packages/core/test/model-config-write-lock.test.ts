import {
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";

import { afterEach, expect, it } from "vitest";

import { setDefaultModel } from "../src/model/discover.js";
import { acquireModelConfigWriteLock } from "../src/model/config-write-lock.js";

const roots: string[] = [];
const source =
  '# user note\ndefault_model = "a"\n' +
  '[providers.test]\ntype = "openai-chat-completions"\nbase_url = "http://127.0.0.1:11434/v1"\nauth = "none"\n' +
  '[models.a]\nprovider = "test"\nmodel = "a"\n' +
  '[models.b]\nprovider = "test"\nmodel = "b"\n';

async function fixture(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "codant-write-lock-"));
  const canonical = await realpath(root);
  if (
    canonical !== (await realpath(resolve(root))) ||
    dirname(canonical) !== (await realpath(tmpdir()))
  )
    throw new Error("Unexpected fixture boundary");
  roots.push(canonical);
  return canonical;
}

afterEach(async () => {
  for (const root of roots) {
    const stat = await lstat(root);
    if (
      !stat.isDirectory() ||
      stat.isSymbolicLink() ||
      (await realpath(root)) !== root ||
      dirname(root) !== (await realpath(tmpdir()))
    )
      throw new Error("Fixture identity changed; not cleaning it");
    await rm(root, { recursive: true });
  }
  roots.length = 0;
});

it("recovers an interrupted empty lock directory and retains the original config", async () => {
  const root = await fixture();
  const config = join(root, "config.toml");
  await writeFile(config, source);
  await mkdir(join(root, ".codant-config-lock-v1"));
  await setDefaultModel("b", config);
  const saved = await readFile(config, "utf8");
  expect(saved).toContain('# user note\ndefault_model = "b"');
  expect((await lstat(join(root, ".codant-config-lock-v1", "lock.sqlite"))).size).toBe(0);
});

it("waits for the existing owner, respects cancellation, and permits a later owner", async () => {
  const root = await fixture();
  const config = join(root, "config.toml");
  await writeFile(config, source);
  const first = await acquireModelConfigWriteLock(config);
  const abort = new AbortController();
  let settled = false;
  const outcome = acquireModelConfigWriteLock(config, abort.signal).then(
    (owner) => {
      settled = true;
      return { owner };
    },
    (error: unknown) => {
      settled = true;
      return { error };
    },
  );
  try {
    await new Promise((resolveDelay) => setTimeout(resolveDelay, 150));
    expect(settled).toBe(false);
    abort.abort();
    expect(await outcome).toMatchObject({ error: { name: "AbortError" } });
  } finally {
    abort.abort();
    const result = await outcome;
    if ("owner" in result) result.owner.release();
    first.release();
  }
  const last = await acquireModelConfigWriteLock(config);
  await last.assertCurrent();
  last.release();
});

it("saves through a file link without replacing it", async (context) => {
  const root = await fixture();
  const directory = join(root, "actual");
  const config = join(directory, "config.toml");
  const alias = join(root, "config.toml");
  await mkdir(directory);
  await writeFile(config, source);
  try {
    await symlink(config, alias, "file");
  } catch (error) {
    if (
      error instanceof Error &&
      "code" in error &&
      ["EPERM", "EACCES"].includes(String(error.code))
    ) {
      context.skip();
      return;
    }
    throw error;
  }
  await setDefaultModel("b", alias);
  expect((await lstat(alias)).isSymbolicLink()).toBe(true);
  expect(await readFile(config, "utf8")).toContain('# user note\ndefault_model = "b"');
});
