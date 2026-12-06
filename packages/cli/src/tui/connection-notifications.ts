import {
  DAILY_PROTOCOL_VERSION,
  sessionEventV13NotificationSchema,
  sessionStateNotificationSchema,
  sessionTaskAcceptedNotificationSchema,
} from "@codant/api/protocol";
import type { SessionEventWire } from "@codant/api/protocol";
import { taskEventNotificationSchema } from "@codant/api/task-observe-protocol";
import { sessionInputViewChangedSchema } from "@codant/api/session-input-view-protocol";
import { hookDiagnosticNotificationSchema } from "@codant/api/hook-diagnostic-protocol";
import { sessionModelChangedNotificationSchema } from "@codant/api/session-model-protocol";
import { modelCapacityChangedSchema } from "@codant/api/model-capacity-protocol";
import { desktopStatusResponseSchema } from "@codant/api/desktop-protocol";
import {
  commandRuleNoticeSchema,
  commandRuleChangedSchema,
  type CommandRuleNotice,
} from "@codant/api/command-rule-protocol";
import type { BusEvent, JsonRpcResponse, SwarmEventWire } from "./connection-types.js";

/** Transport notifications stay on the original socket generation; business owners are untouched. */
export function handleTuiNotification(
  message: JsonRpcResponse,
  deps: {
    protocolVersion: string | undefined;
    supportsSubmissions: boolean;
    taskObservation: boolean;
    supportsSessionAttachment: boolean;
    supportsCommandRules?: boolean;
    supportsSessionModel?: boolean;
    commandRule?(notice: CommandRuleNotice): void;
    inputChanged?(params: unknown): void;
    pushBus(event: BusEvent): void;
    emit(event: string, value: unknown): void;
    invalid(message: string): void;
  },
): boolean {
  if (message.method === "session/inputViewChanged") {
    const parsed = sessionInputViewChangedSchema.safeParse(message.params);
    if (parsed.success) deps.emit("inputViewChanged", parsed.data);
    else deps.invalid("输入视图通知无效，原连接已退休。");
    return true;
  }
  if (message.method === "session/inputChanged") {
    deps.inputChanged?.(message.params);
    return true;
  }
  if (message.method === "session/modelChanged") {
    if (deps.supportsSessionModel !== true) return true;
    const changed = sessionModelChangedNotificationSchema.safeParse(message.params);
    if (changed.success) deps.emit("sessionModelChanged", changed.data);
    else deps.invalid("会话选模通知无效；请查询原会话与选择ID，勿重发选择。");
    return true;
  }
  if (message.method === "approval/commandRule" || message.method === "commandRule/changed") {
    if (deps.supportsCommandRules !== true) return true;
    if (message.method === "approval/commandRule") {
      const notice = commandRuleNoticeSchema.safeParse(message.params);
      if (notice.success) deps.commandRule?.(notice.data);
      else deps.invalid("命令规则审批通知无效，未采用持久授权。");
    } else {
      const changed = commandRuleChangedSchema.safeParse(message.params);
      if (changed.success) deps.emit("commandRulesChanged", changed.data);
      else deps.invalid("命令规则版本通知无效，请重新查询规则。");
    }
    return true;
  }
  if (message.method === "desktop/changed") {
    const parsed = desktopStatusResponseSchema.safeParse(message.params);
    if (parsed.success) deps.emit("desktopChanged", parsed.data);
    else deps.invalid("宿主访问状态无效；请使用 /computer status 核对原授权。");
    return true;
  }
  if (message.method === "model/capacityChanged") {
    const parsed = modelCapacityChangedSchema.safeParse(message);
    if (parsed.success) deps.emit("capacityChanged", parsed.data);
    return true;
  }
  if (message.method === "session/taskAccepted") {
    if (!deps.supportsSubmissions) return true;
    const receipt = sessionTaskAcceptedNotificationSchema.safeParse(message.params);
    if (receipt.success) deps.emit("taskAccepted", receipt.data);
    else deps.invalid("invalid task receipt; query original submission UUID");
    return true;
  }
  if (message.method === "bus/event") {
    const event = message.params as BusEvent | undefined;
    if (event !== undefined) deps.pushBus(event);
    return true;
  }
  if (message.method === "task/event") {
    if (deps.taskObservation !== true) return true;
    const notification = taskEventNotificationSchema.safeParse(message.params);
    if (notification.success) deps.emit("taskEvent", notification.data);
    else deps.invalid("任务观察事件无效，请按原任务查询，勿重发。");
    return true;
  }
  if (message.method === "session/event") {
    if (deps.protocolVersion === DAILY_PROTOCOL_VERSION || deps.protocolVersion === "0.14") {
      const event = sessionEventV13NotificationSchema.safeParse(message.params);
      if (event.success) deps.emit("sessionEvent", event.data);
      else deps.invalid("计划事件无效，请查询原任务，勿重发。");
    } else {
      const event = message.params as SessionEventWire | undefined;
      if (event !== undefined) deps.emit("sessionEvent", event);
    }
    return true;
  }
  if (message.method === "session/state") {
    if (!deps.supportsSessionAttachment) return true;
    const result = sessionStateNotificationSchema.safeParse(message.params);
    if (result.success) deps.emit("sessionState", result.data);
    else deps.invalid("invalid session state; request outcome unknown");
    return true;
  }
  if (message.method === "swarm/event") {
    const event = message.params as SwarmEventWire | undefined;
    if (event !== undefined) deps.emit("swarmEvent", event);
    return true;
  }
  if (message.method === "hook/diagnostic") {
    const parsed = hookDiagnosticNotificationSchema.safeParse(message.params);
    if (parsed.success) deps.emit("hookDiagnostic", parsed.data);
    else deps.emit("hookDiagnosticError", "hook 状态通知无效；原执行未改变，请检查服务日志。");
    return true;
  }
  return false;
}
