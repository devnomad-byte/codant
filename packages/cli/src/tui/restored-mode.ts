import { useRef, useState, type Dispatch, type RefObject, type SetStateAction } from "react";
import { constrainPermissionMode, type QueuedInputBody } from "@codant/api/session-queue-protocol";
import type { Composer } from "./composer.js";
import type { DaemonHook } from "./daemon-types.js";
import type { ImageDraft } from "./image-draft.js";
import type { InputQueueState } from "./input-queue-observer.js";
import type { RestoredQueueDraft } from "./queue-originals.js";
import type { QueueDelivery, QueueDraftSummary } from "./queue-submissions.js";

export function restoredDelivery(
  mode: QueueDelivery["mode"],
  target: QueueDraftSummary["target"],
  current: () => boolean,
): QueueDelivery {
  if (mode === "queue") return { mode, current };
  if (target === undefined) throw new Error("原发送目标未确认，原稿保留。");
  return { mode, target, current };
}

/** Show the draft's own limit; the live session and authorization can restrict it further. */
export function restoredCeilingHint(draft: RestoredQueueDraft, ascii = false): string {
  const original = draft.body.permissionCeiling,
    edit = draft.edit?.input.permissionCeiling;
  const ceiling = edit === undefined ? original : constrainPermissionMode(edit, original);
  return ascii ? `Draft limit ${ceiling ?? "unrecorded"}` : `草稿上限 ${ceiling ?? "未记录"}`;
}

/** Observer snapshots are advisory; admission still checks the exact original target. */
export function restoredTargetHint(
  draft: RestoredQueueDraft,
  state?: InputQueueState,
  ascii = false,
): string {
  if (draft.delivery.mode === "queue") return "";
  if (!draft.delivery.current()) return ascii ? " (original context expired)" : "（原现场失效）";
  if (draft.edit !== undefined) return ascii ? " (original target fixed)" : "（原队列项目标固定）";
  if (state?.phase !== "ready" || state.sessionId !== draft.sessionId || !state.activity)
    return ascii ? " (target state unconfirmed)" : "（原目标状态待确认）";
  const activity = state.activity.activity,
    target = draft.delivery.target,
    identity = activity?.identity;
  if (
    activity?.phase === "running" &&
    identity !== undefined &&
    (["sessionId", "taskId", "agentId", "generation"] as const).every(
      (key) => identity[key] === target[key],
    ) &&
    (draft.delivery.mode !== "steer" ||
      (activity.kind === "message" && state.activity.guidanceOpen))
  )
    return ascii
      ? " (target observed running, checked again at send)"
      : "（最近观察：原目标运行中，发送时仍需确认）";
  return ascii
    ? " (target changed or unavailable, send may wait or be refused)"
    : "（最近观察：原目标已变化或不可用，发送可能拒绝或暂停）";
}

/** Put the limit and delivery mode before long input IDs, so narrow terminals retain both. */
export function restoredLabel(
  draft: RestoredQueueDraft,
  state: InputQueueState | undefined,
  menuOpen: boolean,
  ascii = false,
): string {
  const mode = draft.delivery.mode;
  const divider = ascii ? " | " : " · ";
  const subject = draft.edit
    ? ascii
      ? "Editing"
      : "编辑"
    : draft.copied
      ? ascii
        ? "Copied draft"
        : "复制新稿"
      : ascii
        ? "Restored draft"
        : "恢复稿";
  const input = draft.edit
    ? `${divider}${draft.edit.input.inputId} r${draft.edit.input.revision}`
    : "";
  const intent = `${draft.body.intent ?? "message"}${draft.body.operation?.kind === "init" ? "/init" : ""}`;
  const target =
    draft.delivery.mode === "queue"
      ? ""
      : ` Task ${draft.delivery.target.taskId}${divider}${ascii ? "Agent " : "蚁 "}${draft.delivery.target.agentId}${divider}${ascii ? "Generation " : "世代"}${draft.delivery.target.generation}${restoredTargetHint(draft, state, ascii)}`;
  if (ascii) {
    const keys = menuOpen
      ? draft.edit
        ? "C copy as new | Esc cancel"
        : "1 queue | 2 stop then send | 3 guide | Esc cancel"
      : draft.edit
        ? "Ctrl+T copy as new | Ctrl+U refresh revision"
        : "Ctrl+T change send mode";
    return `${restoredCeilingHint(draft, true)} | ${subject}: ${mode}${input} | ${intent}${target} | Files ${draft.body.files?.length ?? 0}${draft.fileValidation ? " (checked at send)" : ""} | ${keys} | Ctrl+F remove file`;
  }
  const keys = menuOpen
    ? draft.edit
      ? "C复制普通新稿 Esc取消"
      : "1排队 2停止后发送 3指导 Esc取消"
    : draft.edit
      ? "Ctrl+T复制普通稿 Ctrl+U刷新版本"
      : "Ctrl+T切换发送方式";
  return `${restoredCeilingHint(draft)} · ${subject}·${mode}${input} · ${intent}${target} · 文件${draft.body.files?.length ?? 0}${draft.fileValidation ? "（发送前核对）" : ""} · ${keys} · Ctrl+F移除文件`;
}

