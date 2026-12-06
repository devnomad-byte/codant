import type { Dispatch, RefObject, SetStateAction } from "react";

import { parseTaskTarget } from "../task-target.js";
import { parseTaskHistoryArgs } from "../task-history-args.js";
import { parseTaskChangeArgs } from "../task-change-args.js";
import type { Composer } from "./composer.js";
import type { DaemonHook } from "./daemon-types.js";
import type { useSwarmPanel } from "./swarm-panel.js";
import type { DraftImage } from "./image-draft.js";

type AttachedImage = DraftImage;

/** Only /task preserves a multiline body before Root's existing single-line slash filter. */
export function runSchedulerCommand(options: {
  text: string;
  daemon: DaemonHook;
  panel: ReturnType<typeof useSwarmPanel>;
  composerRef: RefObject<Composer>;
  images: AttachedImage[];
  setImages: Dispatch<SetStateAction<AttachedImage[]>>;
  clearImages?: (images: readonly DraftImage[]) => void;
  capturing?: boolean;
  submitDraft?: (text: string, intent: "parallel") => void;
  addMessage: (text: string, kind?: "user") => void;
}): boolean {
  const { text, daemon, panel, composerRef, images, setImages, addMessage } = options;
  const trimmed = text.trim(),
    first = trimmed.split(/\s+/u, 1)[0];
  if (first === "/task") {
    const description = trimmed.slice("/task".length).trim(),
      composer = composerRef.current;
    if (description.length === 0) {
      addMessage("用法：/task <完整任务描述与验收要求>；可多行，后台调度须启用。");
      return true;
    }
    if (options.capturing) {
      addMessage("图片仍在采集，请完成后再发送任务，原稿保留。");
      return true;
    }
    if (options.submitDraft) {
      options.submitDraft(description, "parallel");
      return true;
    }
    void daemon.submitParallel(
      description,
      images.length === 0
        ? undefined
        : images.map(({ mime, dataB64, detail }) => ({
            mime,
            dataB64,
            ...(detail === undefined ? {} : { detail }),
          })),
      () => {
        addMessage(description, "user");
        if (composerRef.current === composer && composer.text === text) composer.clear();
        if (options.clearImages) options.clearImages(images);
        else setImages((current) => current.filter((image) => !images.includes(image)));
      },
    );
    return true;
  }
  if (first !== "/ants" || text.includes("\n")) return false;
  const args = trimmed.split(/\s+/u).slice(1);
  try {
    if (args.length === 0) panel.openPanel();
    else if (args[0] === "changes" || args[0] === "change")
      panel.openChanges(parseTaskChangeArgs(args));
    else if (args[0] === "history")
      panel.openHistory(parseTaskHistoryArgs(trimmed.replace(/^\/ants\s+history\s*/u, "")));
    else panel.openTask(parseTaskTarget(args));
    composerRef.current.clear();
  } catch (error) {
    addMessage(
      "任务查询未打开：" + (error instanceof Error ? error.message : "参数无效") + " 草稿已保留。",
    );
  }
  return true;
}
