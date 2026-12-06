/** DDD22: actual runTask skill injection and actual delegate tool specifications. */
import { describe, expect, it, vi } from "vitest";

import { PheromoneBus, systemClock } from "../src/bus/index.js";
import { WorkerAnt } from "../src/ant/worker.js";
import { HookEngine } from "../src/hooks.js";
import { readSkillContext } from "../src/context/skill-context.js";
import type { ModelClient } from "../src/model/client.js";
import type { ModelRequest, NeutralResult, WireAdapter } from "../src/model/types.js";
import { withSkillFixture } from "./fixtures/skills-test-fixture.js";

vi.mock("../src/ant/git-info.js", () => ({
  collectGitInfo: async () => undefined,
  gitContextLine() {
    throw new Error("No fixture git result may be formatted");
  },
}));
const SKILLS = { enabled: true, implicit: true, maxActive: 4, disabled: [] as string[] };

function captureModel(): { client: ModelClient; calls: ModelRequest[] } {
  const calls: ModelRequest[] = [];
  const adapter: WireAdapter = {
    wire: "openai-chat-completions",
    async complete(_bound, request): Promise<NeutralResult> {
      expect(calls.length).toBeLessThan(8);
      calls.push(request);
      return { text: "hunt 完成", toolCalls: [], usage: {}, finishReason: "stop", model: "m" };
    },
    stream() {
      throw new Error("Task fixture must use complete; no stream/model endpoint");
    },
  };
  const client = {
    async bind() {
      return {
        alias: "m",
        provider: "mock",
        wire: "openai-chat-completions" as const,
        baseUrl: "http://mock",
        model: "mock-model",
        apiKey: "k",
        retry: { maxRetries: 0, initialDelayMs: 1, maxDelayMs: 1 },
        contextWindow: 128_000,
      };
    },
    adapterFor() {
      return adapter;
    },
    async resolveWebSearch() {
      return { mode: "none", reason: "mock" } as const;
    },
    async readProjectDocConfig() {
      return { rootMarkers: [], fallbackFilenames: [] };
    },
  } satisfies Pick<
    ModelClient,
    "bind" | "adapterFor" | "resolveWebSearch" | "readProjectDocConfig"
  >;
  return { client: client as unknown as ModelClient, calls };
}

describe("W-A3 审查修复回归", () => {
  it("runTask：L1 索引段进 system；任务标题 $deploy-check 触发 L2 正文", async () => {
    await withSkillFixture(async ({ dataDir, workspace, owner, writeSkill }) => {
      writeSkill(
        "user",
        "deploy-check",
        "name: deploy-check\ndescription: 部署前检查清单技能\n",
        "# 部署检查\n1. 跑测试\n2. 打镜像\n",
      );
      const model = captureModel();
      const bus = new PheromoneBus(systemClock());
      const worker = new WorkerAnt({
        bus,
        modelClient: model.client,
        workspaceRoot: workspace,
        getMode: () => "auto",
        skillsConfig: { ...SKILLS, dataDirectory: dataDir },
        skillsDataDirectory: dataDir,
        readResources: owner,
        hooks: new HookEngine(undefined),
      });
      const task = bus.submit({ title: "按 $deploy-check 部署", acceptance: "全部检查通过" });
      bus.claim(task.id, worker.id);
      await worker.runTask(task.id, true);
      const request = (model.calls[0]?.messages ?? []).map(readSkillContext);
      expect(
        request.some(
          (m) => m?.kind === "index" && m.records.some((s) => s.name === "deploy-check"),
        ),
      ).toBe(true);
      expect(
        request.some(
          (m) => m?.kind === "body" && m.name === "deploy-check" && m.text.includes("打镜像"),
        ),
      ).toBe(true);
    }, true);
  });

  it("runTask：技能索引与真实请求 tools 中的 spawn_ant 共存", async () => {
    await withSkillFixture(async ({ dataDir, workspace, owner, writeSkill }) => {
      writeSkill("user", "deploy-check", "name: deploy-check\ndescription: 部署前检查清单技能\n");
      const model = captureModel();
      const bus = new PheromoneBus(systemClock());
      const unselected = async (): Promise<never> => {
        throw new Error("Delegate execution is outside this tool-surface fixture");
      };
      const worker = new WorkerAnt({
        bus,
        modelClient: model.client,
        workspaceRoot: workspace,
        getMode: () => "auto",
        skillsConfig: { ...SKILLS, dataDirectory: dataDir },
        skillsDataDirectory: dataDir,
        readResources: owner,
        hooks: new HookEngine(undefined),
        delegate: {
          spawnSubtask: unselected,
          waitSubtasks: unselected,
          retrySubtask: unselected,
          abandonSubtask: unselected,
        },
        delegateTaskId: "parent-task",
      });
      const task = bus.submit({ title: "大活", acceptance: "a" });
      bus.claim(task.id, worker.id);
      await worker.runTask(task.id, true);
      const request = model.calls[0];
      expect(request?.messages.map(readSkillContext).some((m) => m?.kind === "index")).toBe(true);
      expect(request?.tools?.some((tool) => "name" in tool && tool.name === "spawn_ant")).toBe(
        true,
      );
    }, true);
  });
});
