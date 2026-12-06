import { createHash, randomUUID } from "node:crypto";
import type { PheromoneBus } from "../bus/bus.js";
import type { ActionPermit } from "../bus/action-commands.js";
import { BusStorageError } from "../bus/command-draft.js";
import type { McpManager, McpCallResult } from "../mcp/manager.js";
import { assertBoundedJson, protocolRecord } from "../mcp/protocol.js";
import { checkPermission, constrainPermissionMode } from "./permission.js";
import type { PermissionMode } from "./permission.js";
import type { ExecutionLease } from "./execution-lease.js";
import type { ApprovalHandler } from "./worker.js";
import type { WorkerWriteAuthority } from "./worker-write-authority.js";
import type { ToolResult } from "./tools.js";
import type { TaskToolCapture } from "./tool-step.js";
import { buildMcpAudit, hasUnconfirmedMcpCapture, retainMcpCapture } from "./mcp-audit.js";

interface McpActionDeps {
  bus: PheromoneBus;
  id: string;
  workspaceRoot: string;
  signal: AbortSignal | undefined;
  approvalHandler: ApprovalHandler | undefined;
  authority: WorkerWriteAuthority;
  activity?: number;
  mcp: McpManager | undefined;
  getExecution?: () => ExecutionLease | undefined;
  getExecutionPermissionMode?: (execution: ExecutionLease) => PermissionMode;
  grants: Map<string, string>;
}

/** Original round admission precedes hook commands and approval; no current-tool fallback. */
export function preflightMcpAction(
  manager: McpManager | undefined,
  name: string,
  args: string,
  capture?: TaskToolCapture,
  owner?: object,
): string | undefined {
  if (owner !== undefined && hasUnconfirmedMcpCapture(owner))
    return "错误：原MCP已取得结果的安全保存仍未确认，原owner保留；未发送，请勿重试。";
  if (!manager || !capture?.mcpSelection || !capture.mcpProjection || !capture.mcpCallId)
    return "错误：MCP 工具未包含在本轮实际模型声明中；未发送。";
  if (!manager.isCurrentSelection(name, capture.mcpSelection))
    return "错误：本轮 MCP 连接、目录或schema身份已变化；未发送，请重新声明并审批。";
  try {
    if (Buffer.byteLength(args) > 256 * 1024) throw new Error("MCP argument bytes exceed bounds");
    const parsed: unknown = JSON.parse(args);
    if (!protocolRecord(parsed)) throw new Error("MCP arguments must be an object");
    assertBoundedJson(parsed, 256 * 1024, 32, 16_384);
    capture.mcpProjection.json(parsed);
  } catch {
    return "错误：MCP 参数不是有界 JSON 对象或安全审批投影未确认；未发送。";
  }
  return undefined;
}

