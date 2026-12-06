/** DDD22 B: actual Session/Worker model view; only model and git peripheral are substituted. */
import { describe, expect, it, vi } from "vitest";

import { PheromoneBus, systemClock } from "../src/bus/index.js";
import { SessionManager } from "../src/ant/session.js";
import { HookEngine } from "../src/hooks.js";
import { readSkillContext } from "../src/context/skill-context.js";
import type { ModelClient } from "../src/model/client.js";
import type { NeutralMessage, NeutralResult, WireAdapter } from "../src/model/types.js";
import { withSkillFixture } from "./fixtures/skills-test-fixture.js";

vi.mock("../src/ant/git-info.js", () => ({
  collectGitInfo: async () => undefined,
  gitContextLine() {
    throw new Error("No fixture git result may be formatted");
  },
}));
const SKILLS_CONFIG = { enabled: true, implicit: true, maxActive: 4, disabled: [] as string[] };

function captureModel(): { client: ModelClient; requests: NeutralMessage[][] } {
  const requests: NeutralMessage[][] = [];
  const capture = (messages: NeutralMessage[]): void => {
    expect(requests.length).toBeLessThan(8);
    requests.push(messages);
  };
  const adapter: WireAdapter = {
    wire: "openai-chat-completions",
    async complete(_bound, request): Promise<NeutralResult> {
      capture(request.messages);
      return { text: "ok", toolCalls: [], usage: {}, finishReason: "stop", model: "m" };
    },
    async *stream(_bound, request) {
      capture(request.messages);
      yield { kind: "text-delta", text: "ok" };
      yield { kind: "finish", reason: "stop" };
    },
  };
  const client = {
    beginForeground: () => ({ attach() {}, release() {} }),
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
    "bind" | "adapterFor" | "resolveWebSearch" | "readProjectDocConfig" | "beginForeground"
  >;
  return { client: client as unknown as ModelClient, requests };
}

describe("W-K5 会话工蚁加载", () => {
  it("L1 索引段进 system；$release-flow 触发 L2 正文进本轮请求；持久历史不含技能消息", async () => {
    await withSkillFixture(async ({ dataDir, workspace, writeSkill, settleWith }) => {
      writeSkill(
        "user",
        "release-flow",
        "name: release-flow\ndescription: 项目发布流程技能\n",
        "# 发布流程\n1. 打版本号\n2. 跑测试\n3. 上线\n",
      );
      const model = captureModel();
      const manager = new SessionManager({
        bus: new PheromoneBus(systemClock()),
        modelClient: model.client,
        getMode: () => "full",
        hooks: new HookEngine(undefined),
        skillsDataDirectory: dataDir,
      });
      settleWith(() => manager.drain());
      manager.setSkillsConfig({ ...SKILLS_CONFIG, dataDirectory: dataDir });
      const session = await manager.start(workspace);
      expect(await manager.send(session.id, "按 $release-flow 走一遍")).toBe("ok");
      const request = (model.requests[0] ?? []).map(readSkillContext);
      expect(
        request.some(
          (m) => m?.kind === "index" && m.records.some((s) => s.name === "release-flow"),
        ),
      ).toBe(true);
      expect(
        request.some(
          (m) =>
            m?.kind === "body" &&
            m.name === "release-flow" &&
            m.trigger === "explicit" &&
            m.text.includes("打版本号"),
        ),
      ).toBe(true);
      expect(session.history.some((m) => readSkillContext(m) !== undefined)).toBe(false);
      await manager.send(session.id, "随便聊聊");
      expect(
        (model.requests[1] ?? [])
          .map(readSkillContext)
          .some((m) => m?.kind === "body" && m.name === "release-flow"),
      ).toBe(false);
      await manager.exit(session.id);
    }, true);
  });

  it("enabled=false：无索引段无注入", async () => {
    await withSkillFixture(async ({ dataDir, workspace, writeSkill, settleWith }) => {
      writeSkill("user", "release-flow", "name: release-flow\ndescription: 项目发布流程技能\n");
      const model = captureModel();
      const manager = new SessionManager({
        bus: new PheromoneBus(systemClock()),
        modelClient: model.client,
        getMode: () => "full",
        hooks: new HookEngine(undefined),
        skillsDataDirectory: dataDir,
      });
      settleWith(() => manager.drain());
      manager.setSkillsConfig({ ...SKILLS_CONFIG, enabled: false, dataDirectory: dataDir });
      const session = await manager.start(workspace);
      await manager.send(session.id, "按 $release-flow 走一遍");
      expect((model.requests[0] ?? []).some((m) => readSkillContext(m) !== undefined)).toBe(false);
      await manager.exit(session.id);
    }, true);
  });
});