/** Mode selection owns the live restored composer and never replaces its text or attachments. */
export function useRestoredQueueMode(options: {
  readonly restored: RestoredQueueDraft | undefined;
  readonly setRestored: Dispatch<SetStateAction<RestoredQueueDraft | undefined>>;
  readonly daemon: DaemonHook;
  readonly composerRef: RefObject<Composer>;
  readonly images: ImageDraft;
  readonly generation: RefObject<number>;
  readonly ordinaryMessage: () => void;
  readonly report: (text: string) => void;
}) {
  const {
    restored,
    setRestored,
    daemon,
    composerRef,
    images,
    generation,
    ordinaryMessage,
    report,
  } = options;
  const [open, setOpen] = useState(false);
  const openRef = useRef(false);
  const choice = useRef(0);
  const close = (): void => {
    choice.current++;
    openRef.current = false;
    setOpen(false);
  };
  const show = (): void => {
    if (!restored || restored.composer !== composerRef.current) return;
    choice.current++;
    ordinaryMessage();
    openRef.current = true;
    setOpen(true);
    if (restored.edit !== undefined) {
      report(
        "编辑原队列项的发送方式固定。按 C 将当前编辑稿复制为普通新稿，保留正文和附件；Esc 取消。原队列项不变，尚未发送。",
      );
      return;
    }
    report(
      "恢复稿发送方式：按 1 排队、2 停止所见任务后发送、3 指导所见任务；Esc 取消。正文与附件保留。",
    );
  };
  const choose = (mode: QueueDelivery["mode"]): void => {
    const original = restored;
    if (!open || !original || original.composer !== composerRef.current) return;
    if (original.edit !== undefined) {
      close();
      report("编辑稿的原模式固定，未更改。");
      return;
    }
    if (
      mode === "steer" &&
      (original.body.intent === "parallel" || original.body.operation !== undefined)
    ) {
      report("指导只能用于普通消息；并行或初始化原意图保留，请选择其他发送方式或取消。");
      return;
    }
    const observer = daemon.inputQueue.capture(),
      composer = composerRef.current,
      text = composer.text,
      revision = generation.current,
      pictures = images.images,
      pictureGeneration = images.generation,
      selected = ++choice.current;
    const current = (): boolean =>
      selected === choice.current &&
      observer?.current === true &&
      observer.sessionId === original.sessionId &&
      observer.instanceId === original.instanceId &&
      original.current() &&
      composerRef.current === composer &&
      composer.text === text &&
      generation.current === revision &&
      images.images === pictures &&
      images.generation === pictureGeneration &&
      !images.capturing;
    if (!current() || observer === undefined) {
      close();
      report("原会话、工作区或草稿已变化；发送方式未更改。");
      return;
    }
    const apply = (target?: QueueDraftSummary["target"]): void => {
      if (!current()) {
        if (selected === choice.current) {
          close();
          report("目标确认期间现场或草稿已变化；发送方式未更改。");
        }
        return;
      }
      const owner = () => original.current() && observer.current;
      const delivery = restoredDelivery(mode, target, owner);
      setRestored((value) => (value === original ? { ...value, delivery } : value));
      close();
      report(
        mode === "queue"
          ? "恢复稿已明确改为普通排队；原意图、操作与权限上限保留，尚未发送。"
          : `恢复稿已明确选择${mode === "steer" ? "指导" : "停止后发送"}：任务 ${target?.taskId} · 码蚁 ${target?.agentId} · 世代 ${target?.generation}；尚未发送。`,
      );
    };
    if (mode === "queue") {
      apply();
      return;
    }
    void observer.pair.client
      .activity(observer.sessionId)
      .then((value) => {
        if (!current()) {
          apply();
          return;
        }
        const activity = value.activity;
        if (
          activity?.identity === undefined ||
          activity.phase !== "running" ||
          (mode === "steer" && (activity.kind !== "message" || !value.guidanceOpen))
        )
          throw new Error(value.reason ?? "当前活动不能接收所选方式，原模式保留。");
        apply(Object.freeze({ ...activity.identity }));
      })
      .catch((error: unknown) => {
        if (selected === choice.current)
          report(error instanceof Error ? error.message : "活动读取未确认，原模式保留。");
      });
  };
  const copyEdit = (): void => {
    const original = restored,
      composer = composerRef.current,
      observer = daemon.inputQueue.capture();
    if (!open || original?.edit === undefined || original.composer !== composer) {
      report("当前没有可复制的编辑稿；正文和附件未改变。");
      return;
    }
    const root = original.workspaceRoot;
    const current = (): boolean =>
      root !== undefined &&
      daemon.workspaceRoot?.() === root &&
      original.current() &&
      observer?.current === true &&
      observer.sessionId === original.sessionId &&
      observer.instanceId === original.instanceId;
    if (root === undefined || !current() || images.capturing) {
      report("原会话或工作区未确认，或图片仍在采集；编辑稿保留，未复制。");
      return;
    }
    const text = composer.text,
      revision = generation.current,
      pictures = images.images,
      pictureGeneration = images.generation;
    const body: QueuedInputBody = {
      text,
      intent: "message",
      permissionCeiling: constrainPermissionMode(
        original.edit.input.permissionCeiling,
        original.body.permissionCeiling,
      ),
      ...(pictures.length === 0
        ? {}
        : {
            images: pictures.map(({ mime, dataB64, detail }) => ({
              mime,
              dataB64,
              ...(detail === undefined ? {} : { detail }),
            })),
          }),
      ...(original.body.files === undefined ? {} : { files: original.body.files }),
    };
    if (
      !current() ||
      composerRef.current !== composer ||
      composer.text !== text ||
      generation.current !== revision ||
      images.images !== pictures ||
      images.generation !== pictureGeneration ||
      images.capturing
    ) {
      report("复制确认期间原现场或草稿已变化；编辑稿保留，未复制。");
      return;
    }
    generation.current += 1;
    setRestored((value) =>
      value === original
        ? {
            composer,
            body,
            delivery: restoredDelivery("queue", undefined, current),
            copied: true,
            ...(original.fileValidation === undefined
              ? {}
              : { fileValidation: original.fileValidation }),
            workspaceRoot: root,
            sessionId: original.sessionId,
            instanceId: original.instanceId,
            current,
          }
        : value,
    );
    close();
    report(
      "当前编辑稿已复制为普通新稿，尚未发送；原队列项未修改。下次发送使用新身份，实际权限仍受当前会话和授权约束。",
    );
  };
  return {
    open,
    isOpen: () => openRef.current,
    show,
    close,
    choose,
    copyEdit,
    blockCommand: (text: string): boolean => {
      if (
        !restored ||
        restored.composer !== composerRef.current ||
        !/^\s*\/queue\s+mode(?:\s|$)/u.test(text)
      )
        return false;
      report("恢复稿请按 Ctrl+T 选择发送方式，原模式未更改；编辑原项不能改模式。");
      return true;
    },
  };
}
