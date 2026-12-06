import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { expect, it, vi } from "vitest";
import type { ExecutionLease } from "@codant/core/ant";
import type { PheromoneBus } from "@codant/core/bus";

import { ScoutTaskHistory } from "../src/scout-task-history.js";
import { runWorkerTask } from "../../core/src/ant/worker-task.js";
import { TurnEmitter } from "../../core/src/ant/events.js";
import { ImageFiles } from "../../core/src/ant/image-files.js";
import { createMcpProjection } from "../../core/src/mcp/redaction.js";
import type { ModelClient } from "../../core/src/model/client.js";
import type { BoundModel, NeutralResult } from "../../core/src/model/types.js";

const secret = "fixture_task_output_secret_4389";
const bound: BoundModel = {
  alias: "fixture",
  provider: "fixture",
  wire: "openai-chat-completions",
  model: "fixture-model",
  apiKey: "fixture-model-key",
  baseUrl: "https://fixture.invalid/v1",
  contextWindow: 32_768,
  retry: { maxRetries: 0, initialDelayMs: 1, maxDelayMs: 1 },
};

it.each(["unsafe", "safe", "unsafe-hosted"] as const)(
  "writes only the allowed %s Task response through the original history owner",
  async (kind) => {
    // Real Task history writer on the dedicated temp root; model, bus and lease are finite RAM ports.
    const root = await mkdtemp(join(tmpdir(), "mcp-task-output-"));
    const taskId = randomUUID();
    const bus = {
      taskGet: () => ({ task: { rootTaskId: taskId } }),
      appendEvidence: vi.fn(),
      appendCollaborationEvidence: vi.fn(),
    } as unknown as PheromoneBus;
    const execution = { assertFor: () => undefined } as unknown as ExecutionLease;
    const historyOwner = new ScoutTaskHistory(bus, undefined, root);
    await historyOwner.recoverPending();
    const stored = historyOwner.begin(taskId, root, execution, "worker", 1);
    const hosted = kind === "unsafe-hosted";
    const reasoning = kind !== "safe" ? `do not expose ${secret}` : "safe reasoning";
    const result: NeutralResult = {
      text: "answer",
      reasoning,
      toolCalls: [],
      usage: { inputTokens: 2, outputTokens: 3 },
      finishReason: "stop",
      model: "fixture-model",
      reportedModel: "fixture-reported-model",
    };
    const calls = vi.fn(async () => ({ output: "not used" }));
    const model = {
      bind: async () => bound,
      adapterFor: () => ({
        complete: async (_bound: BoundModel, request: { onPhysicalSend?: () => void }) => {
          if (hosted) request.onPhysicalSend?.();
          return result;
        },
      }),
      readProjectDocConfig: async () => ({ rootMarkers: [], fallbackFilenames: [] }),
      resolveWebSearch: async () =>
        hosted
          ? { mode: "hosted", tool: { type: "web_search", vendor: "zhipu", settings: {} } }
          : { mode: "none", reason: "fixture" },
    } as unknown as ModelClient;
    const deps = {
      rootTaskId: taskId,
      caste: "worker",
      imageFiles: new ImageFiles(),
      imageDirectory: root,
      imageScope: {},
      modelClient: model,
      budgetOwner: undefined,
      workspaceRoot: root,
      limits: { maxTurns: 1 },
      memory: undefined,
      memoryWorkspaceRoot: root,
      mailbox: undefined,
      mailboxPath: undefined,
      tools: { turnSearch: undefined, writeDomainContext: () => undefined },
      signal: undefined,
      assertCurrent: () => undefined,
      resolveAlias: async () => "fixture",
      getMode: () => "confirm",
      toolSpecs: async () => ({
        tools: hosted ? [{ type: "web_search", vendor: "zhipu", settings: {} }] : [],
        selections: new Map(),
        projections: new Map(),
      }),
      outputProjections: () => [createMcpProjection([secret])],
      skillMessagesFor: async () => [],
      skillMessagesAreCurrent: () => true,
      projectSkillHistory: (items: readonly unknown[]) => [...items],
      observeSkillRequest: () => [],
      depositSkillTrail: () => undefined,
      gitContext: async () => undefined,
      executeTool: calls,
    } as unknown as Parameters<typeof runWorkerTask>[0];
    const task = runWorkerTask(
      deps,
      taskId,
      { title: "test task", acceptance: "safe result" },
      1,
      {
        history: stored.history,
        observations: stored.observations,
        persistHistory: stored.persistHistory,
      },
      new TurnEmitter(taskId, "turn", { emit: () => undefined }),
    );
    if (kind !== "safe") await expect(task).rejects.toThrow(/疑似敏感/u);
    else await expect(task).resolves.toMatchObject({ kind: "answer" });
    expect(calls).not.toHaveBeenCalled();
    await historyOwner.close(taskId);
    await historyOwner.drain();
    const files = await readdir(root, { recursive: true, withFileTypes: true });
    const contents = await Promise.all(
      files
        .filter((entry) => entry.isFile())
        .map((entry) => readFile(join(entry.parentPath, entry.name), "utf8")),
    );
    const all = contents.join("\n");
    expect(all).not.toContain(secret);
    expect(all).toContain("test task");
    if (kind === "safe") {
      expect(all).toContain("safe reasoning");
      expect(all).toContain("fixture-reported-model");
    } else {
      expect(all).toContain("疑似敏感");
      expect(all).not.toContain("fixture-reported-model");
      if (hosted) expect(all).toContain("hosted-search-dispatch-unconfirmed");
    }
  },
);
