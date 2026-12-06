import { afterEach, expect, it, vi } from "vitest";
import type { ApprovalRequest } from "@codant/core/ant";
import type { PheromoneBus } from "@codant/core/bus";
import type { CommandRuleStore } from "@codant/core/command-rules";
import {
  commandRuleRecordSchema,
  commandRuleScopeSchema,
  type CommandRuleGrant,
  type CommandRuleOperation,
  type CommandRulePage,
} from "@codant/core/command-rules/schema";
import { ScoutApprovals } from "../src/scout-approvals.js";
import { CommandRuleRequests } from "../src/command-rule-rpc.js";
import { createCommandRuleClient } from "../src/command-rule-client.js";
import {
  commandRuleNoticeSchema,
  commandRuleFrameFits,
  type CommandRuleListResponse,
} from "../src/command-rule-protocol.js";
import { approvalNoticeSchema, type ApprovalNotice } from "../src/approval-notice-protocol.js";

// Only the durable store and bus ports are RAM substitutes. Approval ownership, timers,
// candidate checks, RPC framing/paging and client parsing are the production implementations.
// No daemon/socket, database, filesystem, model, command executor or native helper is created.
const cleanup: (() => void)[] = [];
afterEach(() => {
  for (const close of cleanup.splice(0).reverse()) close();
  vi.useRealTimers();
  vi.restoreAllMocks();
});
const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const scope = {
  command: "fixture command",
  workspaceRoot: "/fixture",
  physicalWorkspaceRoot: "/fixture",
  cwd: "/fixture/sub",
};
const source = {
  approvalId: "approval",
  ownerId: "owner-a",
  taskId: "task",
  actionId: "action",
  agentId: "agent",
  generation: 1,
  fingerprint: "a".repeat(64),
};
type Frame = { id?: string; method?: string; params?: unknown; result?: unknown };

