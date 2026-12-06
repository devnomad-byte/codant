import type { ModelClient } from "@codant/core/model";
import {
  modelCapacityProbeReceiptSchema,
  type ModelCapacityProbeParams,
  type ModelCapacityProbeReceipt,
  type ModelCapacityProbeResponse,
} from "./model-capacity-protocol.js";

interface Operation {
  readonly input: string;
  receipt: ModelCapacityProbeReceipt;
  result: Promise<void>;
  completedAt?: number;
}

/** Daemon-owned receipts survive connection loss. Only the original core owner sends and drains. */
export class ModelCapacityOperations {
  readonly #operations = new Map<string, Operation>();
  constructor(private readonly client: ModelClient) {}

  async start(
    input: ModelCapacityProbeParams,
    assertAuthorized: () => void,
  ): Promise<ModelCapacityProbeReceipt> {
    assertAuthorized();
    this.#expire();
    const identity = JSON.stringify(input);
    const previous = this.#operations.get(input.operationId);
    if (previous !== undefined) {
      if (previous.input !== identity)
        throw new Error("原探测操作ID已用于另一选择，未发送新请求。");
      await previous.result;
      return previous.receipt;
    }
    if (this.#operations.size >= 128)
      throw new Error("容量探测回执已满，未发送新请求；未知操作仍保留。");
    const operation: Operation = {
      input: identity,
      receipt: modelCapacityProbeReceiptSchema.parse({
        ...input,
        status: "pending",
        physicalSettled: false,
      }),
      result: Promise.resolve(),
    };
    // Register before starting any asynchronous work: duplicate delivery can never resend.
    this.#operations.set(input.operationId, operation);
    const update = (): void => {
      if (
        operation.receipt.physicalSettled &&
        !["pending", "unknown"].includes(operation.receipt.status)
      )
        operation.completedAt ??= performance.now();
    };
    try {
      const original = this.client.startCapacityProbe({
        alias: input.alias,
        groupId: input.groupId,
        configRevision: input.configRevision,
        blockRevision: input.blockRevision,
        assertAuthorized,
      });
      operation.result = original.result.then(
        (result) => {
          operation.receipt = {
            ...operation.receipt,
            status: result.status,
            ...(result.failureCode === undefined ? {} : { failureCode: result.failureCode }),
          };
          update();
        },
        () => {
          operation.receipt = { ...operation.receipt, status: "unknown" };
        },
      );
      void original.settled.then(
        () => {
          operation.receipt = { ...operation.receipt, physicalSettled: true };
          update();
        },
        () => {
          operation.receipt = { ...operation.receipt, status: "unknown" };
        },
      );
    } catch {
      // No handle means settlement was not confirmed. Preserve the operation instead of retrying.
      operation.receipt = { ...operation.receipt, status: "unknown" };
    }
    await operation.result;
    return operation.receipt;
  }

  status(instanceId: string, operationId: string): ModelCapacityProbeResponse {
    this.#expire();
    const operation = this.#operations.get(operationId);
    if (operation === undefined)
      return { instanceId, operationId, status: "unknown", reason: "operation-not-found" };
    return operation.receipt.instanceId === instanceId
      ? operation.receipt
      : { instanceId, operationId, status: "unknown", reason: "instance-changed" };
  }

  #expire(): void {
    const now = performance.now();
    for (const [id, operation] of this.#operations) {
      if (operation.completedAt !== undefined && now - operation.completedAt >= 600_000)
        this.#operations.delete(id);
    }
  }
}