/** External tools own a durable global reservation until their outcome is known. */
export async function executeMcpActionResult(
  deps: McpActionDeps,
  name: string,
  args: string,
  taskId: string,
  generation: number,
  mode: PermissionMode,
  capture?: TaskToolCapture,
): Promise<ToolResult> {
  try {
    if (checkPermission(mode, name) === "deny")
      return { output: "错误：当前处于计划模式（plan），外部 MCP 工具已禁用。", isError: true };
    const execution = deps.getExecution?.(),
      getExecutionMode = deps.getExecutionPermissionMode;
    if (execution === undefined || getExecutionMode === undefined)
      return { output: "MCP 调用缺少原任务执行权，未发送。", isError: true };
    const currentPermission = () => {
      deps.signal?.throwIfAborted();
      if (deps.getExecution?.() !== execution) throw new Error("原 MCP 执行者已变化，未继续执行");
      execution.assertFor(deps.bus, taskId, deps.id, generation);
      return checkPermission(constrainPermissionMode(mode, getExecutionMode(execution)), name);
    };
    const permission = currentPermission();
    if (permission === "deny")
      return { output: "当前权限模式已禁止外部 MCP 工具，未发送。", isError: true };
    if (permission === "ask" && !deps.approvalHandler)
      return { output: "错误：当前操作需要审批，但没有可用的审批处理者，未执行。", isError: true };
    const blocked = preflightMcpAction(deps.mcp, name, args, capture, deps.authority);
    if (blocked !== undefined) return { output: blocked, isError: true };
    const parsed: unknown = JSON.parse(args);
    const fenced = deps.authority.fence(taskId, generation);
    if (fenced !== undefined) return { output: fenced, isError: true };
    const declared = deps.authority.declarationGate(deps.workspaceRoot, [], true);
    if (declared !== undefined) return { output: declared, isError: true };
    const manager = deps.mcp,
      selected = capture?.mcpSelection,
      projection = capture?.mcpProjection,
      callId = capture?.mcpCallId;
    if (
      manager === undefined ||
      capture === undefined ||
      selected === undefined ||
      projection === undefined ||
      callId === undefined
    )
      return { output: "错误：MCP 工具未包含在本轮实际模型声明中；未发送。", isError: true };
    const key = JSON.stringify([
      selected.server,
      selected.rawTool,
      selected.connectionId,
      selected.catalogRevision,
      selected.schemaEpoch,
    ]);
    const matches = (): boolean => manager.isCurrentSelection(name, selected);
    const identity = {
      actionId: randomUUID(),
      agentId: deps.id,
      generation,
      fingerprint: createHash("sha256")
        .update(JSON.stringify([key, parsed]))
        .digest("hex"),
    };
    const grantKey = JSON.stringify([
      name,
      selected.server,
      selected.rawTool,
      selected.connectionId,
      selected.catalogRevision,
      selected.schemaEpoch,
      identity.fingerprint,
    ]);
    for (const cached of deps.grants.keys()) {
      let current = false;
      try {
        const raw: unknown = JSON.parse(cached);
        if (Array.isArray(raw)) {
          const item: unknown[] = raw;
          if (
            item.length === 7 &&
            typeof item[0] === "string" &&
            typeof item[1] === "string" &&
            typeof item[2] === "string" &&
            typeof item[3] === "string" &&
            typeof item[4] === "string" &&
            typeof item[5] === "number" &&
            typeof item[6] === "string"
          )
            current = manager.isCurrentSelection(item[0], {
              server: item[1],
              rawTool: item[2],
              connectionId: item[3],
              catalogRevision: item[4],
              schemaEpoch: item[5],
            });
        }
      } catch {
        /* Invalid original cache entries confer no authority. */
      }
      if (!current) deps.grants.delete(cached);
    }
    let permit: ActionPermit = { kind: "policy" },
      grantId: string | undefined;
    if (permission === "ask" && deps.approvalHandler) {
      const approvalId = randomUUID(),
        previous = deps.grants.get(grantKey);
      const previewText = JSON.stringify({
        server: projection.text(selected.server),
        tool: projection.text(selected.rawTool),
        configSource:
          manager.configSource === undefined
            ? "trusted user configuration"
            : projection.text(manager.configSource),
        connectionId: selected.connectionId,
        catalogRevision: selected.catalogRevision,
        schemaEpoch: selected.schemaEpoch,
        effect: "外部 MCP 工具可能修改本地或远端资源；沙箱并不证明其内部行为安全。",
        parameters: projection.json(parsed).value,
      });
      const bytes = Buffer.from(previewText, "utf8");
      let end = Math.min(bytes.length, 16 * 1024 - 128);
      if (end < bytes.length) while (end > 0 && (bytes.readUInt8(end) & 0xc0) === 0x80) end--;
      const preview =
        bytes.subarray(0, end).toString("utf8") +
        (end < bytes.length ? "\n[审批预览已截断；审批仍绑定完整参数指纹。]" : "");
      const decision = await deps.approvalHandler({
        approvalId,
        tool: name,
        path: `MCP ${projection.text(selected.server)}/${projection.text(selected.rawTool)}`,
        preview,
        execution: {
          ...identity,
          taskId,
          ...(deps.signal ? { signal: deps.signal } : {}),
          ...(previous === undefined ? {} : { grantId: previous }),
        },
      });
      if (decision === "denied")
        return { output: "操作被用户拒绝（Denied）。请调整方法，不要绕过此拒绝。", isError: true };
      if (decision === "abort") throw new Error("审批已中止（Abort，来源未确认）");
      permit = { kind: "approval", approvalId };
      if (decision === "approved_for_session") grantId = previous ?? approvalId;
    }
    const permissionFailure = (): string | undefined => {
      const current = currentPermission();
      if (current === "deny") return "当前权限模式已禁止外部 MCP 工具，未发送。";
      if (current === "ask" && permit.kind !== "approval")
        return "当前权限模式需要重新审批此 MCP 调用，未发送。";
      return undefined;
    };
    deps.signal?.throwIfAborted();
    deps.bus.assertExecution(taskId, deps.id, generation);
    const rejectedAfterApproval = permissionFailure();
    if (rejectedAfterApproval !== undefined)
      return { output: rejectedAfterApproval, isError: true };
    if (!matches())
      return {
        output: "错误：MCP 连接或工具在审批期间变化，未发送；需要重新审批。",
        isError: true,
      };
    // External MCP has no actual workspace confinement; retain the original global reservation.
    await deps.authority.prepareScope(taskId, generation, "global");
    deps.signal?.throwIfAborted();
    deps.bus.assertExecution(taskId, deps.id, generation);
    const rejectedAfterScope = permissionFailure();
    if (rejectedAfterScope !== undefined) return { output: rejectedAfterScope, isError: true };
    if (!matches())
      return { output: "错误：MCP连接或工具在写域准入期间变化，未发送。", isError: true };
    const scoped = deps.authority.scopeGate(
      taskId,
      generation,
      deps.workspaceRoot,
      [],
      true,
      "global",
    );
    if (scoped !== undefined) return { output: scoped, isError: true };
    deps.bus.beginAction(
      taskId,
      { ...identity, kind: "mcp", resources: [{ kind: "global" }] },
      permit,
    );
    if (grantId !== undefined) {
      if (!deps.grants.has(grantKey) && deps.grants.size >= 128) {
        const first = deps.grants.keys().next().value;
        if (first !== undefined) deps.grants.delete(first);
      }
      deps.grants.set(grantKey, grantId);
    }
    let entered = false,
      guardFailed = false,
      guardMessage: string | undefined;
    let outcome: McpCallResult["outcome"] = "unknown";
    try {
      let acquired: McpCallResult;
      try {
        const beforeSend = (): void => {
          try {
            deps.signal?.throwIfAborted();
            deps.bus.assertAction(taskId, identity);
            const rejected = permissionFailure();
            if (rejected !== undefined) {
              guardMessage = rejected;
              throw new Error(rejected);
            }
            if (!matches()) throw new Error("MCP 连接或工具发生变化，未发送");
            const scoped = deps.authority.scopeGate(
              taskId,
              generation,
              deps.workspaceRoot,
              [],
              true,
              "global",
            );
            if (scoped !== undefined) throw new Error(scoped);
          } catch (error) {
            guardFailed = true;
            throw error;
          }
        };
        beforeSend();
        entered = true;
        acquired = await manager.callResult(name, args, undefined, {
          capacityContext: { taskId, rootTaskId: deps.bus.taskGet(taskId).task.rootTaskId },
          expectedConnectionId: selected.connectionId,
          expectedCatalogRevision: selected.catalogRevision,
          expectedSchemaEpoch: selected.schemaEpoch,
          beforeSend: () => {
            beforeSend();
            deps.authority.recordEffect(
              taskId,
              generation,
              "mcp",
              identity.actionId,
              deps.activity,
            );
          },
          ...(deps.signal ? { signal: deps.signal } : {}),
        });
      } catch (error) {
        if (error instanceof BusStorageError) throw error;
        acquired = {
          outcome: entered && !guardFailed ? "unknown" : "failed",
          output: guardMessage ?? "MCP 原调用未完成；请检查原连接和执行记录，勿自动重发。",
          cause: error,
        };
      }
      const result = buildMcpAudit({
        callId,
        identity,
        taskId,
        selection: selected,
        ...(manager.configSource === undefined ? {} : { configSource: manager.configSource }),
        result: acquired,
        projection,
        modelName: name,
      });
      outcome = result.mcpAudit.outcome;
      try {
        capture.capture(result);
        await capture.persist();
      } catch (error) {
        outcome = "unknown";
        retainMcpCapture(deps.authority, result);
        throw error;
      }
      return result;
    } finally {
      deps.authority.recordEffectOutcome(identity.actionId, outcome);
      deps.bus.settleAction(taskId, {
        ...identity,
        outcome,
        ...(outcome === "unknown"
          ? { message: "MCP result or original persistence unknown; global isolation retained" }
          : {}),
      });
    }
  } finally {
    deps.authority.invalidateScope();
  }
}

export async function executeMcpAction(
  ...args: Parameters<typeof executeMcpActionResult>
): Promise<string> {
  return (await executeMcpActionResult(...args)).output;
}
