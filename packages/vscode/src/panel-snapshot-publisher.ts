import type { PanelSnapshot } from "./panel-types.js";

/** Only the original webview owns its postMessage receipt. */
export interface SnapshotView {
  readonly visible: boolean;
  readonly webview: {
    postMessage(snapshot: PanelSnapshot): PromiseLike<boolean>;
  };
}

interface ViewState {
  readonly view: SnapshotView;
  generation: number;
  wake: number;
  inFlight: boolean;
  blocked: boolean;
  pending: PanelSnapshot | undefined;
}

/** Publish complete host snapshots with one physical send per original view. */
export class PanelSnapshotPublisher {
  readonly #views = new WeakMap<SnapshotView, ViewState>();
  #current: ViewState | undefined;

  attach(view: SnapshotView): void {
    if (this.#current !== undefined) this.detach(this.#current.view);
    let state = this.#views.get(view);
    if (state === undefined) {
      state = { view, generation: 0, wake: 0, inFlight: false, blocked: false, pending: undefined };
      this.#views.set(view, state);
    }
    state.generation++;
    state.wake = 0;
    state.blocked = false;
    state.pending = undefined;
    this.#current = state;
  }

  detach(view: SnapshotView): void {
    const state = this.#current;
    if (state?.view !== view) return;
    state.generation++;
    state.pending = undefined;
    state.blocked = false;
    this.#current = undefined;
  }

  publish(snapshot: PanelSnapshot): void {
    const state = this.#current;
    if (state === undefined) return;
    state.pending = snapshot;
    this.#send(state);
  }

  /** Arm a page-ready retry before the host publishes its latest snapshot. */
  ready(view: SnapshotView): void {
    const state = this.#current;
    if (state?.view !== view) return;
    state.wake++;
    state.blocked = false;
  }

  /** A visible page retries the current host state, even after an earlier false receipt. */
  resume(view: SnapshotView, snapshot: PanelSnapshot): void {
    const state = this.#current;
    if (state?.view !== view) return;
    state.pending = snapshot;
    this.ready(view);
    this.#send(state);
  }

  #send(state: ViewState): void {
    if (
      this.#current !== state ||
      state.inFlight ||
      state.blocked ||
      state.pending === undefined ||
      !state.view.visible
    )
      return;
    const snapshot = state.pending;
    const generation = state.generation;
    const wake = state.wake;
    state.pending = undefined;
    state.inFlight = true;
    let receipt: PromiseLike<boolean>;
    try {
      receipt = state.view.webview.postMessage(snapshot);
    } catch {
      receipt = Promise.resolve(false);
    }
    void Promise.resolve(receipt).then(
      (accepted) => this.#settled(state, generation, wake, snapshot, accepted === true),
      () => this.#settled(state, generation, wake, snapshot, false),
    );
  }

  #settled(
    state: ViewState,
    generation: number,
    wake: number,
    snapshot: PanelSnapshot,
    accepted: boolean,
  ): void {
    state.inFlight = false;
    if (this.#current !== state) return;
    if (state.generation !== generation) {
      // The same view object was attached again; release only the old physical send slot.
      this.#send(state);
      return;
    }
    if (!accepted) {
      state.pending ??= snapshot;
      // A ready/visible event during the original send permits one new attempt.
      state.blocked = state.wake === wake;
    }
    this.#send(state);
  }
}
