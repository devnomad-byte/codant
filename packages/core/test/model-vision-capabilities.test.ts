import { dirname, resolve } from "node:path";

import { parse } from "smol-toml";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { configureModelVision } from "../src/model/discover.js";
import { ConfigError } from "../src/model/types.js";

const ram = vi.hoisted(() => ({
  files: new Map<string, string>(),
  config: "",
  directory: "",
  writes: [] as string[],
  renames: [] as [string, string][],
  onTempWrite: undefined as (() => void) | undefined,
  denied: vi.fn((): never => {
    throw new Error("Only this RAM configuration is available");
  }),
}));
vi.mock("node:fs/promises", () => ({
  readFile: async (file: unknown, encoding: unknown) => {
    if (
      typeof file !== "string" ||
      (encoding !== "utf8" && encoding !== undefined) ||
      !ram.files.has(file)
    )
      return ram.denied();
    const text = ram.files.get(file);
    return encoding === "utf8" || text === undefined ? text : Buffer.from(text);
  },
  mkdir: async (path: unknown) => {
    if (path !== ram.directory) ram.denied();
  },
  writeFile: async (file: unknown, text: unknown) => {
    if (
      typeof file !== "string" ||
      typeof text !== "string" ||
      dirname(file) !== ram.directory ||
      !/\.config\.toml\.[a-f0-9-]+\.tmp$/.test(file)
    )
      return ram.denied();
    ram.writes.push(file);
    ram.files.set(file, text);
    ram.onTempWrite?.();
  },
  rename: async (from: unknown, to: unknown) => {
    if (typeof from !== "string" || to !== ram.config || !ram.files.has(from)) return ram.denied();
    const text = ram.files.get(from);
    if (text === undefined) return ram.denied();
    ram.renames.push([from, to]);
    ram.files.set(to, text);
    ram.files.delete(from);
  },
  open: ram.denied,
  access: ram.denied,
  chmod: ram.denied,
  lstat: ram.denied,
  stat: ram.denied,
  realpath: ram.denied,
  unlink: ram.denied,
  rm: ram.denied,
}));
vi.mock("node:child_process", () => ({
  spawn: ram.denied,
  spawnSync: ram.denied,
  exec: ram.denied,
  execSync: ram.denied,
  execFile: ram.denied,
  execFileSync: ram.denied,
  fork: ram.denied,
}));
vi.mock("../src/native-koffi.js", () => ({ loadKoffi: ram.denied }));
// This fixture checks the RAM configuration writer; native lock tests use a dedicated fixture.
vi.mock("../src/model/config-write-lock.js", () => ({
  acquireModelConfigWriteLock: async (path: string) => ({
    path,
    assertCurrent: async () => undefined,
    release: () => undefined,
  }),
  ModelConfigLockError: class extends Error {},
}));

const config = resolve("D:/fixtures/codant-vision", "RAM-model-vision", "config.toml");
const original = [
  'default_model = "other"',
  "[providers.fixture]",
  'type = "openai-chat-completions"',
  'base_url = "http://127.0.0.1:11434/v1"',
  'auth = "none"',
  "request_max_retries = 2",
  "[models.picture]",
  'provider = "fixture"',
  'model = "original-model-id"',
  'origin = "manual"',
  "context_window = 16384",
  "max_output_tokens = 1024",
  'capabilities = ["streaming", "tool_use", "vision_detail"]',
  "[models.other]",
  'provider = "fixture"',
  'model = "other-id"',
  'capabilities = ["json_output"]',
  "[skills]",
  "enabled = false",
  "[hooks]",
  'turn_end = ["preserved-user-hook"]',
  "",
].join("\n");
const operations = new Set<Promise<unknown>>();

function tracked<T>(operation: Promise<T>): Promise<T> {
  operations.add(operation);
  void operation.then(
    () => operations.delete(operation),
    () => operations.delete(operation),
  );
  return operation;
}

function current() {
  const text = ram.files.get(config);
  if (text === undefined) throw new Error("Original RAM configuration missing");
  return parse(text);
}

beforeEach(() => {
  ram.files.clear();
  ram.files.set(config, original);
  ram.config = config;
  ram.directory = dirname(config);
  ram.writes.length = 0;
  ram.renames.length = 0;
  ram.onTempWrite = undefined;
  ram.denied.mockClear();
  vi.stubGlobal("fetch", ram.denied);
});

afterEach(async () => {
  try {
    await Promise.allSettled([...operations]);
    expect(ram.denied).not.toHaveBeenCalled();
  } finally {
    vi.unstubAllGlobals();
    ram.onTempWrite = undefined;
  }
  // Only settled strings in an in-memory map are released; there are no filesystem handles.
  operations.clear();
  ram.files.clear();
});

describe("explicit model vision configuration", () => {
  it("commits vision and the selected default together while retaining every other field", async () => {
    await tracked(configureModelVision("picture", true, { configFile: config, makeDefault: true }));
    expect(ram.renames).toHaveLength(1);
    expect(current()).toEqual(
      parse(
        original
          .replace('default_model = "other"', 'default_model = "picture"')
          .replace(
            '["streaming", "tool_use", "vision_detail"]',
            '["streaming", "tool_use", "vision_detail", "vision"]',
          ),
      ),
    );
    await tracked(configureModelVision("picture", false, { configFile: config }));
    expect(ram.renames).toHaveLength(2);
    expect(current()).toEqual(
      parse(original.replace('default_model = "other"', 'default_model = "picture"')),
    );
  });

  it("does not write unknown aliases and preserves a concurrent edit on the original CAS failure", async () => {
    for (const alias of ["missing", "toString"]) {
      await expect(
        tracked(configureModelVision(alias, true, { configFile: config, makeDefault: true })),
      ).rejects.toBeInstanceOf(ConfigError);
    }
    expect(ram.writes).toEqual([]);
    expect(ram.renames).toEqual([]);
    expect(ram.files.get(config)).toBe(original);
    const edited = original + "\n# concurrent user edit\n";
    ram.onTempWrite = () => {
      ram.files.set(config, edited);
    };
    await expect(
      tracked(configureModelVision("picture", true, { configFile: config, makeDefault: true })),
    ).rejects.toBeInstanceOf(ConfigError);
    expect(ram.writes).toHaveLength(1);
    expect(ram.renames).toEqual([]);
    expect(ram.files.get(config)).toBe(edited);
    expect(current()).toEqual(parse(original));
  });
});
