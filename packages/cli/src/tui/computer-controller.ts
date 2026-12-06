import { randomUUID } from "node:crypto";
import type { DesktopClient } from "@codant/api/desktop-client";
import type { DesktopStatusResponse } from "@codant/api/desktop-protocol";
import {
  COMPUTER_HELP,
  COMPUTER_HELP_ASCII,
  computerStatusText,
  computerVisible,
  type ComputerCommand,
} from "../computer-command.js";

export interface ComputerOwner {
  readonly identity: object;
  readonly sessionId: string;
  readonly client: DesktopClient;
  current(): boolean;
}
/** Local ownership proof only; neither this function nor an authorization object enters the wire. */
export interface ReservedSubmission {
  readonly submissionId: string;
  current(): boolean;
}
export interface ComputerState {
  readonly phase: "idle" | "working" | "ready" | "unknown";
  readonly snapshot?: DesktopStatusResponse;
  readonly notice?: string;
  readonly scope?: "turn" | "session";
  readonly pendingSubmissionId?: string;
}
export class ComputerController {
  state: ComputerState = { phase: "idle" };
  #owner: ComputerOwner | undefined;
  #reservation: { draft: object; proof: ReservedSubmission } | undefined;
  #work: Promise<void> | undefined;
  #epoch = 0;
  #blocked = false;
  #acquired = false;
  #closing: Promise<void> | undefined;
  #unavailable: { identity: object; sessionId: string; notice: string } | undefined;
  constructor(
    private readonly changed: () => void,
    private readonly report: (text: string, asciiText?: string) => void,
  ) {}