function fixture() {
  let revision = 0;
  const events: string[] = [];
  const operations = new Map<string, CommandRuleOperation>();
  const controls = new Map<
    string,
    { approval: { approvalId: string; state: string; decision?: string } }
  >();
  const faults = { grant: false, decide: false, control: false };
  const storePort: Pick<
    CommandRuleStore,
    "assertScope" | "getOperation" | "grant" | "list" | "revoke"
  > = {
    assertScope(value) {
      commandRuleScopeSchema.parse(value);
    },
    getOperation(id) {
      return operations.get(id);
    },
    grant(input: CommandRuleGrant) {
      events.push("save");
      if (faults.grant) throw new Error("RAM store commit failed");
      const record = commandRuleRecordSchema.parse({
        version: 1,
        ...input,
        ruleId: input.operationId,
        revision: ++revision,
        createdAt: 1,
      });
      operations.set(input.operationId, record);
      return record;
    },
    list({ cursor, limit = 20 } = {}): CommandRulePage {
      if (cursor && cursor.revision !== revision) throw new Error("RAM cursor stale");
      const revoked = new Set(
        [...operations.values()].filter((v) => "kind" in v).map((v) => v.ruleId),
      );
      const rows = [...operations.values()].filter(
        (v) => "scope" in v && !revoked.has(v.ruleId) && v.revision > (cursor?.after ?? 0),
      );
      const data = rows.slice(0, limit).map((v) => commandRuleRecordSchema.parse(v));
      const last = data.at(-1);
      return {
        revision,
        data,
        nextCursor: rows.length > limit && last ? { revision, after: last.revision } : null,
      };
    },
    revoke(ruleId, operationId) {
      const record = {
        version: 1 as const,
        kind: "revoke" as const,
        ruleId,
        operationId,
        revision: ++revision,
        createdAt: 1,
      };
      operations.set(operationId, record);
      events.push("revoke");
      return record;
    },
  };
  const busPort = {
    requestApproval(taskId: string, identity: Parameters<PheromoneBus["requestApproval"]>[1]) {
      controls.set(taskId, { approval: { approvalId: identity.approvalId, state: "pending" } });
    },
    decideApproval(taskId: string, decision: Parameters<PheromoneBus["decideApproval"]>[1]) {
      events.push(decision.decision);
      if (faults.decide && decision.decision === "approved")
        throw new Error("RAM bus approve failed");
      controls.set(taskId, {
        approval: {
          approvalId: decision.approvalId,
          state: "decided",
          decision: decision.decision,
        },
      });
    },
    executionControl(taskId: string) {
      if (faults.control) throw new Error("RAM bus read unavailable");
      return controls.get(taskId);
    },
  };
  // Explicit structural boundaries: no Store/PheromoneBus constructor is executed.
  const approvals = new ScoutApprovals(
    busPort as unknown as PheromoneBus,
    undefined,
    undefined,
    storePort as CommandRuleStore,
  );
  cleanup.push(() => approvals.stop());
  function connect(ownerId = "owner-a", modern = true) {
    const frames: Frame[] = [],
      notices: ApprovalNotice[] = [],
      work: Promise<void>[] = [];
    const failures = new Map<string | null, unknown>();
    const errorFrames: unknown[] = [];
    const host = {
      approvals,
      ownerId,
      enabled: modern,
      accepting: true,
      interactive: true,
      run(operation: () => Promise<void>, onFailure: (error: unknown) => void) {
        const job = Promise.resolve().then(() =>
          host.interactive
            ? approvals.run(ownerId, operation)
            : approvals.runNonInteractive(ownerId, operation),
        );
        work.push(job.catch(onFailure));
      },
      send(value: unknown) {
        frames.push(value as Frame);
        return true;
      },
      fail(id: string | null, code: number, message: string) {
        failures.set(id, Object.assign(new Error(message), { code }));
        errorFrames.push({ jsonrpc: "2.0", id, error: { code, message } });
      },
      failOperation(id: string, error: unknown) {
        failures.set(id, error);
      },
    };
    const rpc = new CommandRuleRequests(host);
    cleanup.push(() => rpc.dispose());
    approvals.connect(
      ownerId,
      (notice) => notices.push(approvalNoticeSchema.parse(notice)),
      modern ? rpc.notify : undefined,
    );
    let sequence = 0;
    const call = async (method: string, params: Record<string, unknown>) => {
      const id = `rpc-${++sequence}`;
      expect(rpc.handle(id, method, params)).toBe(true);
      await Promise.all(work);
      if (failures.has(id)) throw failures.get(id);
      const frame = frames.find((value) => value.id === id);
      if (!frame) throw new Error("RAM transport response unavailable");
      return frame.result;
    };
    const client = createCommandRuleClient({
      call,
      isCurrent: () => host.accepting,
      supported: () => host.enabled,
    });
    return { ownerId, host, rpc, frames, notices, failures, errorFrames, work, call, client };
  }
  let sequence = 0;
  function ask(
    ownerId = "owner-a",
    options: {
      signal?: AbortSignal;
      interactive?: boolean;
      command?: string;
      candidate?: Partial<NonNullable<ApprovalRequest["commandRule"]>>;
    } = {},
  ) {
    const n = ++sequence;
    const identity = { ...source, taskId: `task-${n}`, actionId: `action-${n}` };
    const onSaved = vi.fn();
    const candidate = {
      ...identity,
      candidateId: uuid(n),
      scope: { ...scope, command: options.command ?? scope.command },
      assertCurrent() {},
      onSaved,
      ...options.candidate,
    };
    const request: ApprovalRequest = {
      approvalId: `approval-${n}`,
      tool: "bash",
      path: options.command ?? scope.command,
      execution: {
        ...identity,
        ...(options.signal === undefined ? {} : { signal: options.signal }),
      },
      commandRule: candidate,
    };
    const start = () => approvals.requestApproval(request);
    const pending =
      options.interactive === false
        ? approvals.runNonInteractive(ownerId, start)
        : approvals.run(ownerId, start);
    // Attach both handlers immediately, including expected durable settlement failures.
    const outcome = pending.then(
      (value) => ({ value }),
      (error: unknown) => ({ error }),
    );
    return {
      request,
      candidate,
      onSaved,
      outcome,
      params: { approvalId: request.approvalId, candidateId: candidate.candidateId },
    };
  }
  return { approvals, connect, ask, storePort, operations, events, faults };
}

