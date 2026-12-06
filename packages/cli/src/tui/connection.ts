import { createConnection, type Socket } from "node:net";
import { createDesktopClient, type DesktopClient } from "@codant/api/desktop-client";
import { createCommandRuleClient, type CommandRuleClient } from "@codant/api/command-rule-client";
import { EventEmitter } from "node:events";
import * as approvalProtocol from "@codant/api/approval-notice-protocol";
import type { SessionModelClient } from "@codant/api/session-model-client";
import type { SkillClient } from "@codant/api/skill-client";
import type { McpClient } from "@codant/api/mcp-client";
import type { NetworkClient } from "@codant/api/network-client";
import {
  busSubscribeResponseSchema,
  DAILY_PROTOCOL_VERSION,
  sessionWorkspaceMatchResponseSchema,
  type SessionAttachResponse,
  memorySetResponseSchema,
  type SessionCatalogParams,
  type SessionCatalogResponse,
  type SessionHistoryOpenResponse,
  type SessionHistoryCloseResponse,
  type sessionContextResponseSchema,
  type sessionListResponseSchema,
  type SessionTaskAcceptedNotification,
} from "@codant/api/protocol";
import type { SessionHistoryBrowseResponse } from "@codant/api/history-attachment-protocol";
import { negotiateDaemonProtocol } from "./daemon-handshake.js";
import { memoryReader } from "./connection-memory.js";
import { EventPump } from "./event-pump.js";
import { schedulerReader } from "./connection-scheduler.js";
import { sendLegacySession, sendSessionSubmission } from "./connection-session.js";
import { TuiSessionBinding, type TuiSessionSelection } from "./connection-session-binding.js";
import { historyReader } from "./connection-history.js";
import type { FileSuggestionClient } from "@codant/api/file-suggestion-client";
import type { PlanClient } from "@codant/api/plan-client";
import type { WorkspaceDiffClient } from "@codant/api/workspace-diff-client";
import type { UsageClient } from "@codant/api/usage-client";
import { handleTuiNotification } from "./connection-notifications.js";
import { TuiApprovals } from "./connection-approvals.js";
import type { ModelListResponse } from "@codant/api/model-list-protocol";
import { createTuiFeatureClients } from "./connection-feature-clients.js";
import type { SessionSendV13Params } from "@codant/api/daily-input-protocol";
import { TuiNotSentError, TuiRpcError } from "./connection-frame.js";
import { TuiRpcChannel } from "./connection-rpc.js";
export { TuiRpcError } from "./connection-frame.js";
import { createTuiInputQueue, type TuiInputQueue } from "./connection-input-queue.js";
import type {
  SwarmSnapshotWire,
  SwarmSubscription,
  BusEvent,
  ApprovalDecision,
  JsonRpcResponse,
} from "./connection-types.js";
export type {
  SwarmEventWire,
  SwarmSnapshotWire,
  BusEvent,
  ApprovalRequest,
  ApprovalDecision,
  SessionState,
} from "./connection-types.js";

const RECONNECT_DELAYS = [0, 1000, 2000, 4000, 8000];

