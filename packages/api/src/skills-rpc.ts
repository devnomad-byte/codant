import { DAILY_PROTOCOL_VERSION } from "./daily-protocol.js";
import { HUNT_PROTOCOL_VERSION } from "./protocol.js";
import { NETWORK_PROTOCOL_VERSION } from "./network-protocol.js";
import { IMAGE_PROTOCOL_VERSION } from "./session-input-protocol.js";
import type { ScoutRuntimeLike } from "./connection-types.js";
import type { SkillListView } from "./scout-skills.js";
import { MAX_FRAME_BYTES } from "./framing.js";
import { SKILLS_PROTOCOL_VERSION, MCP_PROTOCOL_VERSION } from "./protocol-initialization.js";
import { EXEC_PROTOCOL_VERSION } from "./exec-protocol.js";
import {
  skillsCatalogParamsSchema,
  skillsListParamsSchema,
  skillsListResponseSchema,
  skillsSetParamsSchema,
  skillsToggleParamsSchema,
} from "./skills-protocol.js";

interface SkillRequestDependencies {
  readonly runtime: ScoutRuntimeLike | undefined;
  readonly protocolVersion: string;
  run(operation: () => Promise<void>, onFailure: (error: unknown) => void): void;
  send(value: unknown, onComplete?: (error?: Error | null) => void): boolean;
  fail(id: string | null, code: number, message: string): void;
  failOperation(id: string, error: unknown): void;
}

/** Legacy selection belongs to this transport; business work retains its daemon owner. */
export class SkillRequests {
  #selection = 0;
  #legacy: { workspaceRoot: string; view: SkillListView } | undefined;
  #disposed = false;
  constructor(private readonly deps: SkillRequestDependencies) {}

  get supported(): boolean {
    const runtime = this.deps.runtime;
    return (
      runtime?.listSkillsView !== undefined &&
      runtime.catalogSkills !== undefined &&
      runtime.setSkill !== undefined
    );
  }

  dispose(): void {
    this.#disposed = true;
    this.#legacy = undefined;
    this.#selection++;
  }

  #respond(id: string, result: unknown, onComplete?: (error?: Error | null) => void): boolean {
    const frame = { jsonrpc: "2.0", id, result };
    if (Buffer.byteLength(JSON.stringify(frame) + "\n") > MAX_FRAME_BYTES)
      throw new Error("技能响应超过传输预算，请刷新或升级客户端");
    return this.deps.send(frame, onComplete);
  }

  handle(id: string, method: string, params: unknown): boolean {
    if (!["skills/list", "skills/toggle", "skills/catalog", "skills/set"].includes(method))
      return false;
    if (Buffer.byteLength(JSON.stringify(id)) > 1024) {
      const message = "Skill request id exceeds 1KiB JSON encoding";
      const frame = { jsonrpc: "2.0", id, error: { code: -32602, message } };
      this.deps.fail(
        Buffer.byteLength(JSON.stringify(frame) + "\n") <= MAX_FRAME_BYTES ? id : null,
        -32602,
        message,
      );
      return true;
    }
    const runtime = this.deps.runtime;
    const listSkillsView = runtime?.listSkillsView,
      catalogSkills = runtime?.catalogSkills,
      setSkill = runtime?.setSkill;
    if (
      runtime === undefined ||
      listSkillsView === undefined ||
      catalogSkills === undefined ||
      setSkill === undefined ||
      this.#disposed ||
      ((method === "skills/catalog" || method === "skills/set") &&
        ![
          SKILLS_PROTOCOL_VERSION,
          MCP_PROTOCOL_VERSION,
          EXEC_PROTOCOL_VERSION,
          IMAGE_PROTOCOL_VERSION,
          NETWORK_PROTOCOL_VERSION,
          HUNT_PROTOCOL_VERSION,
          DAILY_PROTOCOL_VERSION,
        ].includes(this.deps.protocolVersion))
    ) {
      this.deps.fail(id, -32601, "技能目录与受控启停需要已装配的协议0.7，请升级 daemon/client");
      return true;
    }
    let operation: () => Promise<void>;
    if (method === "skills/list") {
      const parsed = skillsListParamsSchema.safeParse(params);
      if (!parsed.success) {
        this.deps.fail(id, -32602, "Invalid params");
        return true;
      }
      const selection = ++this.#selection;
      this.#legacy = undefined;
      operation = async () => {
        const view = await listSkillsView.call(runtime, parsed.data.workspaceRoot);
        this.#respond(id, skillsListResponseSchema.parse({ skills: view.skills }), (error) => {
          if (!error && selection === this.#selection && !this.#disposed)
            this.#legacy = { workspaceRoot: parsed.data.workspaceRoot, view };
        });
      };
    } else if (method === "skills/toggle") {
      const parsed = skillsToggleParamsSchema.safeParse(params);
      if (!parsed.success) {
        this.deps.fail(id, -32602, "Invalid params");
        return true;
      }
      const legacy = this.#legacy;
      const winner = legacy?.view.winners.find((item) => item.name === parsed.data.name);
      this.#legacy = undefined;
      this.#selection++;
      operation = async () => {
        if (legacy === undefined || winner === undefined) {
          this.#respond(id, { ok: false });
          return;
        }
        await setSkill.call(runtime, {
          ...parsed.data,
          workspaceRoot: legacy.workspaceRoot,
          recordId: winner.recordId,
          version: legacy.view.version,
        });
        this.#respond(id, { ok: true });
      };
    } else if (method === "skills/catalog") {
      const parsed = skillsCatalogParamsSchema.safeParse(params);
      if (!parsed.success) {
        this.deps.fail(id, -32602, "Invalid params");
        return true;
      }
      operation = async () => {
        this.#respond(id, await catalogSkills.call(runtime, parsed.data));
      };
    } else {
      const parsed = skillsSetParamsSchema.safeParse(params);
      if (!parsed.success) {
        this.deps.fail(id, -32602, "Invalid params");
        return true;
      }
      this.#legacy = undefined;
      this.#selection++;
      operation = async () => {
        this.#respond(id, await setSkill.call(runtime, parsed.data));
      };
    }
    this.deps.run(operation, (error) => {
      const message = error instanceof Error ? error.message : String(error);
      if (
        Buffer.byteLength(
          JSON.stringify({
            jsonrpc: "2.0",
            id,
            error: { code: -32603, message: `Internal error: ${message}` },
          }) + "\n",
        ) > MAX_FRAME_BYTES
      )
        this.deps.fail(id, -32603, "技能操作失败；错误详情超过传输预算");
      else this.deps.failOperation(id, error);
    });
    return true;
  }
}
