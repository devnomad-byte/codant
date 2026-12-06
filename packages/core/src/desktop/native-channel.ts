import type { ChildProcessWithoutNullStreams } from "node:child_process";
import {
  DESKTOP_FRAME_BYTES,
  desktopActionRequestSchema,
  encodeDesktopActionRequest,
  parseDesktopActionReply,
} from "./action-protocol.js";
import type { DesktopActionReply, DesktopActionRequest } from "./action-protocol.js";
import {
  desktopControlInputSchema,
  desktopControlRequestSchema,
  desktopActionSettledSchema,
  desktopStopRequestSchema,
  desktopStoppedSchema,
} from "./control-schema.js";
import type {
  DesktopControlInput,
  DesktopControlReply,
  DesktopControlRequest,
} from "./control-schema.js";
import type { DesktopActionOutcome } from "./grant-schema.js";
import type { DesktopGrantResource } from "./grant.js";
import { DesktopNativeControls } from "./native-controls.js";

type Request = DesktopControlRequest | DesktopActionRequest;
type Reply = DesktopControlReply | DesktopActionReply;
export interface DesktopNativeActionOptions {
  readonly signal: AbortSignal;
  /** The original grant ticket supplies its final synchronous authority check. */
  dispatch(send: () => void): void;
  /** Actual late results still settle the original ticket after the caller was cancelled. */
  onOutcome(outcome: DesktopActionOutcome): void;
}
interface Pending {
  readonly request: Request;
  readonly resolve: (reply: Reply) => void;
  readonly reject: (error: Error) => void;
  readonly cleanup: () => void;
  readonly onOutcome: ((outcome: DesktopActionOutcome) => void) | undefined;
  started: boolean;
  written: boolean;
  recorded: boolean;
  userDone: boolean;
  settled: boolean | undefined;
  bytes: number;
  reply: Reply | undefined;
}
const CONTROL_BYTES = 64 * 1024;
const CLOSE_MS = 5000;
// Includes the native selection-only reconciliation window and the real EOF handshake.
const PORTAL_SELECTION_CLOSE_MS = 24000;

/** Original, verified helper only. This class neither launches a process nor grants OS access. */
export class DesktopNativeChannel implements DesktopGrantResource {
  #nextId = 0;
  #pending: Pending | undefined;
  #lastAction: { id: string; settled: boolean; reply?: DesktopActionReply } | undefined;
  #controls = new DesktopNativeControls();
  #tail: Buffer[] = [];
  #tailBytes = 0;
  #diagnosticBytes = 0;
  #writes = 0;
  #stopping = false;
  #broken = false;
  #physicalClosed = false;
  #stopRequest: { version: 1; id: number; kind: "stop"; throughId: number } | undefined;
  #stopWritten = false;
  #stopReply = false;
  #released = false;
  #ending = false;
  #ended = false;
  #failure: Error | undefined;
  #draining: Promise<void> | undefined;
  #wake = new Set<() => void>();
  #stopAt = 0;
  #closeMs = CLOSE_MS;
  #watchdog: ReturnType<typeof setTimeout> | undefined;
  #killed = false;

