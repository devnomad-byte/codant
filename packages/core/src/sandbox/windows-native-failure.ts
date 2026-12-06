/** Fixed internal broker diagnostics. They never confirm resource closure. */
import { z } from "zod";

const guestStages = [
  "request",
  "home-capture",
  "home-identity",
  "mount-capture",
  "namespace",
  "repository",
  "module-open",
  "module-validate",
  "runtime-load",
  "guest-start",
  "guest-stdout",
  "guest-stderr",
  "guest-completion",
] as const;
const fixedCodes = [
  "native_execution_failed",
  "isolation_or_close_unconfirmed",
  "native_contract_failed",
  "native_io_failed",
  "native_runtime_failed",
  "budget_cancelled",
  "budget_deadline",
  "budget_output_limit",
  "budget_memory_limit",
  "budget_read_boundary",
  "budget_unconfirmed",
  "broker_timeout",
] as const;
export const WINDOWS_STALE_CODE_REGISTRY = "native_prepare_code_registry_stale";

const brokerPreparationCodes = z.enum([
  "native_prepare_installation_failed",
  "native_prepare_network_failed",
  "native_prepare_policy_failed",
  "native_prepare_policy_capture_failed",
  "native_prepare_policy_code_attach_failed",
  "native_prepare_policy_readonly_failed",
  WINDOWS_STALE_CODE_REGISTRY,
  "native_prepare_policy_code_proof_failed",
  "native_prepare_desktop_failed",
  "native_prepare_pipe_failed",
  "native_prepare_job_failed",
  "native_prepare_runner_launch_failed",
  "native_prepare_runner_handshake_failed",
  "native_proof_fixed_tree_failed",
  "native_proof_input_tree_failed",
  "native_proof_input_route_failed",
  "native_proof_input_route_changed",
  "native_proof_exchange_failed",
  "native_proof_deadline_expired",
  "native_proof_runner_token_failed",
  "native_proof_descriptor_failed",
  "native_proof_fixed_access_failed",
  "native_proof_input_access_failed",
]);

export function isWindowsBrokerPreparationFailure(code: string): boolean {
  return brokerPreparationCodes.safeParse(code).success;
}
const brokerCommitCodes = z.enum([
  "native_commit_policy_failed",
  "native_target_initialization_failed",
  "native_commit_policy_lock_failed",
  "native_commit_targets_failed",
  "native_commit_data_capture_failed",
  "native_commit_data_journal_changed",
  "native_commit_data_members_changed",
  "native_commit_data_security_changed",
  "native_commit_data_metadata_changed",
  "native_commit_data_identity_changed",
  "native_commit_input_tree_failed",
  "native_commit_input_route_failed",
  "native_commit_fixed_code_failed",
  "native_commit_readonly_failed",
  "native_commit_temp_scope_failed",
  "native_commit_business_scope_failed",
  "native_commit_write_acl_failed",
  "native_commit_read_acl_failed",
  "native_commit_protected_acl_failed",
  "native_commit_data_acl_failed",
  "native_commit_policy_verify_failed",
]);

export function isWindowsBrokerCommitFailure(code: string): boolean {
  return brokerCommitCodes.safeParse(code).success;
}
const codeSchema = z
  .string()
  .max(40)
  .refine((value) => {
    if ((fixedCodes as readonly string[]).includes(value)) return true;
    const wasm =
      /^wasm-(?:unreachable|memory-out-of-bounds|stack-overflow|interrupt|other)(?:-at-(0|[1-9][0-9]{0,9}))?$/.exec(
        value,
      );
    if (wasm !== null) return wasm[1] === undefined || Number(wasm[1]) <= 0xffffffff;
    if (/^os-error--?(0|[1-9][0-9]{0,9})$/.test(value)) {
      const code = Number(value.slice(9));
      return code >= -0x80000000 && code <= 0x7fffffff && String(code) === value.slice(9);
    }
    return /^worker-exit-(0|[1-9][0-9]{0,9})$/.test(value) && Number(value.slice(12)) <= 0xffffffff;
  });

const nativeFailureFrame = z.strictObject({
  type: z.literal("failure"),
  stage: z.enum([
    "runner",
    "broker",
    ...guestStages,
    "broker-preparing",
    "broker-prepared",
    "broker-committed",
    "broker-running",
    "broker-idle",
    "broker-finishing",
    "broker-exited",
  ]),
  code: z.string().max(40),
});
function isExistingFailure({ stage, code }: z.infer<typeof nativeFailureFrame>): boolean {
  if (!codeSchema.safeParse(code).success) return false;
  if (stage === "runner" || stage === "broker")
    return code === "native_execution_failed" || code === "isolation_or_close_unconfirmed";
  if (stage.startsWith("broker-"))
    return (
      code === "broker_timeout" ||
      code === "isolation_or_close_unconfirmed" ||
      code.startsWith("worker-exit-")
    );
  if (code.startsWith("wasm-")) return stage === "guest-completion";
  return (
    code.startsWith("os-error-") ||
    code.startsWith("budget_") ||
    code === "native_contract_failed" ||
    code === "native_io_failed" ||
    code === "native_runtime_failed"
  );
}
export const windowsNativeFailureSchema = nativeFailureFrame.refine(isExistingFailure);

// The command transport checks its own role and phase before accepting these codes.
export const windowsCommandBrokerFailureSchema = nativeFailureFrame.refine(
  (frame) =>
    isExistingFailure(frame) ||
    (frame.stage === "broker" &&
      (isWindowsBrokerPreparationFailure(frame.code) || isWindowsBrokerCommitFailure(frame.code))),
);

export type WindowsNativeFailureFact = Readonly<z.infer<typeof nativeFailureFrame>>;

export class WindowsNativeFailure extends Error {
  readonly stage: string;
  readonly code: string;
  constructor(message: z.infer<typeof windowsNativeFailureSchema>) {
    super(`Windows 原生隔离/关闭失败：${message.stage}/${message.code}`);
    this.stage = message.stage;
    this.code = message.code;
  }
}

/** Read only own data slots; malformed/proxy branches omit diagnostics, not the cause. */
export function windowsNativeFailureSuffix(...causes: unknown[]): string {
  const queue = [...causes],
    seen = new Set<object>();
  for (let index = 0; index < queue.length && seen.size < 16; index++) {
    const value = queue[index];
    if (typeof value !== "object" || value === null || seen.has(value)) continue;
    seen.add(value);
    try {
      if (value instanceof WindowsNativeFailure) {
        const stage = Object.getOwnPropertyDescriptor(value, "stage"),
          code = Object.getOwnPropertyDescriptor(value, "code");
        if (stage && "value" in stage && code && "value" in code) {
          const parsed = windowsNativeFailureSchema.safeParse({
            type: "failure",
            stage: stage.value,
            code: code.value,
          });
          if (parsed.success) return ` [${parsed.data.stage}/${parsed.data.code}]`;
        }
      }
      const cause = Object.getOwnPropertyDescriptor(value, "cause");
      if (cause && "value" in cause && queue.length < 32) queue.push(cause.value);
      const errors = Object.getOwnPropertyDescriptor(value, "errors");
      if (errors && "value" in errors && Array.isArray(errors.value)) {
        for (let item = 0; item < 16 && queue.length < 32; item++) {
          const entry = Object.getOwnPropertyDescriptor(errors.value, String(item));
          if (entry && "value" in entry) queue.push(entry.value);
        }
      }
    } catch {
      // A diagnostic observer has no authority to replace the original failure.
    }
  }
  return "";
}