it("binds candidates to the original interactive owner, identity and live approval", async () => {
  vi.useFakeTimers();
  const f = fixture(),
    a = f.connect(),
    b = f.connect("owner-b");
  const original = f.ask();
  expect(commandRuleNoticeSchema.parse(a.frames.at(-1)?.params).available).toBe(true);
  expect(b.notices).toEqual([]);
  await expect(b.client.remember(original.params)).rejects.toThrow("已失效");
  expect(f.operations.size).toBe(0);
  f.approvals.resolveApproval(original.params.approvalId, "denied", a.ownerId);
  expect(await original.outcome).toEqual({ value: "denied" });
  const wrongIdentity = f.ask(a.ownerId, { candidate: { generation: 2 } });
  expect(commandRuleNoticeSchema.parse(a.frames.at(-1)?.params).available).toBe(false);
  expect(f.approvals.resolveApproval(wrongIdentity.params.approvalId, "approved", a.ownerId)).toBe(
    true,
  );
  expect(await wrongIdentity.outcome).toEqual({ value: "approved" });
  const noninteractive = f.ask(a.ownerId, { interactive: false });
  expect(await noninteractive.outcome).toEqual({ value: "denied" });
  await expect(a.client.remember(noninteractive.params)).rejects.toThrow("已失效");
  const wrongMode = f.ask();
  a.host.interactive = false;
  await expect(a.client.remember(wrongMode.params)).rejects.toThrow("交互审批连接");
  a.host.interactive = true;
  f.approvals.resolveApproval(wrongMode.params.approvalId, "abort", a.ownerId);
  expect(await wrongMode.outcome).toEqual({ value: "abort" });
  let active = true;
  const stale = f.ask(a.ownerId, {
    candidate: {
      assertCurrent() {
        if (!active) throw new Error("stale action");
      },
    },
  });
  expect(commandRuleNoticeSchema.parse(a.frames.at(-1)?.params).available).toBe(true);
  active = false;
  await expect(a.client.remember(stale.params)).rejects.toThrow("stale action");
  f.approvals.resolveApproval(stale.params.approvalId, "abort", a.ownerId);
  expect(await stale.outcome).toEqual({ value: "abort" });
  const expired = f.ask();
  vi.setSystemTime(Date.now() + 120_001);
  await expect(a.client.remember(expired.params)).rejects.toThrow("过期");
  expect(await expired.outcome).toEqual({ value: "abort" });
  const signal = new AbortController(),
    cancelled = f.ask(a.ownerId, { signal: signal.signal });
  signal.abort();
  expect(await cancelled.outcome).toEqual({ value: "abort" });
  const disconnected = f.ask();
  f.approvals.disconnect(a.ownerId);
  expect(await disconnected.outcome).toEqual({ value: "abort" });
  await expect(a.client.remember(disconnected.params)).rejects.toThrow("不可用");
  expect(f.operations.size).toBe(0);
  expect(vi.getTimerCount()).toBe(0);
});

it("separates save failures, saved-but-not-approved results and idempotent original operations", async () => {
  const f = fixture(),
    a = f.connect();
  const failed = f.ask();
  f.faults.grant = true;
  await expect(a.client.remember(failed.params)).rejects.toThrow("commit failed");
  expect(f.events).toEqual(["save"]);
  expect(failed.onSaved).not.toHaveBeenCalled();
  expect(f.operations.size).toBe(0);
  f.approvals.resolveApproval(failed.params.approvalId, "denied", a.ownerId);
  expect(await failed.outcome).toEqual({ value: "denied" });
  f.faults.grant = false;
  const accepted = f.ask();
  expect(await a.client.remember(accepted.params)).toMatchObject({
    saved: true,
    approval: "approved",
  });
  expect(await accepted.outcome).toEqual({ value: "approved" });
  const count = f.events.length;
  expect(await a.client.remember(accepted.params)).toMatchObject({
    saved: true,
    approval: "approved",
  });
  expect(f.events).toHaveLength(count);
  expect(accepted.onSaved).toHaveBeenCalledTimes(1);
  expect(f.events.slice(-2)).toEqual(["save", "approved"]);
  await expect(
    a.client.remember({ ...accepted.params, approvalId: "another-approval" }),
  ).rejects.toThrow("身份不匹配");
  f.faults.decide = true;
  const notApproved = f.ask();
  expect(await a.client.remember(notApproved.params)).toMatchObject({
    saved: true,
    approval: "notApproved",
  });
  expect(await notApproved.outcome).toMatchObject({ error: new Error("RAM bus approve failed") });
  expect(f.events.slice(-3)).toEqual(["save", "approved", "abort"]);
  f.faults.control = true;
  const unknown = f.ask();
  expect(await a.client.remember(unknown.params)).toMatchObject({
    saved: true,
    approval: "unknown",
  });
  expect(await unknown.outcome).toMatchObject({ error: new Error("RAM bus approve failed") });
  expect(f.operations.size).toBe(3);
});