export type { TuiSessionSelection } from "./connection-session-binding.js";
/** TUI daemon client (DDD08 §5): connection + RPC + notifications + reconnect. */
export class TuiDaemonClient extends EventEmitter {
  readonly #endpoint: string;
  #socket: Socket | undefined;
  readonly #rpc = new TuiRpcChannel({
    connectedSocket: () => (this.#connected ? this.#socket : undefined),
    dropSocket: (socket, error) => this.#dropSocket(socket, error),
    handleNotification: (message) => this.#handleNotification(message),
  });
  // Retained after a drop to distinguish it from a replacement connection.
  #connectionOwner: symbol | undefined;
  #closed = false;
  #cancelConnect: ((error: Error) => void) | undefined;
  #lastSeq = 0;
  #connected = false;
  #ready = false;
  readonly #sessionBinding = new TuiSessionBinding({
    socket: () => this.#socket,
    ready: () => this.#ready,
    supportsSessionAttachment: () => this.supportsSessionAttachment,
    supportsSessionResumeCwd: () => this.supportsSessionResumeCwd,
    call: (method, params, timeoutMs, readResult) =>
      this.call(method, params, timeoutMs, readResult),
    dropSocket: (socket, error) => this.#dropSocket(socket, error),
  });
  #approvalClosedSubscribed = false;
  #approvalFailureNotified = false;
  #capabilities: Awaited<ReturnType<typeof negotiateDaemonProtocol>> | undefined;
  #inputQueue: TuiInputQueue | undefined;
  #candidateInstanceId: string | undefined;
  #lastReadyInstanceId: string | undefined;
  #recovering = false;
  #reconnectAttempts = 0;
  #reconnectTimer: NodeJS.Timeout | undefined;
  readonly #approvals = new TuiApprovals(
    () => !this.#closed && this.#ready,
    (request) => this.emit("approvalRequest", request),
    (notice) => this.emit("approvalClosed", notice),
  );

  readonly busPump: EventPump<BusEvent>;

  constructor(endpoint: string) {
    super();
    this.#endpoint = endpoint;
    this.busPump = new EventPump<BusEvent>((batch) => {
      const socket = this.#socket;
      if (!socket || !this.#ready) return;
      for (const event of batch) {
        if (this.#socket !== socket || !this.#ready) return;
        this.#lastSeq = Math.max(this.#lastSeq, event.seq);
        this.emit("busEvent", event);
      }
    });
  }

  get connected(): boolean {
    return this.#ready;
  }
  get inputQueue(): TuiInputQueue | undefined {
    return this.#ready ? this.#inputQueue : undefined;
  }
  get instanceId(): string | undefined {
    return this.#ready ? this.#lastReadyInstanceId : undefined;
  }
  get supportsDesktop(): boolean {
    return this.#ready && this.#capabilities?.supportsDesktop === true;
  }
  get supportsSearchStatusEvents(): boolean {
    return this.#ready && this.#capabilities?.supportsSearchStatusEvents === true;
  }
  get connectionIdentity(): object | undefined {
    return this.#ready ? this.#socket : undefined;
  }
  get supportsSessionModel(): boolean {
    return this.#ready && this.#capabilities?.supportsSessionModel === true;
  }
  get modelSelection(): SessionModelClient {
    return this.#features.modelSelection;
  }
  get supportsModelSetup(): boolean {
    return this.#ready && this.#capabilities?.supportsModelSetup === true;
  }
  get modelSetup() {
    return this.#features.modelSetup;
  }
  get supportsCommandRules(): boolean {
    return this.#ready && this.#capabilities?.supportsCommandRules === true;
  }
  get rules(): CommandRuleClient {
    const socket = this.#socket;
    const isCurrent = (): boolean => this.#socket === socket && this.#ready;
    const client = createCommandRuleClient({
      call: this.call.bind(this),
      isCurrent,
      supported: () => this.supportsCommandRules,
    });
    return {
      ...client,
      remember: async (params) => {
        try {
          const result = await client.remember(params);
          if (isCurrent()) this.approvalCompleted(params.approvalId);
          return result;
        } catch (error) {
          if (isCurrent() && error instanceof TuiRpcError && error.code === -32012)
            this.approvalCompleted(params.approvalId);
          throw error;
        }
      },
    };
  }
  get supportsSessionAttachment(): boolean {
    return this.#ready && this.#capabilities?.supportsAttachment === true;
  }
  get supportsSessionResumeCwd(): boolean {
    return this.#ready && this.#capabilities?.supportsResumeCwd === true;
  }
  get supportsSessionHistory(): boolean {
    return this.#ready && this.#capabilities?.supportsHistory === true;
  }
  get supportsImageInput(): boolean {
    return this.#ready && this.#capabilities?.supportsImageInput === true;
  }
  get supportsFileInput(): boolean {
    return this.#ready && this.#capabilities?.supportsFileInput === true;
  }
  get supportsInit(): boolean {
    return this.#ready && this.#capabilities?.supportsInit === true;
  }
  get #features(): ReturnType<typeof createTuiFeatureClients> {
    const socket = this.#socket;
    return createTuiFeatureClients({
      call: this.call.bind(this),
      ready: this.#ready,
      instanceId: this.instanceId,
      capabilities: this.#capabilities,
      isCurrent: () => this.#socket === socket && this.#ready,
      isNotSent: (error) => error instanceof TuiNotSentError,
      rpcCode: (error) => (error instanceof TuiRpcError ? error.code : undefined),
      rpcMessage: (error) => (error instanceof TuiRpcError ? error.rawMessage : undefined),
    });
  }
  get capacity() {
    return this.#features.capacity;
  }
  get taskHistory() {
    return this.#features.taskHistory;
  }
  get taskChanges() {
    return this.#features.taskChanges;
  }
  get fileSuggestions(): FileSuggestionClient {
    return this.#features.fileSuggestions;
  }
  get workspaceDiff(): WorkspaceDiffClient {
    return this.#features.workspaceDiff;
  }
  get usage(): UsageClient {
    return this.#features.usage;
  }
  get plans(): PlanClient {
    return this.#features.plans;
  }
  get supportsSubmissions(): boolean {
    return this.#ready && this.#capabilities?.supportsSubmissions === true;
  }
  get supportsDailyTools(): boolean {
    return this.#ready && this.#capabilities?.supportsDailyTools === true;
  }
  get scheduler(): ReturnType<typeof schedulerReader> {
    const socket = this.#socket;
    return schedulerReader(
      this,
      this.#ready && this.#capabilities?.supportsTaskQueries === true,
      () => this.#socket === socket && this.#ready,
    );
  }
  get skills(): SkillClient {
    return this.#features.skills;
  }
  get supportsSkillManagement(): boolean {
    return this.#ready && this.#capabilities?.supportsSkills === true;
  }
  get supportsMcpManagement(): boolean {
    return this.#ready && this.#capabilities?.supportsMcp === true;
  }
  get supportsNetworkStatus(): boolean {
    return this.#ready && this.#capabilities?.supportsNetworkStatus === true;
  }
  get network(): NetworkClient {
    return this.#features.network;
  }
  get sandbox() {
    return this.#features.sandbox;
  }

  get mcp(): McpClient {
    return this.#features.mcp;
  }
  get lastSeq(): number {
    return this.#lastSeq;
  }

  get reconnectAttempt(): number {
    return this.#reconnectAttempts;
  }

  noteKeystroke(): void {
    this.#approvals.noteKeystroke();
  }

  async connect(): Promise<void> {
    if (this.#closed) throw new Error("daemon client closed");
    if (this.#socket) throw new Error("daemon connection already active");
    return new Promise<void>((resolve, reject) => {
      const socket = createConnection(this.#endpoint);
      this.#socket = socket;
      this.#connectionOwner = Symbol("daemon-connection");
      this.#ready = false;
      this.#sessionBinding.reset();
      this.#capabilities = undefined;
      this.#candidateInstanceId = undefined;
      this.busPump.pause();
      let settled = false;
      const finish = (error?: Error): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timeout);
        this.#cancelConnect = undefined;
        if (error) reject(error);
        else resolve();
      };
      const timeout = setTimeout(() => {
        this.#dropSocket(socket, new Error("connection timeout (5s)"));
      }, 5000);
      this.#cancelConnect = finish;
      this.#rpc.attach(socket);
      socket.once("connect", () => {
        if (this.#closed || this.#socket !== socket) return;
        this.#connected = true;
        finish();
      });
    });
  }

  #dropSocket(socket: Socket, error: Error): void {
    if (this.#socket !== socket) return;
    this.#socket = undefined;
    this.#rpc.disposeOutput();
    this.#connected = false;
    this.#ready = false;
    this.#approvalClosedSubscribed = false;
    this.#capabilities = undefined;
    this.#inputQueue = undefined;
    this.#candidateInstanceId = undefined;
    this.#approvals.reset();
    this.#cancelConnect?.(error);
    this.#rpc.rejectPending(error);
    this.busPump.clear();
    socket.destroy();
    if (!this.#closed) {
      if (this.#lastReadyInstanceId !== undefined) {
        this.emit("stateChange", "reconnecting");
        this.#startReconnect();
      } else this.emit("stateChange", "disconnected");
    }
  }

  #handleNotification(message: JsonRpcResponse): boolean {
    if (
      handleTuiNotification(message, {
        protocolVersion: this.#capabilities?.protocolVersion,
        supportsSubmissions: this.supportsSubmissions,
        taskObservation: this.#capabilities?.supportsTaskObservation === true,
        supportsSessionAttachment: this.supportsSessionAttachment,
        supportsCommandRules: this.supportsCommandRules,
        supportsSessionModel: this.supportsSessionModel,
        commandRule: (notice) => this.#approvals.commandRule(notice),
        inputChanged: (params) => this.#inputQueue?.receive(params),
        pushBus: (event) => this.busPump.push(event),
        emit: (event, value) => {
          this.emit(event, value);
        },
        invalid: (reason) => {
          if (this.#socket) this.#dropSocket(this.#socket, new Error(reason));
        },
      })
    )
      return true;
    if (message.method === "approval/closed") {
      if (!this.#approvalClosedSubscribed) return true;
      const parsed = approvalProtocol.approvalClosedNotificationSchema.safeParse(message.params);
      if (parsed.success) this.#approvals.closed(parsed.data);
      else if (this.#socket)
        this.#dropSocket(this.#socket, new Error("审批终态通知无效；未确认审批结果。"));
      return true;
    }
    if (message.method === "approval/request") {
      const parsed = (
        this.#capabilities?.protocolVersion === DAILY_PROTOCOL_VERSION ||
        this.#capabilities?.protocolVersion === "0.14"
          ? approvalProtocol.approvalNoticeSchema
          : approvalProtocol.approvalNoticeLegacySchema
      ).safeParse(message.params);
      if (parsed.success) this.#approvals.receive(parsed.data);
      else if (this.#socket)
        this.#dropSocket(this.#socket, new Error("审批通知无效；原审批归属未知，未作决定。"));
      return true;
    }
    return false;
  }

  approvalCompleted(approvalId: string): void {
    this.#approvals.complete(approvalId);
  }

  #startReconnect(): void {
    if (this.#closed || this.#socket || this.#recovering || this.#reconnectTimer !== undefined)
      return;
    if (this.#reconnectAttempts >= RECONNECT_DELAYS.length) {
      this.emit("stateChange", "disconnected");
      return;
    }
    const delay = RECONNECT_DELAYS[this.#reconnectAttempts] ?? 8000;
    this.#reconnectAttempts += 1;
    this.emit("reconnecting", this.#reconnectAttempts);
    if (this.#closed || this.#socket) return;
    this.#reconnectTimer = setTimeout(() => {
      this.#reconnectTimer = undefined;
      if (this.#closed || this.#socket) return;
      this.#recovering = true;
      const connecting = this.connect();
      const socket = this.#socket;
      connecting
        .then(() => this.#recover(socket))
        .catch(() => {
          if (socket) this.#dropSocket(socket, new Error("daemon recovery failed"));
        })
        .finally(() => {
          this.#recovering = false;
          if (!this.#ready && !this.#socket) this.#startReconnect();
        });
    }, delay);
  }

  async #recover(socket: Socket | undefined): Promise<void> {
    if (!socket || this.#closed || this.#socket !== socket) return;
    const previousInstanceId = this.#lastReadyInstanceId;
    await this.initialize();
    if (this.#closed || this.#socket !== socket) return;
    await this.busSubscribe(
      this.#candidateInstanceId === previousInstanceId ? this.#lastSeq + 1 : 1,
    );
    if (!this.#closed && this.#socket === socket && this.#ready) {
      this.emit("reconnected", { previousInstanceId, instanceId: this.#lastReadyInstanceId });
    }
  }

  call<T>(
    method: string,
    params: Record<string, unknown>,
    timeoutMs: number | null = 30_000,
    readResult?: (value: unknown) => T,
  ): Promise<T> {
    return this.#rpc.call(method, params, timeoutMs, readResult);
  }

  async initialize(): Promise<void> {
    const socket = this.#socket;
    const connectionOwner = this.#connectionOwner;
    let approvalSubscriptionFailed = false;
    try {
      const result = await negotiateDaemonProtocol(
        this,
        () => !this.#closed && this.#socket === socket,
        (error) => error instanceof TuiRpcError && error.code === -32001,
        (error) => error instanceof TuiRpcError && error.code === -32602,
      );
      if (this.#closed || this.#socket !== socket) throw new Error("initialization owner changed");
      let approvalClosedSubscribed = false;
      try {
        approvalProtocol.approvalSubscribeResponseSchema.parse(
          await this.call("approval/subscribe", {}),
        );
        approvalClosedSubscribed = true;
      } catch (error) {
        if (!(error instanceof TuiRpcError && error.code === -32601)) {
          approvalSubscriptionFailed = true;
          throw error;
        }
      }
      if (this.#socket === socket)
        await this.call("session/outputEnable", { version: 1 }, 1000).catch(() => undefined);
      if (this.#closed || this.#socket !== socket) throw new Error("initialization owner changed");
      this.#approvalClosedSubscribed = approvalClosedSubscribed;
      this.#candidateInstanceId = result.instanceId;
      this.#capabilities = result;
    } catch {
      const error = new Error(
        approvalSubscriptionFailed
          ? "审批终态订阅未确认；请检查后台服务后重试。"
          : "daemon initialization failed",
      );
      if (socket) this.#dropSocket(socket, error);
      if (
        approvalSubscriptionFailed &&
        !this.#closed &&
        socket !== undefined &&
        connectionOwner !== undefined &&
        this.#connectionOwner === connectionOwner &&
        this.#socket === undefined &&
        this.#lastReadyInstanceId !== undefined &&
        !this.#approvalFailureNotified
      ) {
        this.#approvalFailureNotified = true;
        this.emit("connectionError", error.message);
      }
      throw error;
    }
  }

  async sessionWorkspaceMatches(sessionId: string, workspaceRoot: string): Promise<boolean> {
    const result = await this.call("session/workspaceMatch", { sessionId, workspaceRoot }, 5000);
    return sessionWorkspaceMatchResponseSchema.parse(result).matches;
  }

  sessionStart(cwd: string): Promise<{ sessionId: string }> {
    return this.#sessionBinding.sessionStart(cwd);
  }

  sessionAttach(
    sessionId: string,
    onAttached: (state: SessionAttachResponse) => void,
    onFailure?: (error: Error) => void,
  ): Promise<SessionAttachResponse> {
    return this.#sessionBinding.sessionAttach(sessionId, onAttached, onFailure);
  }

  async sessionSend(
    sessionId: string,
    text: string,
    ...rest: unknown[]
  ): ReturnType<typeof sendLegacySession> {
    return sendLegacySession(this, sessionId, text, rest);
  }

  sessionSendSubmission(
    params: SessionSendV13Params,
    onAccepted?: (receipt: SessionTaskAcceptedNotification) => void,
  ): ReturnType<typeof sendSessionSubmission> {
    if (!this.supportsSubmissions)
      return Promise.reject(new Error("真实任务受理回执需要新版daemon，请升级并重新连接。"));
    const socket = this.#socket;
    return sendSessionSubmission(
      this,
      params,
      () => this.#socket === socket && this.#ready,
      onAccepted,
      this.supportsImageInput,
      this.supportsFileInput,
      this.supportsInit,
    );
  }

  async sessionRefresh(sessionId: string): Promise<void> {
    await this.call("session/refresh", { sessionId });
  }

  sessionExit(sessionId: string): Promise<void> {
    return this.#sessionBinding.sessionExit(sessionId);
  }

  sessionResume(sessionId?: string, cwd: string | undefined = undefined) {
    return this.#sessionBinding.sessionResume(sessionId, cwd);
  }

  /** Retire only the original transport; a replacement connection must remain untouched. */
  retireConnection(identity: object | undefined, reason: string): void {
    const socket = this.#socket;
    if (socket !== undefined && socket === identity) this.#dropSocket(socket, new Error(reason));
  }

  /** Prepare the next session only when the original socket has no session binding. */
  prepareStartupMode(
    mode: string,
    identity: object,
    onFailure?: (error: Error) => void,
  ): Promise<void> {
    return this.#sessionBinding.prepareStartupMode(mode, identity, onFailure);
  }

  /** A selection receipt is applied synchronously before the next same-chunk event. */
  sessionResumeSelection(
    sessionId: string | undefined,
    cwd: string,
    identity: object,
    allowLegacyFallback: boolean,
    onSelected: (result: TuiSessionSelection) => void,
    onFailure?: (error: Error) => void,
  ): Promise<TuiSessionSelection> {
    return this.#sessionBinding.sessionResumeSelection(
      sessionId,
      cwd,
      identity,
      allowLegacyFallback,
      onSelected,
      onFailure,
    );
  }

  /** DDD12：记忆命令面。 */
  get memory(): ReturnType<typeof memoryReader> {
    const socket = this.#socket;
    return memoryReader(
      this,
      this.#capabilities?.supportsMemory === true,
      () => this.#socket === socket,
      this.#capabilities?.supportsMemoryUsage === true,
    );
  }
  get desktop(): DesktopClient {
    const socket = this.#socket;
    return createDesktopClient({
      call: (method, params) => this.call(method, params),
      isCurrent: () => this.#socket === socket && this.connected,
      supported: () => this.#capabilities?.supportsDesktop === true,
    });
  }

  async memorySave(
    text: string,
    scope: "project" | "user" = "project",
  ): Promise<{ id: string; title: string }> {
    const socket = this.#socket;
    const result = await this.call<{ id: string; title: string }>("memory/save", {
      text,
      ...(scope === "project" ? { cwd: process.cwd() } : {}),
    });
    if (this.#socket !== socket || !this.connected) throw new Error("保存期间 daemon 连接已变化");
    return result;
  }

  async memorySet(options: {
    write?: boolean;
    read?: boolean;
  }): Promise<{ write: boolean; read: boolean }> {
    return this.call("memory/set", options, null, memorySetResponseSchema.parse);
  }

  async memoryForget(id: string): Promise<{ ok: boolean }> {
    return this.call("memory/forget", { id });
  }

  /** DDD20 A：中断当前轮。 */
  async sessionInterrupt(sessionId: string): Promise<{
    ok: boolean;
    status?: string;
    reason?: string;
  }> {
    return this.call("session/interrupt", { sessionId });
  }

  /** DDD23 D：MCP 服务器状态。 */
  async mcpStatus(): Promise<{
    servers: {
      name: string;
      transport: string;
      status: string;
      toolCount: number;
      error?: string;
    }[];
  }> {
    return this.call("mcp/status", {});
  }

  /** DDD22 D：技能面。 */
  async skillsList(workspaceRoot: string): Promise<{
    skills: { name: string; scope: string; description: string; enabled: boolean }[];
  }> {
    return this.skills.legacyList(workspaceRoot);
  }

  async skillsToggle(name: string, enabled: boolean): Promise<{ ok: boolean }> {
    return this.skills.legacyToggle(name, enabled);
  }

  /** DDD20 B/D：蚁群操作（中断任意蚁/给蚁发消息）。 */
  async swarmInterrupt(input: { antId?: string; urgency?: "gentle" | "urgent" }): Promise<{
    interrupted: number;
  }> {
    return this.call("swarm/interrupt", input);
  }

  async swarmMessage(antId: string, content: string): Promise<{ ok: boolean }> {
    return this.call("swarm/message", { antId, content });
  }

  /** DDD19：记忆回滚（日志驱动恢复；manual 卡拒绝）。 */
  async memoryRollback(cardId: string): Promise<{
    ok: boolean;
    action: "restored" | "removed";
    restoredId?: string;
    reason?: string;
  }> {
    return this.call("memory/rollback", { cardId });
  }

  /** DDD13：手动压缩。 */
  async sessionCompact(
    sessionId: string,
    instructions?: string,
  ): Promise<{ compacted: boolean; note: string; warning?: string }> {
    return this.call("session/compact", {
      sessionId,
      ...(instructions !== undefined && instructions.length > 0 ? { instructions } : {}),
    });
  }

  /** DDD17：蚁群快照（面板打开/重连对齐基准）。 */
  async swarmSnapshot(): Promise<SwarmSnapshotWire> {
    return this.call("swarm/snapshot", {});
  }

  /** DDD17：订阅蚁群事件（fromSeq=重连续订；返回缓存重放或 null=需整快照重置）。 */
  async swarmSubscribe(fromSeq?: number): Promise<SwarmSubscription> {
    return this.call("swarm/subscribe", fromSeq !== undefined ? { fromSeq } : {});
  }

  /** DDD13 C2：上下文构成。 */
  async sessionContext(
    sessionId: string,
  ): Promise<ReturnType<typeof sessionContextResponseSchema.parse>> {
    return this.call("session/context", { sessionId });
  }

  /** DDD11：历史会话列表（最近在前）。 */
  async sessionList(): Promise<ReturnType<typeof sessionListResponseSchema.parse>> {
    return this.call("session/list", {});
  }

  get #history(): ReturnType<typeof historyReader> {
    const socket = this.#socket;
    return historyReader(this, this.supportsSessionHistory, () => this.#socket === socket);
  }

  historyCatalog(params: SessionCatalogParams = {}): Promise<SessionCatalogResponse> {
    return this.#history.catalog(params);
  }
  historyOpen(id: string, source: "sessions" | "archives"): Promise<SessionHistoryOpenResponse> {
    return this.#history.open(id, source);
  }
  historyRead(handle: string, cursor: number): Promise<SessionHistoryBrowseResponse> {
    return this.#history.read(handle, cursor);
  }
  historyClose(handle: string): Promise<SessionHistoryCloseResponse> {
    return this.#history.close(handle);
  }

  async approvalRespond(approvalId: string, decision: ApprovalDecision): Promise<void> {
    const socket = this.#socket;
    const isCurrent = (): boolean => this.#socket === socket && this.#ready;
    try {
      await this.call("approval/respond", { approvalId, decision });
    } catch (error) {
      if (isCurrent() && error instanceof TuiRpcError && error.code === -32012)
        this.approvalCompleted(approvalId);
      throw error;
    }
    if (isCurrent()) this.approvalCompleted(approvalId);
  }

  async modeSet(mode: string, sessionId: string): Promise<void> {
    await this.call("mode/set", { mode, sessionId });
  }

  async modelList(): Promise<ModelListResponse> {
    return this.#features.models.list();
  }

  async busSubscribe(fromSeq?: number): Promise<void> {
    const socket = this.#socket;
    try {
      if (!socket || this.#candidateInstanceId === undefined) throw new Error("not initialized");
      busSubscribeResponseSchema.parse(
        await this.call("bus/subscribe", fromSeq !== undefined ? { fromSeq } : {}),
      );
      if (this.#closed || this.#socket !== socket) throw new Error("stale subscription");
      if (
        this.#lastReadyInstanceId !== undefined &&
        this.#lastReadyInstanceId !== this.#candidateInstanceId
      ) {
        this.#lastSeq = 0;
      }
      this.#lastReadyInstanceId = this.#candidateInstanceId;
      this.#ready = true;
      this.#approvalFailureNotified = false;
      this.#inputQueue ??= createTuiInputQueue(
        {
          call: this.call.bind(this),
          supportsInputQueue: this.#capabilities?.supportsInputQueue === true,
          interactive: true, // This socket used the explicit interactive TUI handshake.
          isCurrent: () => this.#socket === socket && this.#ready && !this.#closed,
          isNotSent: (error) => error instanceof TuiNotSentError,
          getRpcError: (error) =>
            error instanceof TuiRpcError
              ? { code: error.code, data: error.data, message: error.rawMessage }
              : undefined,
        },
        (event) => this.emit("inputChanged", event),
        () => this.#dropSocket(socket, new Error("输入队列通知无效，请查回原输入。")),
      );
      this.#reconnectAttempts = 0;
      this.busPump.resume();
      this.emit("stateChange", "connected");
    } catch {
      const error = new Error("daemon subscription failed; state recovery required");
      if (socket) this.#dropSocket(socket, error);
      throw error;
    }
  }

  disconnect(): void {
    this.#closed = true;
    this.#approvals.reset();
    this.busPump.destroy();
    if (this.#reconnectTimer !== undefined) {
      clearTimeout(this.#reconnectTimer);
      this.#reconnectTimer = undefined;
    }
    if (this.#socket) {
      this.#dropSocket(this.#socket, new Error("daemon client closed; request outcome unknown"));
    }
  }
}
