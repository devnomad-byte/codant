import { assertModelSetupFrame } from "./model-setup-client.js";
import { modelSetupParamsSchema, modelSetupResponseSchema } from "./model-setup-protocol.js";
import type { ModelSetupOwner } from "./model-setup-owner.js";
import { ModelSetupRefusal } from "./model-setup-source.js";

export class ModelSetupRequests {
  constructor(
    private readonly host: {
      readonly owner: ModelSetupOwner | undefined;
      enabled(): boolean;
      run(operation: () => Promise<void>, onFailure: (cause: unknown) => void): void;
      send(value: unknown): boolean;
      fail(id: string | null, code: number, message: string): void;
    },
  ) {}
  handle(id: string, method: string, params: unknown): boolean {
    if (method !== "model/setup") return false;
    const h = this.host;
    if (!h.enabled() || h.owner === undefined) {
      h.fail(id, -32601, "模型首配未协商或宿主不可用。");
      return true;
    }
    const input = modelSetupParamsSchema.safeParse(params);
    try {
      assertModelSetupFrame({ jsonrpc: "2.0", id, method, params });
    } catch {
      h.fail(null, -32602, "模型首配完整请求超过帧预算，未受理。");
      return true;
    }
    if (!input.success || Buffer.byteLength(JSON.stringify(id)) > 1024) {
      h.fail(id, -32602, "模型首配参数无效，未受理。");
      return true;
    }
    h.run(
      async () => {
        const result = modelSetupResponseSchema.parse(await h.owner?.request(input.data, id));
        const frame = { jsonrpc: "2.0", id, result };
        assertModelSetupFrame(frame);
        h.send(frame);
      },
      (cause) => {
        // Unexpected failures may follow accepted work. Only an explicit admission refusal is not_sent.
        h.fail(
          id,
          cause instanceof ModelSetupRefusal ? -32030 : -32031,
          cause instanceof ModelSetupRefusal
            ? "模型首配未受理；请核对当前宿主、草稿、修订或参数。"
            : "原首配结果未确认；请查询原草稿及操作ID，不要重发。",
        );
      },
    );
    return true;
  }
}
