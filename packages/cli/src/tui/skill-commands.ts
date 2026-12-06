import { useRef, type Dispatch, type RefObject, type SetStateAction } from "react";
import type { Composer } from "./composer.js";
import type { DaemonHook, SubmissionFeedback, UserInputIdentity } from "./daemon-types.js";
import type { useSkillPanel } from "./skill-panel.js";
import type { DraftImage } from "./image-draft.js";

type Image = DraftImage;
type Retained = {
  composer: Composer;
  text: string;
  images: Image[];
  owner: object;
  phase: SubmissionFeedback["phase"] | "preparing";
  submissionId?: string;
  instanceId?: string;
  sessionId?: string;
  isCurrent?: () => boolean;
};

/** Complete-word routing runs before Root's single-line command clearing. */
export function useSkillCommands(options: {
  daemon: DaemonHook;
  panel: ReturnType<typeof useSkillPanel>;
  composerRef: RefObject<Composer>;
  images: Image[];
  setImages: Dispatch<SetStateAction<Image[]>>;
  clearImages?: (images: readonly DraftImage[]) => void;
  capturing?: boolean;
  delivery?: Parameters<DaemonHook["submit"]>[7];
  draftGenerationRef?: RefObject<number>;
  newDraft?: () => void;
  addMessage: (
    text: string,
    kind?: "user",
    operationId?: string,
    identity?: UserInputIdentity,
  ) => void;
}): ((text: string) => boolean) & { hasPending(): boolean } {
  const retainedRef = useRef<Retained[]>([]);
  const { daemon, panel, composerRef, images, setImages, addMessage } = options;
  const command = (text: string): boolean => {
    const match = /^\s*(\/skills|\/skill)(?=\s|$)/u.exec(text);
    if (!match) return false;
    const rest = text.slice(match[0].length).replace(/^\s+/u, "");
    if (match[1] === "/skills") {
      if (rest.trim()) addMessage("用法：/skills（打开完整技能管理面板）；草稿及附件保留");
      else panel.openPanel();
      return true;
    }
    const nameMatch = /^([^\s]+)([\s\S]*)$/u.exec(rest);
    const name = nameMatch?.[1],
      tail = nameMatch?.[2] ?? "";
    if (
      !name ||
      !/^[a-z0-9]+(?:-[a-z0-9]+)*$/u.test(name) ||
      name.length > 64 ||
      ((name === "create" || name === "install") && !tail.trim())
    ) {
      addMessage(
        "用法：/skill <名字> [完整多行指令] · /skill create <名字/要求> · /skill install <来源>；草稿及附件保留",
      );
      return true;
    }
    const composer = composerRef.current,
      owner = daemon.skills.owner;
    const generation = options.draftGenerationRef?.current;
    retainedRef.current = retainedRef.current.filter(
      (record) => !["accepted", "refused"].includes(record.phase),
    );
    const retained = retainedRef.current.find(
      (record) =>
        record.composer === composer &&
        record.text === text &&
        record.images.length === images.length &&
        record.images.every((image, index) => image === images[index]),
    );
    if (
      retained &&
      retained.composer === composer &&
      retained.text === text &&
      retained.images.length === images.length &&
      retained.images.every((image, index) => image === images[index]) &&
      (retained.isCurrent ? retained.isCurrent() : retained.owner === owner) &&
      ["preparing", "sending", "unconfirmed"].includes(retained.phase)
    ) {
      addMessage(
        "原技能提交仍在确认，不再次发送。" +
          (retained.submissionId
            ? "\n提交：" +
              retained.submissionId +
              "\n补查：/ants --submission " +
              retained.submissionId
            : "请等待原会话确认"),
      );
      return true;
    }
    const routed =
      name === "create"
        ? "$skill-creator" + tail
        : name === "install"
          ? "$skill-installer" + tail
          : "$" + name + tail;
    const retainedBytes = (record: Pick<Retained, "text" | "images">): number =>
      Buffer.byteLength(record.text, "utf8") +
      record.images.reduce(
        (bytes, image) =>
          bytes +
          Buffer.byteLength(image.dataB64, "utf8") +
          Buffer.byteLength(image.mime + image.label, "utf8"),
        0,
      );
    if (
      retainedRef.current.length >= 32 ||
      retainedRef.current.reduce((bytes, record) => bytes + retainedBytes(record), 0) +
        retainedBytes({ text, images }) >
        64 * 1024 * 1024
    ) {
      addMessage(
        "技能待确认草稿记录已达本地容量，内容未发送；原稿及附件保留，请先查询原ID并确认结果",
      );
      return true;
    }
    const record: Retained = { composer, text, images: [...images], owner, phase: "preparing" };
    if (options.capturing) {
      addMessage("图片仍在采集，请完成后再发送技能，原稿保留。");
      return true;
    }
    let reserved: Parameters<DaemonHook["submit"]>[9];
    try {
      reserved = daemon.computer.submission(composer, false, options.delivery?.mode ?? "queue");
    } catch (error) {
      addMessage(error instanceof Error ? error.message : "宿主授权未确认，原稿保留。");
      return true;
    }
    retainedRef.current.push(record);
    let handedOff = false;
    let detached = false;
    const detach = (): void => {
      if (detached) return;
      detached = true;
      daemon.computer.handedOff(composer, reserved);
      if (
        composerRef.current === composer &&
        composer.text === text &&
        options.draftGenerationRef?.current === generation
      ) {
        composer.clear();
        if (options.draftGenerationRef) options.draftGenerationRef.current += 1;
      }
      if (options.clearImages) options.clearImages(record.images);
      else setImages((current) => current.filter((image) => !record.images.includes(image)));
    };
    void daemon.submitSkill(
      routed,
      images.length
        ? images.map(({ mime, dataB64, detail }) => ({
            mime,
            dataB64,
            ...(detail === undefined ? {} : { detail }),
          }))
        : undefined,
      (feedback) => {
        if (feedback.isCurrent) record.isCurrent = feedback.isCurrent;
        if (record.isCurrent && !record.isCurrent()) return;
        record.phase = feedback.phase;
        if (feedback.submissionId) record.submissionId = feedback.submissionId;
        if (feedback.instanceId) record.instanceId = feedback.instanceId;
        if (feedback.sessionId) record.sessionId = feedback.sessionId;
        if (
          (feedback.phase === "saving" || feedback.phase === "saved") &&
          feedback.operationId !== undefined
        ) {
          retainedRef.current = retainedRef.current.filter((item) => item !== record);
          if (!detached) {
            detach();
            options.newDraft?.();
          }
        }
        if ((feedback.phase === "queued" || feedback.phase === "accepted") && !handedOff) {
          handedOff = true;
          addMessage(
            routed,
            "user",
            feedback.operationId,
            record.instanceId && record.sessionId && record.submissionId
              ? {
                  instanceId: record.instanceId,
                  sessionId: record.sessionId,
                  submissionId: record.submissionId,
                }
              : undefined,
          );
          detach();
        }
        if (feedback.phase === "refused")
          addMessage((feedback.reason ?? "技能内容未发送") + "；原稿及附件保留");
        else if (feedback.phase === "sending" && feedback.reason) addMessage(feedback.reason);
        else if (feedback.phase === "unconfirmed" && feedback.operationId === undefined)
          addMessage(
            (feedback.reason ?? "技能提交结果未确认") +
              (feedback.submissionId
                ? "\n按原ID查询：/ants --submission " + feedback.submissionId
                : ""),
          );
      },
      options.delivery,
      reserved,
    );
    return true;
  };
  return Object.assign(command, {
    hasPending: () =>
      retainedRef.current.some((record) => !["accepted", "refused"].includes(record.phase)),
  });
}
