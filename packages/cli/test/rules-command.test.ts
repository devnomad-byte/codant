import type * as FileSystem from "node:fs";
import type * as FilePromises from "node:fs/promises";
import type * as ChildProcess from "node:child_process";
import type { CommandRuleClient } from "@codant/api/command-rule-client";
import type {
  CommandRuleListResponse,
  CommandRuleRevokeParams,
} from "@codant/api/command-rule-protocol";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  executeRulesCommand,
  parseRulesCommand,
  runRulesSlash,
  RULES_HELP,
} from "../src/rules-command.js";

const safety = vi.hoisted(() => ({
  calls: [] as string[],
  deny(name: string): never {
    this.calls.push(name);
    throw new Error(`Unexpected I/O: ${name}`);
  },
}));
vi.mock("node:fs", async (original) =>
  Object.fromEntries(
    Object.entries(await original<typeof FileSystem>()).map(([key, value]) => [
      key,
      typeof value === "function" || key === "default" || key === "promises"
        ? () => safety.deny(`fs.${key}`)
        : value,
    ]),
  ),
);
vi.mock("node:fs/promises", async (original) =>
  Object.fromEntries(
    Object.keys(await original<typeof FilePromises>()).map((key) => [
      key,
      () => safety.deny(`fsp.${key}`),
    ]),
  ),
);
vi.mock("node:child_process", async (original) =>
  Object.fromEntries(
    Object.keys(await original<typeof ChildProcess>()).map((key) => [
      key,
      () => safety.deny(`process.${key}`),
    ]),
  ),
);
const pending: Promise<unknown>[] = [];
function track<T>(promise: Promise<T>): Promise<T> {
  pending.push(promise);
  void promise.catch(() => undefined);
  return promise;
}
beforeEach(() => {
  vi.stubGlobal("fetch", () => safety.deny("fetch"));
});
afterEach(async () => {
  await Promise.allSettled(pending.splice(0));
  try {
    expect(safety.calls.splice(0)).toEqual([]);
  } finally {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  }
});

const ruleId = "5bafda2b-0ba4-4357-949e-c8e26e405a56";
const operationId = "42dc7718-cb89-4584-9055-fd6f2e20d54d";
function page(): CommandRuleListResponse {
  return {
    revision: 8,
    data: [
      {
        version: 1,
        ruleId,
        revision: 5,
        operationId,
        createdAt: 1700000000,
        scope: {
          command:
            "printf '" +
            "字".repeat(5000) +
            "\n\u001b[31m\u009b2J\u0085\u202e\u200b\u{e0001}' FINAL-TAIL",
          workspaceRoot: "/work\u202e",
          physicalWorkspaceRoot: "/physical",
          cwd: "/work",
        },
        source: {
          approvalId: "approval\u009b",
          ownerId: "owner",
          taskId: "task",
          actionId: "action",
          agentId: "agent",
          generation: 1,
          fingerprint: "a".repeat(64),
        },
      },
    ],
    nextCursor: { revision: 8, after: 5 },
  };
}
function fixture(result = page()) {
  const list = vi.fn<CommandRuleClient["list"]>(() => track(Promise.resolve(result)));
  const revoke = vi.fn<CommandRuleClient["revoke"]>((params) =>
    track(
      Promise.resolve({
        version: 1,
        kind: "revoke",
        ...params,
        revision: 9,
        createdAt: 1700000001,
      }),
    ),
  );
  const output: string[] = [];
  return {
    client: { list, revoke },
    output,
    publish: (text: string) => {
      output.push(text);
    },
  };
}

it("parses exact list/revoke inputs and rejects ambiguous, duplicate or out-of-budget flags", () => {
  expect(parseRulesCommand([])).toEqual({ kind: "list", params: {}, json: false });
  expect(parseRulesCommand(["help"])).toEqual({ kind: "help" });
  expect(parseRulesCommand(["list", "--cursor", "8:5", "--limit", "2", "--json"])).toEqual({
    kind: "list",
    params: { cursor: { revision: 8, after: 5 }, limit: 2 },
    json: true,
  });
  expect(parseRulesCommand(["revoke", ruleId, "--operation", operationId])).toEqual({
    kind: "revoke",
    ruleId,
    operationId,
    json: false,
  });
  for (const args of [
    ["grant"],
    ["list", "--limit", "0"],
    ["list", "--limit", "101"],
    ["list", "--limit", "2", "--limit", "3"],
    ["list", "--cursor", "8:5x"],
    ["list", "--cursor", "9007199254740992:0"],
    ["list", "--operation", operationId],
    ["revoke", ruleId, "--cursor", "8:5"],
    ["revoke", "not-an-id"],
    ["revoke", ruleId, "--operation"],
    ["list", "--json", "--json"],
  ])
    expect(() => parseRulesCommand(args)).toThrow();
});

