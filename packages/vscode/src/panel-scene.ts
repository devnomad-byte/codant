import { randomUUID } from "node:crypto";
import {
  GIT_CONTEXT_UNAVAILABLE_SUMMARY,
  sessionEventV13NotificationSchema,
} from "@codant/api/protocol";
import type { ApprovalNotice } from "@codant/api/approval-notice-protocol";
import type { SessionEventWire } from "@codant/api/protocol";
import type { BridgeClient, BridgeStatus } from "./bridge-client.js";
import type {
  PanelSnapshot,
  PanelRead,
  PanelFeature,
  PanelMode,
  PanelOrigin,
  PanelPlan,
} from "./panel-types.js";

export interface PanelCapture {
  readonly client: BridgeClient;
  readonly generation: number;
  readonly revision: number;
  readonly sessionId: string | null;
  readonly cwd: string;
}
export function emptyRead<T>(): PanelRead<T> {
  return { phase: "idle", value: null, error: null, more: false };
}
export function failedRead<T>(read: PanelRead<T>, error: string): PanelRead<T> {
  return { ...read, phase: read.value === null ? "error" : "retained", error };
}
function retain<T>(read: PanelRead<T>): PanelRead<T> {
  return read.value === null ? emptyRead<T>() : { ...read, phase: "retained", more: false };
}
export function retainPlan(read: PanelRead<PanelPlan>, error?: string): PanelRead<PanelPlan> {
  const value = read.value;
  return {
    ...(error === undefined ? retain(read) : failedRead(read, error)),
    more: false,
    value:
      value?.status === "found" && value.confirmed !== undefined
        ? { ...value, confirmed: { ...value.confirmed, relation: "unknown" } }
        : value,
  };
}
export function newDraft(): PanelSnapshot["draft"] {
  return { submissionId: randomUUID(), revision: 0, text: "", images: [], files: [], error: null };
}

export function emptyPanelSnapshot(): PanelSnapshot {
  return {
    version: 1,
    kind: "snapshot",
    viewId: randomUUID(),
    sceneRevision: 0,
    sessionId: null,
    connection: {
      status: "disconnected",
      text: "请选择 codant serve --ide 的准确桥记录。",
      error: null,
    },
    workspace: { label: "尚未选择工作区", available: false },
    session: { busy: false, phase: null, mode: null },
    features: [],
    draft: newDraft(),
    submissions: [],
    queuedSubmissions: [],
    messages: [],
    approvals: [],
    catalog: emptyRead(),
    history: emptyRead(),
    plan: emptyRead(),
    context: emptyRead(),
    usage: emptyRead(),
    diff: emptyRead(),
    swarm: emptyRead(),
    suggestions: emptyRead(),
    inputQueue: emptyRead(),
    queueDetail: emptyRead(),
    queueActions: [],
    queueMove: null,
    localOriginals: emptyRead(),
    localOriginal: emptyRead(),
    localOriginalCopy: null,
    notice: null,
  };
}

