import { desktopActionRequirement } from "./action-schema.js";
import type { DesktopActionRequest } from "./action-protocol.js";
import { desktopControlReplySchema } from "./control-schema.js";
import type {
  DesktopControlInput,
  DesktopControlReply,
  DesktopControlRequest,
} from "./control-schema.js";
import { desktopTargetSupports } from "./grant-schema.js";

type Selection = Extract<DesktopControlReply, { kind: "selected" }>;
type Confirmation = Extract<DesktopControlRequest, { kind: "confirm" }>;

/** Bounded descriptions/permits from THIS helper. The backend must also recheck OS identity. */
export class DesktopNativeControls {
  #selected = new Map<string, Selection>();
  #used = new Set<string>();
  #confirmed: Confirmation | undefined;

  check(input: DesktopControlInput): void {
    if (input.kind === "select") {
      if (this.#selected.size >= 5) throw new Error("原助手已持有5个选择目标；请先关闭原授权。");
      if (
        input.purpose === "attachment" &&
        !["window", "region", "display"].includes(input.targetKind)
      )
        throw new Error("主动截图只能选择窗口、区域或显示器。");
    }
    if (input.kind !== "confirm") return;
    if (this.#confirmed !== undefined) throw new Error("原助手已有确认授权，不能替换。");
    for (const selected of this.#selected.values())
      if (selected.selectionId === input.grantId) throw new Error("选择编号不能充当模型授权。");
    for (const target of input.targets) {
      const selected = this.#selected.get(target.id);
      if (
        selected?.purpose !== "modelAccess" ||
        JSON.stringify(selected.target) !== JSON.stringify(target)
      )
        throw new Error("确认目标不属于原模型访问选择。");
    }
    for (const permission of input.request.permissions) {
      const target = input.targets.find((item) => item.id === permission.targetId);
      if (target === undefined || !desktopTargetSupports(permission.capability, target))
        throw new Error("确认权限与原目标范围不匹配。");
    }
  }

  read(raw: unknown, request: DesktopControlRequest): DesktopControlReply {
    const reply = desktopControlReplySchema.parse(raw);
    if (reply.id !== request.id) throw new Error("控制回执编号错误。");
    if (
      reply.kind !== "rejected" &&
      !(
        (request.kind === "targets" &&
          reply.kind === "targets" &&
          reply.targets.every((target) => target.kind === request.targetKind)) ||
        (request.kind === "select" &&
          reply.kind === "selected" &&
          reply.purpose === request.purpose &&
          reply.target.kind === request.targetKind &&
          (request.targetId === undefined || reply.target.id === request.targetId)) ||
        (request.kind === "confirm" &&
          reply.kind === "confirmed" &&
          reply.grantId === request.grantId)
      )
    )
      throw new Error("控制回执类型、用途或目标不匹配。");
    return reply;
  }

  accept(reply: DesktopControlReply, request: DesktopControlRequest): void {
    if (reply.kind === "selected") {
      if (
        this.#selected.has(reply.target.id) ||
        [...this.#selected.values()].some((item) => item.selectionId === reply.selectionId)
      )
        throw new Error("原助手重复使用选择身份。");
      this.#selected.set(
        reply.target.id,
        Object.freeze({ ...reply, target: Object.freeze({ ...reply.target }) }),
      );
    } else if (reply.kind === "confirmed" && reply.approved && request.kind === "confirm") {
      this.check(request);
      this.#confirmed = request;
    }
  }

  assertTarget(id: string, revision: number): Selection {
    const selected = this.#selected.get(id);
    if (selected?.target.revision !== revision) throw new Error("原宿主目标不存在或已变化。");
    return selected;
  }
  invalidate(id: string): void {
    const selected = this.#selected.get(id);
    if (selected !== undefined) this.#used.delete(selected.selectionId);
    this.#selected.delete(id);
  }

  /** Consumed immediately before the original write; a failed send never replays a permit. */
  authorize(request: DesktopActionRequest): void {
    const selected = this.assertTarget(request.action.targetId, request.targetRevision);
    if (selected.purpose === "attachment") {
      if (
        request.grantId !== selected.selectionId ||
        request.action.kind !== "capture" ||
        this.#used.has(selected.selectionId)
      )
        throw new Error("主动截图许可只允许原目标的一次截图。");
      this.#used.add(selected.selectionId);
      return;
    }
    const grant = this.#confirmed;
    const requirement = desktopActionRequirement(request.action);
    if (
      grant?.grantId !== request.grantId ||
      !requirement.kinds.includes(selected.target.kind) ||
      !grant.request.permissions.some(
        (permission) =>
          permission.capability === requirement.capability &&
          permission.targetId === selected.target.id,
      )
    )
      throw new Error("原模型动作缺少已确认的目标授权。");
  }
}
