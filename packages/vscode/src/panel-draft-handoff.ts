import { randomUUID } from "node:crypto";
import type { InputImage } from "@codant/api/image-input-protocol";
import { newDraft } from "./panel-scene.js";
import type { PanelCapture, PanelScene } from "./panel-scene.js";
import type { PanelDraft } from "./panel-types.js";
import { mergeLocalInput } from "./panel-input-messages.js";

export interface DraftImage {
  readonly id: string;
  readonly label: string;
  readonly image: InputImage;
}
export interface SavedDraft {
  readonly draft: PanelDraft;
  readonly images: readonly DraftImage[];
}

/** Transfer only the original editor after its durable save; a timeout never starts an upload. */
export function handoffQueuedDraft(input: {
  readonly scene: PanelScene;
  readonly owner: PanelCapture;
  readonly original: PanelDraft;
  readonly operation: "message" | "init";
  readonly dataDirectory: string;
  readonly instanceId: string | undefined;
  readonly accepted: { readonly ready: Promise<void>; readonly handoff: (send: boolean) => void };
  readonly pending: Set<string>;
  readonly saved: Map<string, SavedDraft>;
  readonly savedKey: string;
  readonly stopped: () => boolean;
  readonly clearImages: () => void;
  readonly remember: () => void;
  readonly transferred: (submissionId: string) => void;
}): void {
  const { scene, owner, original, accepted } = input;
  const { submissionId, revision } = original;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const wait = Promise.race([
    accepted.ready,
    new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error("本地保稿等待超时。")), 30_000);
    }),
  ]);
  void wait.then(
    () => {
      if (timer !== undefined) clearTimeout(timer);
      input.pending.delete(submissionId);
      if (input.stopped()) {
        accepted.handoff(false);
        return;
      }
      const visible =
        scene.current(owner) &&
        scene.client?.dataDirectory === input.dataDirectory &&
        input.instanceId !== undefined &&
        (scene.client?.negotiated?.instanceId === input.instanceId ||
          (scene.client === owner.client && !owner.client.connected)) &&
        scene.snapshot.sessionId === owner.sessionId &&
        scene.snapshot.draft.submissionId === submissionId &&
        scene.snapshot.draft.revision === revision;
      if (visible) {
        input.clearImages();
        scene.patch({
          draft: newDraft(),
          messages: mergeLocalInput(scene.snapshot.messages, {
            key: "queued-user:" + submissionId,
            role: "user",
            text:
              input.operation === "init"
                ? "/init" + (original.text.length > 0 ? "\n" + original.text : "")
                : original.text,
            at: null,
            origin: null,
            streaming: false,
            ...(input.instanceId === undefined || owner.sessionId === null
              ? {}
              : {
                  input: {
                    instanceId: input.instanceId,
                    sessionId: owner.sessionId,
                    submissionId,
                    imageCount: original.images.length,
                    fileCount: original.files.length,
                    state: "local",
                    local: true,
                  },
                }),
          }),
        });
        input.remember();
        accepted.handoff(true);
      } else {
        const saved = input.saved.get(input.savedKey);
        if (saved?.draft.submissionId === submissionId && saved.draft.revision === revision) {
          const restored = {
            ...saved.draft,
            submissionId: randomUUID(),
            revision: revision + 1,
            saving: false,
            error: "原现场已变化；原稿已本地保存且未发送，请确认目标后明确发送。",
          };
          input.saved.set(input.savedKey, { ...saved, draft: restored });
          if (
            scene.client === owner.client &&
            scene.snapshot.sessionId === owner.sessionId &&
            scene.snapshot.draft.submissionId === submissionId &&
            scene.snapshot.draft.revision === revision
          ) {
            scene.patch({ draft: restored });
            input.remember();
          }
        } else if (
          scene.client === owner.client &&
          scene.snapshot.sessionId === owner.sessionId &&
          scene.snapshot.draft.submissionId === submissionId &&
          scene.snapshot.draft.revision === revision
        ) {
          scene.patch({
            draft: {
              ...scene.snapshot.draft,
              submissionId: randomUUID(),
              revision: revision + 1,
              saving: false,
              error: "原桥已变化；原稿已本地保存且未发送，请确认目标后明确发送。",
            },
          });
          input.remember();
        }
        accepted.handoff(false);
      }
    },
    () => {
      if (timer !== undefined) clearTimeout(timer);
      input.pending.delete(submissionId);
      accepted.handoff(false);
      if (input.stopped()) return;
      const error =
        "本地保稿未确认，未发送；正文和附件仅保留在当前窗口内存，关闭 VS Code 可能丢失。请先手工保存正文和附件、检查数据目录权限与空间；若仍失败，保存内容后重启扩展。";
      const restore = (draft: PanelDraft): PanelDraft => ({
        ...draft,
        submissionId: randomUUID(),
        revision: draft.revision + 1,
        saving: false,
        error,
      });
      if (
        scene.client === owner.client &&
        scene.snapshot.sessionId === owner.sessionId &&
        scene.snapshot.draft.submissionId === submissionId &&
        scene.snapshot.draft.revision === revision
      ) {
        scene.patch({ draft: restore(scene.snapshot.draft) });
        input.remember();
        input.transferred(submissionId);
      } else {
        const saved = input.saved.get(input.savedKey);
        if (saved?.draft.submissionId === submissionId && saved.draft.revision === revision) {
          input.saved.set(input.savedKey, { ...saved, draft: restore(saved.draft) });
          input.transferred(submissionId);
        }
      }
    },
  );
}
