import * as fs from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { findProjectRoot } from "../src/ant/context.js";
import { ScoutAnt } from "../src/ant/scout.js";
import { WorkerAnt } from "../src/ant/worker.js";
import { SessionManager } from "../src/ant/session.js";
import { PheromoneBus } from "../src/bus/bus.js";
import { FakeClock } from "../src/bus/clock.js";
import { HookEngine } from "../src/hooks.js";
import { ModelClient } from "../src/model/client.js";
import { loadUserConfig, parseUserConfig, loadProjectConfig } from "../src/model/config.js";
import { ConfigError } from "../src/model/types.js";

vi.mock("../src/ant/git-info.js", () => ({
  collectGitInfo: async () => undefined,
  gitContextLine: () => undefined,
}));
const managers: SessionManager[] = [];
afterEach(async () => {
  for (const manager of managers.splice(0)) await manager.drain();
  vi.unstubAllEnvs();
});
const settings =
  'project_root_markers=[".fixture-root"]\nproject_doc_fallback_filenames=["RULES.md"]\n';
const limits = { maxTurns: 1, maxToolRounds: 0, trailAmount: 1, idleTimeoutS: 600 };

async function fixture(header = settings, withModel = true) {
  const root = await fs.mkdtemp(join(tmpdir(), "codant-doc-config-"));
  const project = join(root, "project");
  const cwd = join(project, "nested");
  const home = join(root, "home");
  await fs.mkdir(cwd, { recursive: true });
  await fs.mkdir(home);
  await fs.writeFile(join(root, "RULES.md"), "OUTSIDE_ROOT_MUST_NOT_LOAD");
  await fs.writeFile(join(project, ".fixture-root"), "");
  await fs.writeFile(join(project, "RULES.md"), "ROOT_RULE");
  await fs.writeFile(join(cwd, "RULES.md"), "CHILD_RULE");
  const configFile = join(root, "explicit.toml");
  await fs.writeFile(
    configFile,
    header +
      (withModel
        ? 'default_model="fixture"\n[providers.fixture]\ntype="openai-chat-completions"\n' +
          'base_url="http://127.0.0.1:11434/v1"\nauth="none"\nrequest_max_retries=0\n' +
          '[models.fixture]\nprovider="fixture"\nmodel="fixture"\ncontext_window=32768\n'
        : ""),
  );
  const global = join(home, "config.toml");
  await fs.writeFile(
    global,
    'project_root_markers=[]\nproject_doc_fallback_filenames=["OTHER.md"]\n',
  );
  vi.stubEnv("CODANT_DATA_DIR", home);
  vi.stubEnv("CODANT_CONFIG_FILE", global);
  const requests: { messages: { role: string; content: unknown }[] }[] = [];
  const fetchImpl: typeof fetch = async (_url, init) => {
    if (typeof init?.body !== "string") throw new Error("Missing request");
    const body = JSON.parse(init.body) as {
      stream?: boolean;
      messages: { role: string; content: unknown }[];
    };
    requests.push(body);
    if (body.stream)
      return new Response(
        'data: {"choices":[{"delta":{"content":"done"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
        { headers: { "content-type": "text/event-stream" } },
      );
    return Response.json({
      choices: [{ message: { role: "assistant", content: "done" }, finish_reason: "stop" }],
    });
  };
  return { root, cwd, configFile, requests, client: new ModelClient({ configFile, fetchImpl }) };
}

