import { createFileSuggestionClient } from "@codant/api/file-suggestion-client";
import type { FileSuggestionClient } from "@codant/api/file-suggestion-client";
import type { PanelActionCommand } from "./panel-types.js";
import { emptyRead, failedRead } from "./panel-scene.js";
import type { PanelCapture, PanelScene } from "./panel-scene.js";
import type { PanelDraftController } from "./panel-draft-controller.js";

interface FileOwner {
  readonly owner: PanelCapture;
  readonly client: FileSuggestionClient;
  readonly submissionId: string;
  readonly revision: number;
  readonly query: string;
  cursor: string | undefined;
}
/** Only original daemon-issued paths, including its exclusions and partial-page reasons, are selectable. */
export class PanelFileController {
  #original: FileOwner | undefined;
  #pending = false;
  #failure: unknown;
  constructor(
    private readonly scene: PanelScene,
    private readonly drafts: PanelDraftController,
  ) {}
  get failureCause(): unknown {
    return this.#failure;
  }
  #current(value: FileOwner): boolean {
    const draft = this.scene.snapshot.draft;
    return (
      this.scene.current(value.owner) &&
      draft.submissionId === value.submissionId &&
      draft.revision === value.revision &&
      this.#original === value
    );
  }
  async query(
    command: Extract<PanelActionCommand, { command: "file.query" }>,
    more = false,
  ): Promise<void> {
    if (this.#pending) return;
    const owner = this.scene.capture(),
      draft = this.scene.snapshot.draft;
    if (
      owner.sessionId === null ||
      draft.submissionId !== command.submissionId ||
      draft.revision !== command.revision
    )
      throw new Error("原附件输入稿归属已变化。");
    let value = this.#original;
    if (!more) {
      value = {
        owner,
        submissionId: command.submissionId,
        revision: command.revision,
        query: command.query,
        cursor: undefined,
        client: createFileSuggestionClient({
          call: (method, params, timeout) => owner.client.call(method, params, timeout),
          isCurrent: () =>
            this.scene.current(owner) &&
            this.scene.snapshot.draft.submissionId === command.submissionId &&
            this.scene.snapshot.draft.revision === command.revision,
          supported: owner.client.negotiated?.supportsFileSuggestions === true,
        }),
      };
      this.#original = value;
    }
    if (value === undefined || !this.#current(value) || (more && value.cursor === undefined))
      return;
    const captured = value;
    this.#pending = true;
    this.scene.patch({
      suggestions: { ...this.scene.snapshot.suggestions, phase: "loading", error: null },
    });
    try {
      const response = await captured.client.query({
        sessionId: owner.sessionId,
        revision: captured.revision,
        query: captured.query,
        ...(more ? { cursor: captured.cursor } : {}),
      });
      if (!this.#current(captured)) return;
      const { nextCursor, ...page } = response;
      captured.cursor = nextCursor;
      this.scene.patch({
        suggestions: {
          phase: "available",
          more: nextCursor !== undefined,
          error: null,
          value: { query: captured.query, draftRevision: captured.revision, page },
        },
      });
    } catch (cause) {
      this.#failure = cause;
      if (this.#current(captured))
        this.scene.patch({
          suggestions: failedRead(
            this.scene.snapshot.suggestions,
            "原附件建议未确认，未使用宿主文件列表或猜测路径替代。",
          ),
        });
    } finally {
      this.#pending = false;
    }
  }
  more(submissionId: string, revision: number): Promise<void> {
    const value = this.#original;
    if (value === undefined || !this.#current(value)) throw new Error("原附件建议游标已失效。");
    return this.query({ command: "file.query", submissionId, revision, query: value.query }, true);
  }
  select(submissionId: string, revision: number, path: string): void {
    const value = this.#original,
      page = this.scene.snapshot.suggestions.value?.page;
    if (
      value === undefined ||
      !this.#current(value) ||
      value.submissionId !== submissionId ||
      value.revision !== revision ||
      !page?.items.some((item) => item.path === path && item.kind !== "directory")
    )
      throw new Error("附件路径不是同输入稿当前原建议页颁发的文件。");
    this.drafts.files(submissionId, revision, path);
    this.dismiss();
  }
  dismiss(): void {
    this.#original = undefined;
    this.scene.patch({ suggestions: emptyRead() });
  }
}