  #reportStatus(value: DesktopStatusResponse): void {
    this.report(computerStatusText(value), computerStatusText(value, true));
  }

  #show(state: ComputerState): void {
    this.state = state;
    this.changed();
  }
  sync(identity: object | undefined, sessionId: string | undefined): void {
    if (this.#unavailable?.identity !== identity || this.#unavailable?.sessionId !== sessionId)
      this.#unavailable = undefined;
    if (
      this.#owner === undefined ||
      (this.#owner.identity === identity &&
        this.#owner.sessionId === sessionId &&
        this.#owner.current())
    )
      return;
    const hadAccess = this.state.phase !== "idle";
    this.#epoch++;
    this.#reservation = undefined;
    this.#blocked = false;
    this.#owner = undefined;
    this.#acquired = false;
    this.#show(
      hadAccess
        ? {
            phase: "unknown",
            notice: "原连接/会话已变化，授权不可沿用；原资源关闭尚未在此现场确认。",
          }
        : { phase: "idle" },
    );
  }
  receive(owner: ComputerOwner, value: DesktopStatusResponse): void {
    if (!owner.current() || value.sessionId !== owner.sessionId) return;
    if (
      this.#owner &&
      (this.#owner.identity !== owner.identity || this.#owner.sessionId !== owner.sessionId)
    )
      return;
    this.#unavailable = undefined;
    this.#owner = owner;
    if (value.accesses.some((entry) => entry.owned && entry.grant.state !== "closed"))
      this.#acquired = true;
    const closing = value.accesses.some((entry) => entry.grant.state === "closing");
    this.#show({ ...this.state, snapshot: value, phase: closing ? "unknown" : "ready" });
  }
  submission(draft: object, restored: boolean, mode: string): ReservedSubmission | undefined {
    if (this.#work || this.#blocked)
      throw new Error(
        "宿主授权尚未确认；请完成原确认，或 /computer revoke 后再决定发送。草稿保留。",
      );
    const pending = this.#reservation;
    if (!pending) return undefined;
    if (pending.draft !== draft || restored || mode === "steer")
      throw new Error(
        "本次宿主授权仅属于原待发草稿；恢复/编辑/指导其它任务不能沿用。请先撤权并重新明确授权。",
      );
    if (!pending.proof.current()) throw new Error("原宿主授权连接已变化，草稿未发送。");
    const live = this.state.snapshot?.accesses.some(
      (entry) =>
        entry.owned &&
        entry.grant.state === "active" &&
        (entry.grant.expiresAt ?? 0) * 1000 > Date.now(),
    );
    if (!live)
      throw new Error("待发宿主授权已失效或关闭；请 /computer allow 重新确认或 revoke 后发送。");
    return pending.proof;
  }
  unavailable(owner: ComputerOwner, error: unknown): void {
    if (!owner.current()) return;
    const notice = computerVisible(
      error instanceof Error ? error.message.slice(0, 512) : "宿主状态未确认",
    ).slice(0, 512);
    const previous = this.#unavailable;
    this.#unavailable = { identity: owner.identity, sessionId: owner.sessionId, notice };
    this.#show({
      ...this.state,
      phase: "unknown",
      notice,
    });
    if (
      previous?.identity !== owner.identity ||
      previous?.sessionId !== owner.sessionId ||
      previous?.notice !== notice
    )
      this.report("宿主状态未确认：" + notice);
  }
  handedOff(draft: object, proof: ReservedSubmission | undefined): void {
    if (proof && this.#reservation?.draft === draft && this.#reservation.proof === proof) {
      this.#reservation = undefined;
      const { pendingSubmissionId: _pending, ...state } = this.state;
      void _pending;
      this.#show({ ...state, notice: "原授权提交已转交；新草稿不继承 turn 权限。" });
    }
  }
  execute(
    command: ComputerCommand,
    draft: object,
    prepare: () => Promise<ComputerOwner>,
  ): Promise<void> {
    if (command.kind === "help") {
      this.report(COMPUTER_HELP, COMPUTER_HELP_ASCII);
      return Promise.resolve();
    }
    if (command.kind === "status" && (this.#work || this.#blocked))
      return this.#reportPendingStatus();
    if (this.#work && command.kind !== "stop" && command.kind !== "revoke") {
      this.report("原宿主请求仍在进行；可 /computer stop 撤权并等待关闭。");
      return Promise.resolve();
    }
    // Revoke may interrupt a pending native selection/confirmation, using its original owner.
    if (command.kind === "revoke" || command.kind === "stop")
      return this.#revoke(command.kind === "stop", prepare);
    const epoch = command.kind === "allow" ? ++this.#epoch : this.#epoch;
    let allowOwner: ComputerOwner | undefined;
    let grantRequested = false;
    const work = (async () => {
      const owner = await prepare();
      if (epoch !== this.#epoch || !owner.current())
        throw new Error("原宿主会话已变化，未执行请求。");
      this.#owner = owner;
      if (command.kind === "status") {
        const value = await owner.client.status({ sessionId: owner.sessionId });
        if (owner.current() && epoch === this.#epoch) {
          this.receive(owner, value);
          this.#reportStatus(value);
        }
        return;
      }
      allowOwner = owner;
      this.#blocked = true;
      const submissionId = randomUUID();
      const proof: ReservedSubmission = Object.freeze({
        submissionId,
        current: () => owner.current(),
      });
      this.#reservation = command.scope === "turn" ? { draft, proof } : undefined;
      this.#show({
        phase: "working",
        scope: command.scope,
        ...(command.scope === "turn" ? { pendingSubmissionId: submissionId } : {}),
        notice: "请在宿主助手选择目标并确认具体能力；尚未授予或发送任务。",
      });
      const permissions: Parameters<DesktopClient["grant"]>[0]["request"]["permissions"] = [];
      let clipboardTargetId: string | undefined;
      for (const choice of command.choices) {
        // Both clipboard capabilities refer to the same clipboard for this authorization.
        if (choice.targetKind === "clipboard" && clipboardTargetId !== undefined) {
          permissions.push({ capability: choice.capability, targetId: clipboardTargetId });
          continue;
        }
        this.#acquired = true;
        const value = await owner.client.targets({
          sessionId: owner.sessionId,
          operation: "select",
          targetKind: choice.targetKind,
        });
        if (!owner.current() || epoch !== this.#epoch) throw new Error("原选择已失效，未授权。");
        const target = value.targets[0];
        if (
          !value.selected ||
          value.targets.length !== 1 ||
          target === undefined ||
          target.kind !== choice.targetKind
        )
          throw new Error("目标选择取消或未明确返回原目标；未授权。");
        if (target.kind === "clipboard") clipboardTargetId = target.id;
        permissions.push({ capability: choice.capability, targetId: target.id });
      }
      grantRequested = true;
      const access = await owner.client.grant({
        sessionId: owner.sessionId,
        request:
          command.scope === "turn"
            ? { permissions, scope: "turn", submissionId, durationSeconds: command.seconds }
            : { permissions, scope: "session", durationSeconds: command.seconds },
      });
      if (!owner.current() || epoch !== this.#epoch)
        throw new Error("原授权现场已变化，迟到结果未采用。");
      if (!access.owned || access.grant.state !== "active")
        throw new Error("宿主未确认有效授权；请检查 status，不自动重试或发送。");
      this.#blocked = false;
      this.receive(owner, { sessionId: owner.sessionId, accesses: [access] });
      this.#show({
        ...this.state,
        notice:
          command.scope === "turn"
            ? "已确认，仅原待发草稿；输入任务后发送。"
            : "已确认，仅本连接会话及期限；不继承给子任务。",
      });
      this.#reportStatus({ sessionId: owner.sessionId, accesses: [access] });
    })()
      .catch(async (error: unknown) => {
        if (epoch !== this.#epoch) return;
        const notice = error instanceof Error ? error.message : "宿主操作未确认";
        if (allowOwner) {
          const snapshot = await this.#settleFailedAllow(allowOwner, epoch, grantRequested);
          if (epoch !== this.#epoch || !allowOwner.current()) return;
          if (snapshot) {
            this.#reservation = undefined;
            this.#blocked = false;
            const closing = snapshot.accesses.some((entry) => entry.grant.state === "closing");
            this.#show({
              snapshot,
              phase: closing ? "unknown" : "ready",
              notice: "草稿保留，可按普通任务发送。",
            });
            this.report(
              notice + " 草稿保留，可按普通任务发送。",
              "Host access request ended without a usable grant. The draft is kept and can be sent normally.",
            );
            this.#reportStatus(snapshot);
            return;
          }
        }
        this.#show({ ...this.state, phase: "unknown", notice });
        if (allowOwner)
          this.report(
            notice + " 宿主状态未确认。可用 /computer stop 撤权并等待原关闭回执。",
            "Host access is unconfirmed. Use /computer stop to revoke access and wait for the original closure result.",
          );
        else this.report(notice);
      })
      .finally(() => {
        if (this.#work === work) this.#work = undefined;
      });
    this.#work = work;
    return work;
  }
  async #settleFailedAllow(
    owner: ComputerOwner,
    epoch: number,
    grantRequested: boolean,
  ): Promise<DesktopStatusResponse | undefined> {
    const current = (): boolean => owner.current() && epoch === this.#epoch;
    if (!current()) return;
    const params = { sessionId: owner.sessionId };
    const status = async () => owner.client.status(params).catch(() => undefined);
    const valid = (
      snapshot: DesktopStatusResponse | undefined,
    ): snapshot is DesktopStatusResponse =>
      current() &&
      snapshot?.sessionId === owner.sessionId &&
      snapshot.accesses.every((entry) => entry.sessionId === owner.sessionId);
    const ownedUnsealed = (snapshot: DesktopStatusResponse) =>
      snapshot.accesses.filter(
        (entry) => entry.owned && entry.grant.state !== "closing" && entry.grant.state !== "closed",
      );
    const first = await status();
    if (!valid(first)) return;
    const unsealed = ownedUnsealed(first);
    if (unsealed.length === 0) return first;
    const [original] = unsealed;
    if (
      grantRequested ||
      unsealed.length !== 1 ||
      original?.grant.state !== "idle" ||
      original.grant.grantId !== null ||
      original.grant.permissions.length !== 0 ||
      original.grant.inFlight !== null
    )
      return;
    // The failed selection can leave its native helper alive. Stop only that owned access.
    const stopped = await owner.client
      .revoke({ ...params, accessId: original.accessId, waitForClose: true })
      .catch(() => undefined);
    const after = stopped ?? (current() ? await status() : undefined);
    if (valid(after) && ownedUnsealed(after).length === 0) return after;
  }
  async #reportPendingStatus(): Promise<void> {
    const owner = this.#owner;
    if (!owner?.current()) {
      this.report(
        "原宿主连接尚未确认；请等待当前准备完成后再查 /computer status。",
        "Host connection is unconfirmed. Wait for the current operation before running /computer status.",
      );
      return;
    }
    const epoch = this.#epoch;
    const value = await owner.client.status({ sessionId: owner.sessionId }).catch(() => undefined);
    if (
      epoch !== this.#epoch ||
      !owner.current() ||
      this.#owner?.identity !== owner.identity ||
      this.#owner.sessionId !== owner.sessionId
    )
      return;
    if (value?.sessionId === owner.sessionId) this.#reportStatus(value);
    else
      this.report(
        "暂时无法确认原宿主状态；可稍后再次查询 /computer status。",
        "Host access status is unconfirmed. Try /computer status again later.",
      );
  }
  async #revoke(waitForClose: boolean, prepare: () => Promise<ComputerOwner>): Promise<void> {
    const epoch = ++this.#epoch;
    this.#reservation = undefined;
    this.#blocked = true;
    let owner: ComputerOwner | undefined;
    try {
      owner = this.#owner ?? (await prepare());
      if (epoch !== this.#epoch) return;
      if (!owner.current()) throw new Error("原宿主会话已变化，未执行撤权。");
      this.#owner = owner;
      this.#show({ ...this.state, phase: "working", notice: "正在撤销准入；等待原宿主回执。" });
      const value = await owner.client.revoke({ sessionId: owner.sessionId, waitForClose });
      if (epoch !== this.#epoch) return;
      if (!owner.current() || value.sessionId !== owner.sessionId)
        throw new Error("撤权后原现场变化，关闭结果未确认。");
      this.#blocked = false;
      this.receive(owner, value);
      this.#show({
        ...this.state,
        notice: waitForClose ? "已读取原关闭结果。" : "已撤销准入；关闭中可用 stop 等待原资源。",
      });
      this.#reportStatus(value);
    } catch (error) {
      if (epoch !== this.#epoch) return;
      let notice = error instanceof Error ? error.message : "撤权/关闭未确认";
      if (waitForClose && owner?.current()) {
        const status = await owner.client
          .status({ sessionId: owner.sessionId })
          .catch(() => undefined);
        if (epoch !== this.#epoch || !owner.current()) return;
        if (
          status?.sessionId === owner.sessionId &&
          status.accesses.every(
            (entry) =>
              !entry.owned || entry.grant.state === "closing" || entry.grant.state === "closed",
          )
        ) {
          this.#blocked = false;
          this.receive(owner, status);
          notice += "。普通任务可以继续提交。若系统授权窗口仍打开，请在窗口中取消。";
        }
      }
      this.#show({ ...this.state, phase: "unknown", notice });
      this.report(notice);
    }
  }
  close(): Promise<void> {
    return (this.#closing ??= this.#close());
  }
  async #close(): Promise<void> {
    this.#epoch++;
    this.#reservation = undefined;
    this.#blocked = true;
    const owner = this.#owner;
    if (!owner || !this.#acquired) {
      await this.#work;
      return;
    }
    const snapshot = await owner.client.status({ sessionId: owner.sessionId });
    // Automatic exit owns only this connection's access, never another observer's grant.
    const own = snapshot.accesses.filter((entry) => entry.owned && entry.grant.state !== "closed");
    for (const access of own) {
      const result = await owner.client.revoke({
        sessionId: owner.sessionId,
        accessId: access.accessId,
        waitForClose: true,
      });
      if (
        result.accesses.some(
          (entry) => entry.accessId === access.accessId && entry.grant.state !== "closed",
        )
      )
        throw new Error("宿主资源关闭未确认；原连接仍负责撤权和排空。");
    }
    await this.#work;
  }
}
