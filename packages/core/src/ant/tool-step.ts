import { BusStorageError } from "../bus/command-draft.js";
import type { NeutralMessage, ToolCallBlock } from "../model/types.js";
import { pruneToolResult } from "./context-budget.js";
import type { TurnEmitter } from "./events.js";
import { ToolReadFailure } from "./tool-read.js";
import { FilePublicationUnconfirmed, FileStorageFailureNotice } from "./edit-tools.js";
import type { ToolResult } from "./tools.js";
import type { PlanCaptureSource } from "./plan-audit.js";
import { DelegateCancellationReceipt, DelegateResultReceipt } from "./delegate.js";
import type { McpToolSelection } from "../mcp/manager.js";
import type { McpProjection } from "../mcp/redaction.js";
import { desktopDiagnosticResult, isDesktopTool } from "./desktop-tools.js";
import type { ProjectMemoryDelegation } from "../memory/project-memory-delegation.js";

/** Task-only acquired facts; recording is synchronous and never authorizes execution. */
export interface TaskToolCapture {
  readonly durable?: boolean;
  readonly invocation?: { readonly callId: string; readonly turnId: string };
  readonly projectMemoryDelegation?: ProjectMemoryDelegation;
  readonly projectMemoryRead?: true;
  readonly planSource?: PlanCaptureSource;
  readonly mcpSelection?: McpToolSelection;
  readonly mcpProjection?: McpProjection;
  readonly mcpCallId?: string;
  capture(result: ToolResult): void;
  captureHook(content: string): void;
  persist(): Promise<void>;
}

/** A failed observer cannot erase an acquired read failure or its original close. */
export function toolReadObserverFailure(failure: unknown, observer: unknown): unknown {
  if (failure instanceof FilePublicationUnconfirmed) {
    const cause = new AggregateError([failure, observer], "文件发布未知及后续观察均未确认", {
      cause: failure,
    });
    return observer instanceof BusStorageError
      ? new BusStorageError(cause)
      : new FilePublicationUnconfirmed(failure.output, failure.historySaved, cause);
  }
  const read =
    failure instanceof ToolReadFailure
      ? failure
      : failure instanceof BusStorageError &&
          failure.cause instanceof AggregateError &&
          failure.cause.cause instanceof ToolReadFailure
        ? failure.cause.cause
        : undefined;
  if (read === undefined) return observer;
  const cause = new AggregateError([failure, observer], "文件读取及失败通知均未确认", {
    cause: read,
  });
  return failure instanceof BusStorageError || observer instanceof BusStorageError
    ? new BusStorageError(cause)
    : new ToolReadFailure(cause, read.confirmClose, read.output);
}

/** The four model loops record only the actual call result, including acquired partial reads. */
export async function runToolStep(
  call: ToolCallBlock,
  history: NeutralMessage[],
  execute: () => Promise<ToolResult>,
  assertCurrent?: () => void,
  emitter?: TurnEmitter,
  capture?: TaskToolCapture,
): Promise<void> {
  let result: ToolResult;
  try {
    result = await execute();
  } catch (error) {
    const publication =
      error instanceof FilePublicationUnconfirmed
        ? error
        : error instanceof BusStorageError &&
            error.cause instanceof AggregateError &&
            (error.cause.cause instanceof FilePublicationUnconfirmed ||
              error.cause.cause instanceof FileStorageFailureNotice)
          ? error.cause.cause
          : undefined;
    if (publication !== undefined) {
      const content = pruneToolResult(publication.message);
      if (capture === undefined)
        history.push({ role: "tool", toolCallId: call.callId, name: call.name, content });
      try {
        emitter?.emit("tool/completed", { tool: call.name, result: content, isError: true });
      } catch (observer) {
        if (error instanceof BusStorageError)
          throw new BusStorageError(
            new AggregateError([error, observer], "原存储与文件结果通知均失败", {
              cause: publication,
            }),
          );
        throw toolReadObserverFailure(error, observer);
      }
      throw error;
    }
    if (
      (call.name === "spawn_ant" || call.name === "wait_ants") &&
      error instanceof DelegateResultReceipt
    ) {
      try {
        if (capture !== undefined) {
          capture.capture({ output: error.output });
          await capture.persist();
        } else {
          history.push({
            role: "tool",
            toolCallId: call.callId,
            name: call.name,
            content: error.output,
          });
        }
        emitter?.emit("tool/completed", { tool: call.name, result: error.output });
      } catch (observer) {
        const combined = new AggregateError([error, observer], "原委派回执或失败通知未确认", {
          cause: error.cause,
        });
        throw error.cause instanceof BusStorageError || observer instanceof BusStorageError
          ? new BusStorageError(combined)
          : combined;
      }
      throw error.cause;
    }
    if (
      (call.name === "retry_ant" || call.name === "abandon_ant") &&
      error instanceof DelegateCancellationReceipt
    ) {
      if (capture !== undefined) {
        capture.capture({ output: error.output });
        await capture.persist();
      } else {
        history.push({
          role: "tool",
          toolCallId: call.callId,
          name: call.name,
          content: error.output,
        });
      }
      try {
        emitter?.emit("tool/completed", { tool: call.name, result: error.output });
      } catch (observer) {
        throw new AggregateError([error.cause, observer], "委派取消回执通知失败", {
          cause: error.cause,
        });
      }
      throw error.cause;
    }
    const read =
      error instanceof ToolReadFailure
        ? error
        : error instanceof BusStorageError &&
            error.cause instanceof AggregateError &&
            error.cause.cause instanceof ToolReadFailure
          ? error.cause.cause
          : undefined;
    // A prior owner's admission barrier has no fresh output and must not pair with this call.
    if (read?.output !== undefined) {
      if (capture !== undefined) {
        let failure: unknown = error;
        let historyUnconfirmed = false;
        try {
          capture.capture({ output: read.output, isError: true });
          await capture.persist();
        } catch (storage) {
          failure = toolReadObserverFailure(error, storage);
          if (call.name !== "apply_patch") throw failure;
          historyUnconfirmed = true;
        }
        try {
          emitter?.emit("tool/completed", {
            tool: call.name,
            result: pruneToolResult(
              historyUnconfirmed ? `历史保存未确认。\n${read.output}` : read.output,
            ),
            isError: true,
          });
        } catch (observer) {
          throw toolReadObserverFailure(failure, observer);
        }
        throw failure;
      }
      const content = pruneToolResult(`[文件读取未确认，未完成扫描]\n${read.output}`);
      history.push({ role: "tool", toolCallId: call.callId, name: call.name, content });
      try {
        emitter?.emit("tool/completed", { tool: call.name, result: content, isError: true });
      } catch (observer) {
        throw toolReadObserverFailure(error, observer);
      }
    }
    throw error;
  }
  if (capture !== undefined) {
    capture.capture(result);
    await capture.persist();
  }
  assertCurrent?.();
  const content = call.name.startsWith("mcp__") ? result.output : pruneToolResult(result.output);
  emitter?.emit("tool/completed", {
    tool: call.name,
    result: isDesktopTool(call.name) ? desktopDiagnosticResult(result) : content,
    ...(result.isError === undefined ? {} : { isError: result.isError }),
  });
  if (capture === undefined)
    history.push({ role: "tool", toolCallId: call.callId, name: call.name, content });
}