it("shows complete controlled text and cursor without terminal controls, while JSON remains reversible", async () => {
  const result = page(),
    f = fixture(result);
  await executeRulesCommand(
    parseRulesCommand(["list", "--cursor", "8:1", "--limit", "2"]),
    f.client,
    f.publish,
  );
  expect(f.client.list).toHaveBeenCalledWith({ cursor: { revision: 8, after: 1 }, limit: 2 });
  const display = f.output.join("\n");
  expect(display).toContain("字".repeat(5000));
  expect(display).toContain("FINAL-TAIL");
  expect(display).toContain("\\u001b[31m\\u009b2J\\u0085\\u202e\\u200b\\udb40\\udc01");
  expect(display).not.toMatch(/[\u001b\u0085\u009b\u202e\u200b\u{e0001}]/u);
  expect(display).toContain("rules list --cursor 8:5");
  f.output.length = 0;
  await executeRulesCommand(parseRulesCommand(["list", "--json"]), f.client, f.publish);
  expect(f.output).toHaveLength(1);
  expect(f.output[0]).not.toMatch(/[\u001b\u0085\u009b\u202e\u200b\u{e0001}]/u);
  expect(JSON.parse(f.output[0] ?? "")).toEqual(result);
  f.output.length = 0;
  f.client.list.mockImplementationOnce(() =>
    track(Promise.resolve({ ...result, data: [], nextCursor: null })),
  );
  await executeRulesCommand(parseRulesCommand(["list", "--cursor", "8:5"]), f.client, f.publish);
  expect(f.output.join("\n")).toContain("已到末页");
});

it("retains a revoke operation across explicit retry and handles slash commands locally without draft consumption", async () => {
  const f = fixture(),
    command = parseRulesCommand(["revoke", ruleId]);
  if (command.kind !== "revoke") throw new Error("Expected revoke command");
  f.client.revoke.mockImplementationOnce(() =>
    track(Promise.reject(new Error("lost acknowledgement"))),
  );
  await expect(executeRulesCommand(command, f.client, f.publish)).rejects.toThrow(
    "lost acknowledgement",
  );
  expect(f.client.revoke).toHaveBeenCalledOnce();
  expect(f.output[0]).toContain(command.operationId);
  await executeRulesCommand(
    parseRulesCommand(["revoke", ruleId, "--operation", command.operationId]),
    f.client,
    f.publish,
  );
  const original: CommandRuleRevokeParams = { ruleId, operationId: command.operationId };
  expect(f.client.revoke.mock.calls.map(([params]) => params)).toEqual([original, original]);
  expect(f.output.at(-1)).toContain("不代表已开始命令已停止");
  const jsonRevoke = parseRulesCommand(["revoke", ruleId, "--json"]);
  if (jsonRevoke.kind !== "revoke") throw new Error("Expected JSON revoke");
  const beforeJsonFailure = f.output.length;
  f.client.revoke.mockImplementationOnce(() =>
    track(Promise.reject(new Error("lost JSON acknowledgement"))),
  );
  await expect(executeRulesCommand(jsonRevoke, f.client, f.publish)).rejects.toThrow(
    jsonRevoke.operationId,
  );
  expect(f.output).toHaveLength(beforeJsonFailure);
  expect(f.client.revoke.mock.calls.at(-1)?.[0]).toEqual({
    ruleId,
    operationId: jsonRevoke.operationId,
  });

  const attachments = Object.freeze([
    { kind: "image", id: "retained-image" },
    { kind: "file", id: "retained-file" },
  ]);
  const draft = { text: "/rules list", attachments },
    clear = vi.fn(() => {
      draft.text = "";
    });
  const dispatch = (text: string) =>
    runRulesSlash({ text, client: f.client, clear, publish: f.publish });
  expect(dispatch(draft.text)).toBe(true); // The caller stops before its model-submit branch.
  await f.client.list.mock.results.at(-1)?.value;
  expect(clear).toHaveBeenCalledOnce();
  expect(draft.attachments).toBe(attachments);
  expect(draft.attachments.map((item) => item.id)).toEqual(["retained-image", "retained-file"]);
  expect(dispatch("/rules invalid")).toBe(true);
  expect(dispatch("/rules\nlist")).toBe(true);
  expect(clear).toHaveBeenCalledOnce();
  expect(f.output.at(-1)).toBe(RULES_HELP);
  const listCount = f.client.list.mock.calls.length;
  expect(dispatch("/rules-other")).toBe(false);
  expect(dispatch("ordinary user text")).toBe(false);
  expect(f.client.list).toHaveBeenCalledTimes(listCount);
  f.client.list.mockImplementationOnce(() => track(Promise.reject(new Error("RAM stale cursor"))));
  expect(dispatch("/rules list --cursor 8:5")).toBe(true);
  await Promise.allSettled(pending);
  expect(f.output.at(-1)).toContain("规则操作未确认：RAM stale cursor");
});