/** Current host-local scene; native/transport handles never enter the page snapshot. */
export class PanelScene {
  #client: BridgeClient | undefined;
  #cwd = "";
  #active = true;
  readonly #eventSeq = new Map<string, number>();
  readonly #finishedTurns = new Set<string>();
  #snapshot = emptyPanelSnapshot();
  constructor(private readonly publish: (snapshot: PanelSnapshot) => void) {}
  get snapshot(): PanelSnapshot {
    return this.#snapshot;
  }
  get client(): BridgeClient | undefined {
    return this.#client;
  }
  patch(value: Partial<PanelSnapshot>): void {
    if (!this.#active) return;
    this.#snapshot = { ...this.#snapshot, ...value };
    this.publish(this.#snapshot);
  }
  attachView(): string {
    this.patch({
      viewId: randomUUID(),
      localOriginals: emptyRead(),
      localOriginal: emptyRead(),
      localOriginalCopy: null,
    });
    return this.#snapshot.viewId;
  }
  accepts(origin: PanelOrigin): boolean {
    const value = this.#snapshot;
    return (
      this.#active &&
      origin.viewId === value.viewId &&
      origin.sceneRevision === value.sceneRevision &&
      origin.sessionId === value.sessionId
    );
  }
  workspace(cwd: string, label: string): void {
    if (cwd === this.#cwd) return;
    this.#cwd = cwd;
    this.patch({
      ...this.#invalidated(true),
      workspace: { label, available: cwd.length > 0 },
      sessionId: null,
      session: { busy: false, phase: null, mode: null },
      draft: newDraft(),
      messages: [],
      submissions: [],
      queuedSubmissions: [],
      suggestions: emptyRead(),
      inputQueue: emptyRead(),
      savedQueue: undefined,
    });
  }
  bind(client: BridgeClient): void {
    this.invalidate();
    this.#client = client;
  }
  invalidate(sealApprovals = true): void {
    this.patch(this.#invalidated(sealApprovals));
  }
  #invalidated(sealApprovals: boolean): Partial<PanelSnapshot> {
    this.#eventSeq.clear();
    this.#finishedTurns.clear();
    const value = this.#snapshot;
    return {
      queueDetail: emptyRead(),
      queueActions: [],
      queueMove: null,
      localOriginals: emptyRead(),
      localOriginal: emptyRead(),
      localOriginalCopy: null,
      sceneRevision: value.sceneRevision + 1,
      features: [],
      approvals: sealApprovals
        ? value.approvals.map((item) => ({ ...item, phase: "unavailable" }))
        : value.approvals,
      catalog: retain(value.catalog),
      history: retain(value.history),
      plan: retainPlan(value.plan),
      context: retain(value.context),
      usage: retain(value.usage),
      diff: retain(value.diff),
      swarm: retain(value.swarm),
      suggestions: emptyRead(),
      inputQueue: retain(value.inputQueue),
      savedQueue: value.savedQueue === undefined ? undefined : retain(value.savedQueue),
      ...(value.sessionResult === undefined
        ? {}
        : { sessionResult: { ...value.sessionResult, ready: false } }),
    };
  }
  status(
    client: BridgeClient,
    status: BridgeStatus,
    detail?: string,
    awaitingSelection = false,
  ): void {
    if (client !== this.#client || !this.#active) return;
    if (status !== "connected") this.invalidate();
    const features = status === "connected" ? this.features(client) : [];
    this.patch({
      connection: {
        status,
        text:
          detail ??
          (status === "connected"
            ? "已连接 IDE 桥"
            : status === "connecting"
              ? "正在连接所选桥"
              : status === "reconnecting"
                ? "原桥重连中"
                : "原桥未连接"),
        error: null,
      },
      features: awaitingSelection
        ? features.filter((feature) =>
            ["history", "sessionAttach", "sessionResume"].includes(feature),
          )
        : features,
      ...(awaitingSelection
        ? {
            catalog: emptyRead(),
            session: { busy: false, phase: "等待选择会话", mode: null },
          }
        : {}),
    });
  }
  features(client: BridgeClient): PanelFeature[] {
    const flags = client.negotiated,
      methods = new Set(flags?.capabilities ?? []);
    if (!client.connected || flags === undefined) return [];
    const output: PanelFeature[] = [];
    if (flags.supportsSubmission) output.push("send");
    if (flags.supportsInputQueue) output.push("inputQueue");
    if (flags.supportsImageInput) output.push("images");
    if (flags.supportsFileInput && flags.supportsFileSuggestions) output.push("files");
    if (flags.supportsInit) output.push("init");
    if (methods.has("session/history")) output.push("history");
    if (flags.supportsAttachment) output.push("sessionAttach");
    if (flags.supportsAttachment && flags.supportsResumeCwd) output.push("sessionResume");
    if (flags.supportsSessionPlan) output.push("plan");
    if (methods.has("session/context")) output.push("context");
    if (methods.has("session/compact")) output.push("compact");
    if (methods.has("session/refresh")) output.push("refresh");
    if (flags.supportsUsage) output.push("usage");
    if (flags.supportsWorkspaceDiff) output.push("diff");
    if (
      ["swarm/snapshot", "swarm/subscribe", "swarm/message"].every((method) => methods.has(method))
    )
      output.push("swarm");
    if (methods.has("task/cancel")) output.push("cancel");
    return output;
  }
  capture(requireSession = true): PanelCapture {
    const client = this.#client,
      snapshot = this.#snapshot;
    if (
      !this.#active ||
      client?.connected !== true ||
      (requireSession && snapshot.sessionId === null)
    )
      throw new Error("当前原会话或工作区未就绪。");
    return Object.freeze({
      client,
      generation: client.generation,
      revision: snapshot.sceneRevision,
      sessionId: snapshot.sessionId,
      cwd: this.#cwd,
    });
  }
  current(owner: PanelCapture): boolean {
    return (
      this.#active &&
      this.#client === owner.client &&
      owner.client.connected &&
      owner.client.generation === owner.generation &&
      this.#snapshot.sceneRevision === owner.revision &&
      this.#snapshot.sessionId === owner.sessionId &&
      this.#cwd === owner.cwd
    );
  }
  selected(
    sessionId: string,
    busy: boolean,
    mode: PanelMode,
    preserve = false,
    differentSource = false,
  ): void {
    // Keep the caller's preservation argument; a different identity always isolates its state.
    void preserve;
    const session = { busy, mode, phase: busy ? "原会话工作中" : null };
    const features = this.#client === undefined ? [] : this.features(this.#client);
    if (sessionId !== this.#snapshot.sessionId || differentSource) {
      this.patch({
        ...this.#invalidated(false),
        sessionId,
        session,
        features,
        messages: [],
        ...(differentSource ? { approvals: [] } : {}),
        submissions: [],
        queuedSubmissions: [],
        draft: newDraft(),
        catalog: emptyRead(),
        history: emptyRead(),
        plan: emptyRead(),
        context: emptyRead(),
        usage: emptyRead(),
        diff: emptyRead(),
        swarm: emptyRead(),
        inputQueue: emptyRead(),
        savedQueue: undefined,
        queueMove: null,
      });
    } else {
      this.patch({ sessionId });
      this.patch({ session, features });
    }
  }
  event(client: BridgeClient, raw: unknown): SessionEventWire | undefined {
    if (client !== this.#client || !client.connected) return undefined;
    const event = sessionEventV13NotificationSchema.parse(raw);
    if (event.sessionId !== this.#snapshot.sessionId) return undefined;
    if (this.#finishedTurns.has(event.turnId)) return undefined;
    const previous = this.#eventSeq.get(event.turnId) ?? 0;
    if (event.seq <= previous) return undefined;
    this.#eventSeq.set(event.turnId, event.seq);
    const instanceId = client.negotiated?.instanceId;
    const origin = {
      sessionId: event.sessionId,
      turnId: event.turnId,
      seq: event.seq,
      ...(instanceId === undefined ? {} : { instanceId }),
    };
    const key = "assistant:" + event.sessionId + ":" + event.turnId;
    let messages = this.#snapshot.messages;
    if (event.type === "model/started" && event.summary === GIT_CONTEXT_UNAVAILABLE_SUMMARY) {
      messages = [
        ...messages,
        {
          key: event.turnId + ":" + event.seq,
          role: "system" as const,
          origin,
          at: event.at,
          text: event.summary,
          streaming: false,
        },
      ];
    } else if (event.type === "model/text-delta" && event.delta !== undefined) {
      const current = messages.find((item) => item.key === key);
      const next = {
        key,
        role: "assistant" as const,
        text: (current?.text ?? "") + event.delta,
        at: event.at,
        origin,
        streaming: true,
      };
      messages =
        current === undefined
          ? [...messages, next]
          : messages.map((item) => (item.key === key ? next : item));
    } else if (event.type === "turn/completed" && event.reply !== undefined) {
      const next = {
        key,
        role: "assistant" as const,
        text: event.reply,
        at: event.at,
        origin,
        streaming: false,
      };
      messages = messages.some((item) => item.key === key)
        ? messages.map((item) => (item.key === key ? next : item))
        : [...messages, next];
    } else if (event.type === "turn/failed" || event.type === "turn/interrupted") {
      messages = [
        ...messages.map((item) => (item.key === key ? { ...item, streaming: false } : item)),
        {
          key: event.turnId + ":" + event.seq,
          role: "system" as const,
          origin,
          at: event.at,
          text:
            event.type === "turn/failed"
              ? "原轮失败：" + (event.error ?? "原因未提供")
              : "原轮已中断",
          streaming: false,
        },
      ];
    }
    const terminal = ["turn/completed", "turn/failed", "turn/interrupted"].includes(event.type);
    if (terminal) this.#finishedTurns.add(event.turnId);
    const session =
      event.type === "turn/started"
        ? { ...this.#snapshot.session, busy: true, phase: "原轮工作中" }
        : terminal
          ? { ...this.#snapshot.session, busy: false, phase: null }
          : event.type === "tool/started" && this.#snapshot.session.busy
            ? {
                ...this.#snapshot.session,
                phase: "正在处理工具 " + (event.tool?.trim() || "未知"),
              }
            : event.type === "tool/completed" && this.#snapshot.session.busy
              ? { ...this.#snapshot.session, phase: "原轮工作中" }
              : this.#snapshot.session;
    this.patch({ messages, session });
    return event;
  }
  approval(client: BridgeClient, notice: ApprovalNotice, unconfirmed = false): void {
    if (client !== this.#client || !client.connected) return;
    const previous = this.#snapshot.approvals.find((item) => item.approvalId === notice.approvalId);
    if (previous !== undefined) return;
    this.patch({
      approvals: [
        ...this.#snapshot.approvals,
        {
          approvalId: notice.approvalId,
          tool: notice.tool,
          path: notice.path,
          preview: notice.preview ?? "原预览未提供",
          identity: notice.executionIdentity ?? null,
          phase: unconfirmed ? "unavailable" : "pending",
          error: unconfirmed ? "会话附着前收到，原会话归属未确认；不可在此批准或重发。" : null,
        },
      ],
    });
  }
  stop(): void {
    this.#active = false;
  }
}
