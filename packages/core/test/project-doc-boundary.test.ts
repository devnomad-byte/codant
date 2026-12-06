import * as fs from "node:fs/promises";
import type { FileHandle } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { discoverProjectDoc, findProjectRoot } from "../src/ant/context.js";
import { AntRegistry } from "../src/ant/registry.js";
import { SessionManager } from "../src/ant/session.js";
import { PheromoneBus } from "../src/bus/bus.js";
import { FakeClock } from "../src/bus/clock.js";
import { HookEngine } from "../src/hooks.js";
import { ModelClient } from "../src/model/client.js";
import type { NeutralMessage } from "../src/model/types.js";

const handles = vi.hoisted(() => [] as FileHandle[]);

// All filesystem operations remain real; spies only measure reads and ownership.
vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof fs>();
  return {
    ...actual,
    lstat: vi.fn(actual.lstat),
    realpath: vi.fn(actual.realpath),
    readFile: vi.fn(actual.readFile),
    open: vi.fn(async (...args: Parameters<typeof actual.open>) => {
      const handle = await actual.open(...args);
      vi.spyOn(handle, "read");
      vi.spyOn(handle, "close");
      handles.push(handle);
      return handle;
    }),
  };
});
vi.mock("../src/ant/git-info.js", () => ({
  collectGitInfo: async () => undefined,
  gitContextLine: () => undefined,
}));