  constructor(
    private readonly child: ChildProcessWithoutNullStreams,
    private readonly wayland = false,
  ) {
    const failed = () => this.#fault(new Error("原宿主助手通信失败，结果或关闭未确认。"));
    for (const source of [child, child.stdin, child.stdout, child.stderr])
      source.on("error", failed);
    child.stdout.on("data", (bytes: Buffer) => this.#read(bytes));
    child.stderr.on("data", (bytes: Buffer) => {
      if (this.#diagnosticBytes > 4096) return;
      this.#diagnosticBytes += bytes.length;
      if (this.#diagnosticBytes > 4096)
        this.#fault(new Error("宿主助手诊断输出超过4KiB；正文未采用。"));
    });
    child.once("close", () => {
      this.#physicalClosed = true;
      clearTimeout(this.#watchdog);
      this.#reject(new Error("宿主助手已关闭；未确认的动作不能重放。"));
      this.#recordUnknown();
      this.#changed();
    });
  }

  control(input: DesktopControlInput, signal?: AbortSignal): Promise<DesktopControlReply> {
    try {
      const parsed = desktopControlInputSchema.parse(input);
      this.#available(signal);
      this.#controls.check(parsed);
      const request = desktopControlRequestSchema.parse({ ...parsed, version: 1, id: this.#id() });
      const bytes = Buffer.from(JSON.stringify(request) + "\n", "utf8");
      if (bytes.length > CONTROL_BYTES) throw new Error("宿主控制请求超过64KiB。");
      return this.#request(request, bytes, signal) as Promise<DesktopControlReply>;
    } catch (cause) {
      return Promise.reject(cause);
    }
  }

  action(
    input: Omit<DesktopActionRequest, "version" | "id">,
    options: DesktopNativeActionOptions,
  ): Promise<DesktopActionReply> {
    try {
      this.#available(options.signal);
      const request = desktopActionRequestSchema.parse({ ...input, version: 1, id: this.#id() });
      this.assertTarget(request.action.targetId, request.targetRevision);
      const bytes = encodeDesktopActionRequest(request);
      this.#lastAction = { id: request.actionId, settled: false };
      return this.#request(request, bytes, options.signal, options) as Promise<DesktopActionReply>;
    } catch (cause) {
      return Promise.reject(cause);
    }
  }

  /** Descriptive selected identity only; B must recheck the real OS object before the action. */
  assertTarget(id: string, revision: number): void {
    if (this.#stopping || this.#physicalClosed) throw new Error("原宿主目标正在关闭。");
    this.#controls.assertTarget(id, revision);
  }
  assertActionSettled(actionId: string): void {
    if (this.#lastAction?.id !== actionId || !this.#lastAction.settled)
      throw new Error("原宿主动作资源或自身输入释放尚未确认。");
  }
  get lastActionReply(): DesktopActionReply | undefined {
    return this.#lastAction?.reply;
  }
  get hasActiveWork(): boolean {
    return !(
      this.#physicalClosed &&
      this.#released &&
      this.#stopWritten &&
      this.#ended &&
      this.#writes === 0 &&
      this.#tailBytes === 0 &&
      !this.#broken
    );
  }

  #id(): number {
    if (this.#nextId >= Number.MAX_SAFE_INTEGER) throw new Error("宿主通道请求编号已耗尽。");
    return ++this.#nextId;
  }
  #available(signal?: AbortSignal): void {
    signal?.throwIfAborted();
    if (
      this.#stopping ||
      this.#physicalClosed ||
      this.#pending !== undefined ||
      this.#failure !== undefined
    )
      throw new Error("原宿主通道在途或关闭未确认，不能派发新请求。", { cause: this.#failure });
  }
  #request(
    request: Request,
    bytes: Uint8Array,
    signal: AbortSignal | undefined,
    options?: DesktopNativeActionOptions,
  ): Promise<Reply> {
    return new Promise<Reply>((resolve, reject) => {
      const cancel = () => {
        this.#reject(new Error("宿主调用已取消；迟到内容不交付。"));
        this.stop();
      };
      const timeout = "kind" in request && request.kind !== "targets" ? 120_000 : 30_000;
      const timer = setTimeout(() => {
        this.#reject(new Error("宿主调用超时；原动作结果未确认。"));
        this.stop();
      }, timeout);
      const pending: Pending = {
        request,
        resolve,
        reject,
        onOutcome: options?.onOutcome,
        cleanup: () => {
          clearTimeout(timer);
          signal?.removeEventListener("abort", cancel);
        },
        started: false,
        written: false,
        recorded: false,
        userDone: false,
        settled: undefined,
        bytes: 0,
        reply: undefined,
      };
      this.#pending = pending;
      signal?.addEventListener("abort", cancel, { once: true });
      if (signal?.aborted) {
        cancel();
        return;
      }
      let dispatching = true;
      const send = () => {
        if (!dispatching || pending.started || this.#stopping)
          throw new Error("原宿主请求已失效或重复派发。");
        if ("action" in request) this.#controls.authorize(request);
        pending.started = true;
        this.#write(bytes, (error) => {
          if (error) this.#fault(new Error("原宿主请求写入未确认。", { cause: error }));
          else {
            pending.written = true;
            this.#complete(pending);
          }
        });
      };
      try {
        if (options === undefined) send();
        else options.dispatch(send);
        if (!pending.started) throw new Error("宿主派发门未同步提交原请求。");
      } catch (cause) {
        if (!pending.started) {
          this.#record(pending, "rejected");
          const lastAction = this.#lastAction;
          if (
            lastAction !== undefined &&
            "actionId" in request &&
            lastAction.id === request.actionId
          )
            lastAction.settled = true;
        }
        this.#reject(new Error("宿主派发未确认。", { cause }));
        this.stop();
      } finally {
        dispatching = false;
      }
    });
  }
  #write(bytes: Uint8Array, done: (error?: Error | null) => void): void {
    const finish = this.#track(done);
    try {
      this.child.stdin.write(bytes, finish);
    } catch (cause) {
      finish(cause instanceof Error ? cause : new Error("宿主写入失败。"));
    }
  }
  #track(done: (error?: Error | null) => void): (error?: Error | null) => void {
    this.#writes++;
    let completed = false;
    return (error?: Error | null) => {
      if (completed) return;
      completed = true;
      this.#writes--;
      done(error);
      this.#maybeEnd();
      this.#changed();
    };
  }

  #read(chunk: Buffer): void {
    if (this.#broken) return;
    let at = 0;
    while (at < chunk.length) {
      const newline = chunk.indexOf(10, at);
      const end = newline < 0 ? chunk.length : newline;
      const size = end - at;
      const pending = this.#pending;
      const limit =
        pending !== undefined && "action" in pending.request
          ? DESKTOP_FRAME_BYTES + 4096
          : CONTROL_BYTES;
      if (pending !== undefined) pending.bytes += size + Number(newline >= 0);
      if (
        this.#tailBytes + size > limit ||
        (pending?.bytes ?? 0) > limit ||
        this.#tail.length >= 4096
      ) {
        this.#fault(new Error("宿主回执累计字节超过预算。"));
        return;
      }
      if (size > 0) {
        this.#tail.push(Buffer.from(chunk.subarray(at, end)));
        this.#tailBytes += size;
      }
      if (newline < 0) return;
      const bytes = Buffer.concat(this.#tail, this.#tailBytes);
      this.#tail = [];
      this.#tailBytes = 0;
      try {
        this.#frame(bytes);
      } catch (cause) {
        this.#fault(new Error("宿主回执无效；不采用正文。", { cause }));
        return;
      }
      at = end + 1;
    }
  }
  #frame(bytes: Buffer): void {
    const raw: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
    const kind = raw !== null && typeof raw === "object" && "kind" in raw ? raw.kind : undefined;
    if (kind === "stopped") {
      const reply = desktopStoppedSchema.parse(raw),
        stop = this.#stopRequest;
      if (
        stop === undefined ||
        this.#stopReply ||
        reply.id !== stop.id ||
        reply.throughId !== stop.throughId
      )
        throw new Error("停止回执不属于原助手请求。");
      this.#stopReply = true;
      this.#released = reply.inputsReleased && reply.resourcesClosed;
      this.#maybeEnd();
      this.#changed();
      return;
    }
    const pending = this.#pending;
    if (pending === undefined) throw new Error("未请求的宿主回执。");
    if (kind === "actionSettled") {
      const reply = desktopActionSettledSchema.parse(raw);
      if (
        !("action" in pending.request) ||
        pending.settled !== undefined ||
        reply.id !== pending.request.id ||
        reply.actionId !== pending.request.actionId
      )
        throw new Error("关闭回执不属于原动作。");
      pending.settled = reply.actionClosed && reply.inputsReleased;
      if (!pending.settled) {
        this.#reject(new Error("原宿主动作释放未确认。"));
        this.stop();
      }
    } else {
      if (pending.reply !== undefined) throw new Error("原宿主请求收到重复结果。");
      if ("action" in pending.request) {
        const reply = parseDesktopActionReply(bytes, pending.request);
        pending.reply = reply;
        if (this.#lastAction?.id === pending.request.actionId) this.#lastAction.reply = reply;
        this.#record(pending, reply.outcome);
        if (reply.outcome === "rejected" && reply.reason === "invalidTarget")
          this.#controls.invalidate(reply.targetId);
      } else {
        pending.reply = this.#controls.read(raw, pending.request);
      }
    }
    this.#complete(pending);
  }
  #record(pending: Pending, outcome: DesktopActionOutcome): void {
    if (!("action" in pending.request) || pending.recorded) return;
    pending.recorded = true;
    try {
      pending.onOutcome?.(outcome);
    } catch (cause) {
      this.#failure ??= new Error("原宿主结果记录失败。", { cause });
      this.#reject(this.#failure);
      this.stop();
    }
  }
  #recordUnknown(): void {
    const pending = this.#pending;
    if (pending !== undefined) this.#record(pending, pending.started ? "unknown" : "rejected");
  }
  #complete(pending: Pending): void {
    if (
      !pending.written ||
      pending.reply === undefined ||
      ("action" in pending.request && !pending.settled)
    )
      return;
    if ("action" in pending.request && this.#lastAction?.id === pending.request.actionId)
      this.#lastAction.settled = true;
    if (!this.#stopping && "kind" in pending.reply && "kind" in pending.request) {
      try {
        this.#controls.accept(pending.reply, pending.request);
      } catch (cause) {
        this.#fault(new Error("原宿主控制身份无效。", { cause }));
        return;
      }
    }
    pending.cleanup();
    this.#pending = undefined;
    if (!pending.userDone) {
      pending.userDone = true;
      if (this.#stopping) pending.reject(new Error("原宿主授权已停止；迟到内容不交付。"));
      else pending.resolve(pending.reply);
    }
    this.#changed();
  }
  #reject(error: Error): void {
    const pending = this.#pending;
    if (pending !== undefined && !pending.userDone) {
      pending.userDone = true;
      pending.cleanup();
      pending.reject(error);
    }
  }
  #fault(error: Error): void {
    this.#failure ??= error;
    this.#broken = true;
    this.limitCloseWait();
    this.#tail = [];
    this.#tailBytes = 0;
    this.#reject(error);
    this.stop();
  }

  /** Set before cancelling the original selection. Never rearm a Stop already sent. */
  retainPendingClipboardClose(): boolean {
    if (this.#stopping) return this.#closeMs === PORTAL_SELECTION_CLOSE_MS;
    const pending = this.#pending;
    const request = pending?.request;
    if (
      !this.wayland ||
      !pending?.written ||
      request === undefined ||
      !("kind" in request) ||
      request.id !== 1 ||
      request.kind !== "select" ||
      request.purpose !== "modelAccess" ||
      request.targetKind !== "clipboard"
    )
      return false;
    this.#closeMs = PORTAL_SELECTION_CLOSE_MS;
    return true;
  }

  limitCloseWait(): void {
    if (this.#closeMs === CLOSE_MS) return;
    this.#closeMs = CLOSE_MS;
    if (this.#stopping && !this.#physicalClosed) {
      clearTimeout(this.#watchdog);
      const remaining = CLOSE_MS - (performance.now() - this.#stopAt);
      this.#watchdog = setTimeout(() => this.#kill(), Math.max(0, remaining));
    }
    this.#changed();
  }

  stop(): void {
    if (!this.#stopping) {
      this.#stopAt = performance.now();
      if (!this.#physicalClosed) this.#watchdog = setTimeout(() => this.#kill(), this.#closeMs);
    }
    this.#stopping = true;
    this.#reject(new Error("原宿主授权正在关闭。"));
    if (this.#stopRequest !== undefined || this.#physicalClosed) return;
    const throughId = this.#nextId;
    const request = desktopStopRequestSchema.parse({
      version: 1,
      id: this.#id(),
      kind: "stop",
      throughId,
    });
    this.#stopRequest = request;
    this.#write(Buffer.from(JSON.stringify(request) + "\n"), (error) => {
      if (error) this.#failure ??= new Error("原助手停止请求写入未确认。", { cause: error });
      else this.#stopWritten = true;
    });
  }
  #maybeEnd(): void {
    if (
      !this.#stopReply ||
      !this.#stopWritten ||
      this.#writes !== 0 ||
      this.#ending ||
      this.#physicalClosed
    )
      return;
    this.#ending = true;
    const ended = this.#track((error) => {
      if (error) this.#failure ??= new Error("原助手输入流关闭未确认。", { cause: error });
      else this.#ended = true;
    });
    try {
      this.child.stdin.end(ended);
    } catch (cause) {
      ended(cause instanceof Error ? cause : new Error("原助手输入流关闭失败。"));
    }
  }
  #changed(): void {
    for (const wake of this.#wake) wake();
  }
  #kill(): void {
    if (this.#killed || this.#physicalClosed) return;
    this.#killed = true;
    try {
      this.child.kill("SIGKILL");
    } catch (cause) {
      this.#failure ??= new Error("原助手终止未确认。", { cause });
    }
  }
  #wait(extraMs: number): Promise<boolean> {
    if (this.#physicalClosed && this.#writes === 0) return Promise.resolve(true);
    return new Promise<boolean>((resolve) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const finish = (value: boolean) => {
        clearTimeout(timer);
        this.#wake.delete(check);
        resolve(value);
      };
      const check = () => {
        if (this.#physicalClosed && this.#writes === 0) {
          finish(true);
          return;
        }
        const remaining = this.#stopAt + this.#closeMs + extraMs - performance.now();
        if (remaining <= 0) {
          finish(false);
          return;
        }
        clearTimeout(timer);
        timer = setTimeout(check, remaining);
      };
      this.#wake.add(check);
      check();
    });
  }
  drain(): Promise<void> {
    this.stop();
    if (this.#draining !== undefined) return this.#draining;
    const drain = (async () => {
      if (!(await this.#wait(0))) {
        this.#kill();
        if (!(await this.#wait(CLOSE_MS)))
          throw new Error("原助手进程或写回调尚未关闭，原owner保留。", { cause: this.#failure });
      }
      this.#recordUnknown();
      this.assertSettled();
      if (this.#lastAction !== undefined) this.#lastAction.settled = true;
    })();
    this.#draining = drain;
    void drain.catch(() => {
      if (this.#draining === drain) this.#draining = undefined;
    });
    return drain;
  }
  assertSettled(): void {
    if (this.hasActiveWork)
      throw new Error("宿主原生资源或自有输入释放未确认；进程退出不能代替stopped回执。", {
        cause: this.#failure,
      });
  }
}
