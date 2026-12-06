import { randomUUID } from "node:crypto";
import type { PanelDraftController } from "./panel-draft-controller.js";
import type { PanelCapture, PanelScene } from "./panel-scene.js";
import type { PanelDraft, PanelSnapshot } from "./panel-types.js";

interface Proof {
  readonly token: string;
  readonly dataDirectory: string;
  readonly instanceId: string;
  readonly sessionId: string;
  readonly cwd: string;
  readonly workspace: string;
}

/** Volatile, host-issued proofs for drafts whose original session may have no history file. */
export class PanelLocalDrafts {
  readonly #proofs = new Map<string, Proof>();
  #preview: string | undefined;
  constructor(
    private readonly scene: PanelScene,
    private readonly drafts: PanelDraftController,
    private readonly workspaceCurrent: (path: string) => boolean,
    private readonly attached: (owner: PanelCapture) => boolean,
  ) {}
  remember(owner: PanelCapture): void {
    const instanceId = owner.client.negotiated?.instanceId;
    if (
      !this.scene.current(owner) ||
      owner.sessionId === null ||
      owner.cwd.length === 0 ||
      instanceId === undefined
    )
      return;
    const key = JSON.stringify([owner.client.dataDirectory, instanceId, owner.sessionId]);
    const old = this.#proofs.get(key);
    if (old?.instanceId === instanceId && old.cwd === owner.cwd) return;
    this.#proofs.set(key, {
      token: randomUUID(),
      dataDirectory: owner.client.dataDirectory,
      instanceId,
      sessionId: owner.sessionId,
      cwd: owner.cwd,
      workspace: this.scene.snapshot.workspace.label,
    });
  }
  #find(token: string): Proof | undefined {
    return [...this.#proofs.values()].find((proof) => proof.token === token);
  }
  #draft(proof: Proof) {
    return this.drafts.savedDraft(proof.dataDirectory, proof.instanceId, proof.sessionId);
  }
  snapshot(): Pick<PanelSnapshot, "localDraftSessions" | "localDraftPreview"> {
    const client = this.scene.client;
    if (client === undefined) return { localDraftSessions: [], localDraftPreview: null };
    let owner: PanelCapture | undefined;
    if (client.connected) owner = this.scene.capture(false);
    const entries: NonNullable<PanelSnapshot["localDraftSessions"]>[number][] = [];
    for (const proof of this.#proofs.values()) {
      if (proof.dataDirectory !== client.dataDirectory) continue;
      const draft = this.#draft(proof);
      if (draft === undefined) continue;
      entries.push({
        token: proof.token,
        sessionId: proof.sessionId,
        workspace: proof.workspace,
        imageCount: draft.images.length,
        fileCount: draft.files.length,
        editing: draft.editing !== undefined,
        copyable:
          owner !== undefined &&
          this.attached(owner) &&
          owner.cwd === proof.cwd &&
          this.workspaceCurrent(proof.cwd) &&
          this.drafts.canDetachSaved(proof.dataDirectory, proof.instanceId, proof.sessionId, owner),
        attachable:
          owner !== undefined &&
          owner.cwd === proof.cwd &&
          this.workspaceCurrent(proof.cwd) &&
          client.negotiated?.instanceId === proof.instanceId &&
          !this.drafts.hasPendingDraftSave &&
          draft.saving !== true,
      });
    }
    const proof = this.#preview === undefined ? undefined : this.#find(this.#preview);
    const draft = proof?.dataDirectory === client.dataDirectory ? this.#draft(proof) : undefined;
    return {
      localDraftSessions: entries,
      localDraftPreview: proof !== undefined && draft !== undefined ? { token: proof.token, draft } : null,
    };
  }
  show(token: string): void {
    const proof = this.#find(token);
    if (
      proof === undefined ||
      proof.dataDirectory !== this.scene.client?.dataDirectory ||
      this.#draft(proof) === undefined
    )
      throw new Error("本窗口原稿不属于当前数据根或已变化。");
    this.#preview = token;
    this.scene.patch({});
  }
  hide(): void {
    this.#preview = undefined;
    this.scene.patch({});
  }
  copy(token: string, owner: PanelCapture, submissionId: string, revision: number): void {
    const proof = this.#find(token);
    if (
      proof === undefined ||
      !this.attached(owner) ||
      !this.scene.current(owner) ||
      this.scene.snapshot.draft.submissionId !== submissionId ||
      this.scene.snapshot.draft.revision !== revision ||
      proof.dataDirectory !== owner.client.dataDirectory ||
      proof.cwd !== owner.cwd ||
      !this.workspaceCurrent(proof.cwd)
    )
      throw new Error("原稿与当前工作区或附着会话不匹配；原稿保留。");
    this.drafts.detachSaved(proof.dataDirectory, proof.instanceId, proof.sessionId, owner);
    this.#preview = undefined;
    this.scene.patch({});
  }
  authorize(token: string, owner: PanelCapture, expected?: PanelDraft): { sessionId: string; draft: PanelDraft } {
    const proof = this.#find(token);
    const draft = proof === undefined ? undefined : this.#draft(proof);
    if (
      proof === undefined ||
      draft === undefined ||
      !this.scene.current(owner) ||
      proof.dataDirectory !== owner.client.dataDirectory ||
      proof.instanceId !== owner.client.negotiated?.instanceId ||
      proof.cwd !== owner.cwd ||
      !this.workspaceCurrent(proof.cwd) ||
      owner.client.negotiated?.supportsAttachment !== true ||
      this.drafts.hasPendingDraftSave ||
      draft.saving === true ||
      (expected !== undefined && draft !== expected)
    )
      throw new Error("原会话的实例、工作区或原稿尚未确认；本窗口原稿保留，请先查看并保存。");
    return { sessionId: proof.sessionId, draft };
  }
}