describe("project instruction configuration in production consumers", () => {
  it.each(["session", "worker-hunt", "scout-hunt"])(
    "uses explicit user config and bounded root/fallback rules at %s",
    async (kind) => {
      const f = await fixture();
      const bus = new PheromoneBus(new FakeClock());
      if (kind === "session") {
        const manager = new SessionManager({
          bus,
          modelClient: f.client,
          limits,
          hooks: new HookEngine(undefined),
        });
        managers.push(manager);
        const session = await manager.start(f.cwd);
        expect(session.projectDoc.content).toContain("ROOT_RULE");
        expect(await manager.send(session.id, "hello")).toBe("done");
      } else {
        const deps = { bus, modelClient: f.client, workspaceRoot: f.cwd, limits };
        const ant =
          kind === "worker-hunt"
            ? new WorkerAnt({ ...deps, hooks: new HookEngine(undefined) })
            : new ScoutAnt(deps);
        const task = bus.submit({ title: "hello", acceptance: "answer" });
        bus.claim(task.id, ant.id);
        await ant.runTask(task.id, true);
      }
      expect(f.requests).toHaveLength(1);
      const system = (f.requests[0]?.messages ?? [])
        .filter((m) => m.role === "system")
        .map((m) => String(m.content))
        .join("\n");
      expect(system).toContain("ROOT_RULE");
      expect(system).toContain("CHILD_RULE");
      expect(system.indexOf("ROOT_RULE")).toBeLessThan(system.indexOf("CHILD_RULE"));
      expect(system).not.toContain("OUTSIDE_ROOT_MUST_NOT_LOAD");
    },
  );

  it("preserves legacy defaults and explicit empty lists", async () => {
    const f = await fixture("", false);
    expect(await loadUserConfig(f.configFile)).toMatchObject({
      projectDoc: { rootMarkers: [".git"], fallbackFilenames: [] },
    });
    await fs.writeFile(
      f.configFile,
      "project_root_markers=[]\nproject_doc_fallback_filenames=[]\n",
    );
    expect(await loadUserConfig(f.configFile)).toMatchObject({
      projectDoc: { rootMarkers: [], fallbackFilenames: [] },
    });
  });

  it("allows custom discovery without any model or credential configuration", async () => {
    const f = await fixture(settings, false);
    const manager = new SessionManager({
      bus: new PheromoneBus(new FakeClock()),
      modelClient: f.client,
      hooks: new HookEngine(undefined),
    });
    managers.push(manager);
    expect((await manager.start(f.cwd)).projectDoc.content).toContain("ROOT_RULE");
    expect(f.requests).toHaveLength(0);
  });

  it("honors the environment config path without a model bind", async () => {
    const f = await fixture(settings, false);
    vi.stubEnv("CODANT_CONFIG_FILE", f.configFile);
    const manager = new SessionManager({
      bus: new PheromoneBus(new FakeClock()),
      modelClient: new ModelClient(),
      hooks: new HookEngine(undefined),
    });
    managers.push(manager);
    expect((await manager.start(f.cwd)).projectDoc.content).toContain("ROOT_RULE");
  });

  it("empty root markers use cwd immediately, including paths deeper than the ancestor limit", async () => {
    const f = await fixture(
      'project_root_markers=[]\nproject_doc_fallback_filenames=["RULES.md"]\n',
      false,
    );
    const manager = new SessionManager({
      bus: new PheromoneBus(new FakeClock()),
      modelClient: f.client,
      hooks: new HookEngine(undefined),
    });
    managers.push(manager);
    const doc = (await manager.start(f.cwd)).projectDoc;
    expect(doc.content).toBe("CHILD_RULE");
    const deep = join(f.cwd, ...Array<string>(130).fill("deep"));
    expect(await findProjectRoot(deep, [])).toBe(resolve(deep));
  });

  it("rejects unsafe names, oversized lists and wrong types rather than silently substituting defaults", () => {
    for (const key of ["project_root_markers", "project_doc_fallback_filenames"]) {
      for (const value of [
        ["../private"],
        ["C:private"],
        ["a\\b"],
        ["."],
        ["\0"],
        ["中".repeat(86)],
        Array<string>(17).fill("safe"),
        "safe",
      ])
        expect(() => parseUserConfig(`${key}=${JSON.stringify(value)}\n`, "fixture.toml")).toThrow(
          ConfigError,
        );
    }
  });

  it("keeps project configuration unable to select discovery roots or filenames", async () => {
    const f = await fixture();
    const path = join(f.cwd, "codant.toml");
    await fs.writeFile(path, settings);
    await expect(loadProjectConfig(path)).rejects.toThrow(ConfigError);
  });
});
