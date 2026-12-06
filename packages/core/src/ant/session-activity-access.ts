import { ConfigError } from "../model/types.js";
import type { SessionActivityIdentity } from "./session-activity.js";
import type { SessionGuidanceStatus } from "./session-guidance.js";
import type { SessionEntry } from "./session-types.js";
import type { SessionTurnSupervisor } from "./session-turn-supervisor.js";
import type {
  SessionGuidanceSource,
  SessionGuidancePrepared,
  SessionGuidanceAdoption,
  SessionGuidanceRecovery,
} from "../context/session-guidance-schema.js";
import type { SessionGuidanceBody } from "./session-guidance-history.js";
import type { SessionInputSource } from "./session-submissions.js";
import { captureWriteRoot } from "./write-domain.js";

/** Read and target the actual session owner without entering its pending business FIFO. */
export class SessionActivityAccess {
  constructor(
    private readonly entries: ReadonlyMap<string, SessionEntry>,
    private readonly turns: SessionTurnSupervisor,
  ) {}

  activity(sessionId: string): ReturnType<SessionTurnSupervisor["activity"]> {
    const entry = this.entries.get(sessionId);
    if (entry === undefined) throw new ConfigError("会话不存在，不能查询活动轮次。");
    return this.turns.activity(entry);
  }

  /** Retained source evidence for resource recovery; this grants no execution authority. */
  guidanceRecoverySource(sessionId: string): SessionInputSource {
    const entry = this.entries.get(sessionId);
    if (entry === undefined) throw new ConfigError("原指导恢复会话未保留，不能核实来源");
    return Object.freeze({ sessionId, ...captureWriteRoot(entry.session.workspaceRoot) });
  }

  guidanceStatus(sessionId: string): SessionGuidanceStatus {
    const entry = this.entries.get(sessionId);
    if (entry === undefined) throw new ConfigError("会话不存在，不能查询指导状态。");
    return this.turns.guidanceStatus(entry);
  }

  prepareGuidance(source: SessionGuidanceSource): Promise<SessionGuidancePrepared> {
    return this.turns.guidanceHistory.prepare(source);
  }
  applyGuidance(
    prepared: SessionGuidancePrepared,
    body: SessionGuidanceBody,
    assertAuthorized: () => void,
  ): Promise<SessionGuidanceAdoption> {
    return this.turns.guidanceHistory.apply(prepared, body, assertAuthorized);
  }
  reconcileGuidance(prepared: SessionGuidancePrepared): Promise<SessionGuidanceRecovery> {
    const entry = this.entries.get(prepared.source.activity.sessionId);
    if (entry === undefined) throw new ConfigError("原会话尚未恢复，不能查回指导采用");
    return this.turns.guidanceHistory.reconcile(entry, prepared);
  }

  interruptActivity(
    expected: SessionActivityIdentity,
  ): ReturnType<SessionTurnSupervisor["interruptExpected"]> {
    const entry = this.entries.get(expected.sessionId);
    if (entry === undefined) throw new ConfigError("原会话不存在，未中断其它轮次。");
    return this.turns.interruptExpected(entry, expected);
  }
}