it("keeps the original approval when complete rule frames are oversized or unsupported", async () => {
  const f = fixture(),
    a = f.connect(),
    old = f.connect("legacy", false);
  const text = "\t".repeat(25_000),
    large = f.ask(a.ownerId, { command: text });
  expect(a.notices.at(-1)?.path).toBe(text);
  expect(a.notices.at(-1)).not.toHaveProperty("candidateId");
  expect(commandRuleNoticeSchema.parse(a.frames.at(-1)?.params).available).toBe(false);
  expect(commandRuleFrameFits(a.frames.at(-1))).toBe(true);
  await expect(a.client.remember(large.params)).rejects.toThrow("已失效");
  expect(f.approvals.resolveApproval(large.params.approvalId, "approved", a.ownerId)).toBe(true);
  expect(await large.outcome).toEqual({ value: "approved" });
  const legacy = f.ask(old.ownerId);
  expect(old.frames).toEqual([]);
  await expect(old.client.remember(legacy.params)).rejects.toThrow("未协商");
  expect(f.approvals.resolveApproval(legacy.params.approvalId, "approved", old.ownerId)).toBe(true);
  expect(await legacy.outcome).toEqual({ value: "approved" });
  const exact = f.ask();
  await expect(a.call("approval/rememberCommand", { ...exact.params, scope })).rejects.toThrow();
  const id = "i".repeat(52 * 1024);
  expect(
    Buffer.byteLength(
      JSON.stringify({
        jsonrpc: "2.0",
        id,
        method: "approval/rememberCommand",
        params: exact.params,
      }) + "\n",
    ),
  ).toBeLessThan(64 * 1024);
  for (const connection of [a, old]) {
    connection.rpc.handle(id, "approval/rememberCommand", exact.params);
    expect(connection.failures.get(null)).toMatchObject({ code: -32602 });
    const errorFrame = connection.errorFrames.at(-1);
    expect(errorFrame).toMatchObject({ jsonrpc: "2.0", id: null, error: { code: -32602 } });
    expect(Buffer.byteLength(JSON.stringify(errorFrame) + "\n")).toBeLessThanOrEqual(48 * 1024);
  }
  expect(f.operations.size).toBe(0);
  f.approvals.resolveApproval(exact.params.approvalId, "abort", a.ownerId);
  expect(await exact.outcome).toEqual({ value: "abort" });
});

it("pages full rules through the real RPC/client within 48 KiB without losing overflow rows", async () => {
  const f = fixture(),
    a = f.connect();
  for (let i = 101; i <= 104; i++)
    f.storePort.grant({
      operationId: uuid(i),
      scope: { ...scope, command: `${i} ` + "x".repeat(25_000) },
      source,
    });
  const first = await a.client.list({ limit: 100 });
  expect(first.data).toHaveLength(1);
  expect(first.nextCursor).not.toBeNull();
  const ids = first.data.map((v) => v.ruleId);
  let cursor = first.nextCursor;
  for (let page = 0; cursor !== null && page < 5; page++) {
    const result: CommandRuleListResponse = await a.client.list({ cursor, limit: 100 });
    ids.push(...result.data.map((v) => v.ruleId));
    cursor = result.nextCursor;
  }
  expect(cursor).toBeNull();
  expect(ids).toEqual([101, 102, 103, 104].map(uuid));
  for (const frame of a.frames.filter((v) => v.id !== undefined))
    expect(Buffer.byteLength(JSON.stringify(frame) + "\n")).toBeLessThanOrEqual(48 * 1024);
  expect(await a.client.revoke({ ruleId: uuid(101), operationId: uuid(201) })).toMatchObject({
    kind: "revoke",
    revision: 5,
  });
  expect(a.frames.at(-2)).toMatchObject({ method: "commandRule/changed", params: { revision: 5 } });
  if (first.nextCursor === null) throw new Error("Expected bounded continuation");
  const before = a.frames.length;
  await expect(a.client.list({ cursor: first.nextCursor })).rejects.toThrow("stale");
  expect(a.frames).toHaveLength(before);
  a.rpc.dispose();
  f.approvals.commandRulesChanged(6);
  expect(a.frames).toHaveLength(before);
});

it("rejects queued or late results after disconnect without replaying mutations", async () => {
  const f = fixture(),
    a = f.connect();
  const pending = f.ask();
  const response = a.client.remember(pending.params);
  a.host.accepting = false;
  a.rpc.dispose();
  f.approvals.disconnect(a.ownerId);
  await expect(response).rejects.toThrow("已关闭");
  expect(await pending.outcome).toEqual({ value: "abort" });
  expect(f.operations.size).toBe(0);
  let deliver: (value: unknown) => void = () => {
    throw new Error("Missing deferred response");
  };
  const delayed = new Promise<unknown>((resolve) => {
    deliver = resolve;
  });
  let current = true;
  const call = vi.fn(() => delayed);
  const client = createCommandRuleClient({ call, isCurrent: () => current, supported: () => true });
  const late = client.remember({ approvalId: "approval", candidateId: uuid(300) });
  const record = commandRuleRecordSchema.parse({
    version: 1,
    ruleId: uuid(300),
    operationId: uuid(300),
    revision: 1,
    createdAt: 1,
    scope,
    source,
  });
  current = false;
  deliver({ saved: true, rule: record, approval: "approved" });
  await expect(late).rejects.toThrow("请勿自动重发");
  expect(call).toHaveBeenCalledTimes(1);
  current = true;
  const unsupported = createCommandRuleClient({
    call,
    isCurrent: () => true,
    supported: () => false,
  });
  await expect(
    unsupported.remember({ approvalId: "approval", candidateId: uuid(300) }),
  ).rejects.toThrow("未协商");
  expect(call).toHaveBeenCalledTimes(1);
});