const managers: SessionManager[] = [];
beforeEach(() => {
  handles.length = 0;
  vi.clearAllMocks();
});
afterEach(async () => {
  for (const manager of managers.splice(0)) await manager.drain();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

async function fixture() {
  const root = await fs.mkdtemp(join(tmpdir(), "codant-project-doc-"));
  const workspace = join(root, "workspace");
  const outside = join(root, "outside");
  await fs.mkdir(join(workspace, ".git"), { recursive: true });
  await fs.mkdir(outside);
  return { root, workspace, outside };
}

async function bytesRead(): Promise<number> {
  let total = 0;
  for (const handle of handles) {
    for (const call of vi.mocked(handle.read).mock.results) {
      if (call.type === "return") total += (await call.value).bytesRead;
    }
    expect(handle.close).toHaveBeenCalledOnce();
  }
  return total;
}

describe("automatic project instructions: canonical boundary and bounded reads", () => {
  it("rejects an external descendant junction before opening instructions", async () => {
    const f = await fixture();
    await fs.writeFile(join(f.outside, "AGENTS.md"), "FAKE_OUTSIDE_CONTENT");
    const alias = join(f.workspace, "alias");
    await fs.symlink(f.outside, alias, "junction");
    await expect(discoverProjectDoc(alias)).rejects.toThrow();
    expect(fs.open).not.toHaveBeenCalled();
    expect(fs.readFile).not.toHaveBeenCalled();
  });

  it("preserves ancestor order, override priority, and internal junctions", async () => {
    const f = await fixture();
    const child = join(f.workspace, "child");
    const alias = join(f.workspace, "alias");
    await fs.mkdir(child);
    await fs.writeFile(join(f.workspace, "AGENTS.md"), "ROOT_RULE");
    await fs.writeFile(join(child, "AGENTS.override.md"), "CHILD_OVERRIDE");
    await fs.writeFile(join(child, "AGENTS.md"), "IGNORED_FALLBACK");
    await fs.symlink(child, alias, "junction");
    const doc = await discoverProjectDoc(alias);
    expect(doc.content).toContain("ROOT_RULE\n\n--- project-doc ---\n\nCHILD_OVERRIDE");
    expect(doc.content).not.toContain("IGNORED_FALLBACK");
    expect(doc.files).toEqual([join(f.workspace, "AGENTS.md"), join(alias, "AGENTS.override.md")]);
    expect(doc.truncated).toBe(false);
    expect(fs.open).toHaveBeenCalledWith(await fs.realpath(join(child, "AGENTS.override.md")), "r");
  });

  it("permits a root alias but opens the fixed canonical target", async () => {
    const f = await fixture();
    const alias = join(f.root, "root-alias");
    await fs.writeFile(join(f.workspace, "AGENTS.md"), "ROOT_ALIAS_RULE");
    await fs.symlink(f.workspace, alias, "junction");
    const doc = await discoverProjectDoc(alias);
    expect(doc.content).toBe("ROOT_ALIAS_RULE");
    expect(doc.files).toEqual([join(alias, "AGENTS.md")]);
    expect(fs.open).toHaveBeenCalledWith(await fs.realpath(join(f.workspace, "AGENTS.md")), "r");
  });

  it.each(["directory", "broken"])("does not downgrade a %s override", async (kind) => {
    const f = await fixture();
    const override = join(f.workspace, "AGENTS.override.md");
    if (kind === "directory") await fs.mkdir(override);
    else await fs.symlink(join(f.root, "missing-target"), override, "junction");
    await fs.writeFile(join(f.workspace, "AGENTS.md"), "IGNORED_FALLBACK");
    await expect(discoverProjectDoc(f.workspace)).rejects.toThrow();
    expect(fs.open).not.toHaveBeenCalled();
    expect(fs.readFile).not.toHaveBeenCalled();
  });

  it.each(["", ".", "..", "../escape", "dir\\file", "C:escape", "nul\0name"])(
    "rejects invalid configured name %j before filesystem probes",
    async (name) => {
      const f = await fixture();
      await expect(
        discoverProjectDoc(f.workspace, { rootMarkers: [".git"], fallbackFilenames: [name] }),
      ).rejects.toThrow();
      expect(fs.lstat).not.toHaveBeenCalled();
      expect(fs.realpath).not.toHaveBeenCalled();
      expect(fs.open).not.toHaveBeenCalled();
    },
  );

  it("bounds configured counts and UTF-8 filename sizes, but allows ..cache", async () => {
    const f = await fixture();
    await expect(
      findProjectRoot(
        f.workspace,
        Array.from({ length: 17 }, () => ".git"),
      ),
    ).rejects.toThrow();
    await expect(
      discoverProjectDoc(f.workspace, {
        rootMarkers: [".git"],
        fallbackFilenames: ["蚁".repeat(86)],
      }),
    ).rejects.toThrow();
    expect(fs.lstat).not.toHaveBeenCalled();
    await fs.writeFile(join(f.workspace, "..cache"), "VALID_SIMPLE_NAME");
    expect(
      (
        await discoverProjectDoc(f.workspace, {
          rootMarkers: [".git"],
          fallbackFilenames: ["..cache"],
        })
      ).content,
    ).toBe("VALID_SIMPLE_NAME");
  });

  it("fails when 128 ancestor probes cannot establish a root", async () => {
    const f = await fixture();
    const deep = join(f.workspace, ...Array.from({ length: 129 }, () => "d"));
    await expect(findProjectRoot(deep)).rejects.toThrow();
    expect(fs.lstat).toHaveBeenCalledTimes(128);
  });

  it("an empty override contributes neither a source nor a separator", async () => {
    const f = await fixture();
    await fs.writeFile(join(f.workspace, "AGENTS.override.md"), "");
    await fs.writeFile(join(f.workspace, "AGENTS.md"), "IGNORED_FALLBACK");
    expect(await discoverProjectDoc(f.workspace)).toEqual({
      content: "",
      files: [],
      truncated: false,
    });
    expect(await bytesRead()).toBe(0);
  });

  it.each(["unicode", "invalid-utf8"])(
    "bounds real IO and decoded %s with an honest notice",
    async (kind) => {
      const f = await fixture();
      const body = kind === "unicode" ? "蚁\u{1f41c}".repeat(10_000) : Buffer.alloc(24_000, 0xff);
      await fs.writeFile(join(f.workspace, "AGENTS.md"), body);
      const doc = await discoverProjectDoc(f.workspace);
      expect(fs.readFile).not.toHaveBeenCalled();
      expect(await bytesRead()).toBeLessThanOrEqual(40_000 + 128);
      expect(Buffer.byteLength(doc.content)).toBeLessThanOrEqual(40_000);
      expect(doc.truncated).toBe(true);
      expect(doc.content).toContain("部分指令未加载");
      if (kind === "unicode") expect(doc.content).not.toContain("\uFFFD");
    },
  );

  it("charges separators and shared reads, stopping before unread later layers", async () => {
    const f = await fixture();
    const child = join(f.workspace, "child");
    const leaf = join(child, "leaf");
    await fs.mkdir(leaf, { recursive: true });
    await fs.writeFile(join(f.workspace, "AGENTS.md"), "r".repeat(30_000));
    await fs.writeFile(join(child, "AGENTS.md"), "蚁".repeat(10_000));
    await fs.writeFile(join(leaf, "AGENTS.md"), "UNREAD_LATER_RULE");
    const doc = await discoverProjectDoc(leaf);
    expect(doc.truncated).toBe(true);
    expect(Buffer.byteLength(doc.content)).toBeLessThanOrEqual(40_000);
    expect(doc.content).toContain("--- project-doc ---");
    expect(doc.content).toContain("部分指令未加载");
    expect(doc.content).not.toContain("UNREAD_LATER_RULE");
    expect(doc.files).toEqual([join(f.workspace, "AGENTS.md"), join(child, "AGENTS.md")]);
    expect(handles).toHaveLength(2);
    expect(await bytesRead()).toBeLessThanOrEqual(40_000 + 128);
  });

  it("real Session rejects before registration and delivers valid instructions through Worker/Chat", async () => {
    const f = await fixture();
    vi.stubEnv("CODANT_DATA_DIR", join(f.root, "home"));
    const configFile = join(f.root, "config.toml");
    await fs.writeFile(
      configFile,
      'default_model="fixture"\n[providers.fixture]\ntype="openai-chat-completions"\n' +
        'base_url="http://127.0.0.1:11434/v1"\nauth="none"\nrequest_max_retries=0\n' +
        '[models.fixture]\nprovider="fixture"\nmodel="fixture"\ncontext_window=32768\n',
    );
    const requests: { messages: NeutralMessage[] }[] = [];
    const fetchImpl: typeof fetch = async (_url, init) => {
      if (typeof init?.body !== "string") throw new Error("Missing fixture request");
      requests.push(JSON.parse(init.body) as { messages: NeutralMessage[] });
      const chunk = {
        model: "fixture",
        choices: [{ delta: { content: "done" }, finish_reason: "stop" }],
      };
      return new Response(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`, {
        headers: { "content-type": "text/event-stream" },
      });
    };
    const registry = new AntRegistry();
    const register = vi.spyOn(registry, "register");
    const manager = new SessionManager({
      bus: new PheromoneBus(new FakeClock()),
      registry,
      modelClient: new ModelClient({ configFile, fetchImpl }),
      hooks: new HookEngine(undefined),
    });
    managers.push(manager);
    await fs.mkdir(join(f.outside, ".git"));
    await fs.mkdir(join(f.outside, "AGENTS.override.md"));
    await expect(manager.start(f.outside)).rejects.toThrow();
    expect(register).not.toHaveBeenCalled();
    expect(manager.activeTurns).toBe(0);
    expect(requests).toHaveLength(0);
    await fs.writeFile(join(f.workspace, "AGENTS.md"), "VALID_SESSION_RULE");
    const session = await manager.start(f.workspace);
    expect(await manager.send(session.id, "hello")).toBe("done");
    expect(requests).toHaveLength(1);
    expect(requests[0]?.messages.find((m) => m.role === "system")?.content).toContain(
      "VALID_SESSION_RULE",
    );
    expect(register).toHaveBeenCalledOnce();
  });
});
