import type { BusErrorCode } from "@codant/core/bus";
import { BusError } from "@codant/core/bus";
import { ConfigError, ModelFailure } from "@codant/core/model";

/** BusErrorCode → JSON-RPC 错误码（DDD 04 §7.1，与 DDD 01 的 -3200x 段连续）。 */
export const BUS_ERROR_CODES: Record<BusErrorCode, number> = {
  staleLease: -32010,
  depositLimit: -32011,
  invalidTaskState: -32012,
  dependencyNotMet: -32012,
  cursorTooOld: -32013,
  unknownScenario: -32014,
};

/** Preserve the original operation error classification for responses owned by write callbacks. */
export function operationFailure(error: unknown): { code: number; message: string } {
  if (error instanceof BusError)
    return { code: BUS_ERROR_CODES[error.code], message: error.message };
  if (error instanceof ConfigError) return { code: -32022, message: error.message };
  if (error instanceof ModelFailure)
    return { code: error.code === "AUTH" ? -32021 : -32020, message: error.message };
  return {
    code: -32603,
    message: `Internal error: ${error instanceof Error ? error.message : String(error)}`,
  };
}
