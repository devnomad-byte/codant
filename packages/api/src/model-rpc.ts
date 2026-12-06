import { runSmoke, type ModelClient } from "@codant/core/model";

import {
  modelListPageParamsSchema,
  modelListParamsSchema,
  projectModelList,
} from "./model-list-protocol.js";
import { ModelListPageError, modelListFrameFits, projectModelListPage } from "./model-list-page.js";
import { modelTestParamsSchema } from "./protocol.js";
import {
  modelDiscoverParamsSchema,
  modelDiscoveryConfigSourceSchema,
  projectModelDiscovery,
} from "./model-discovery-protocol.js";

interface ModelRequestOptions {
  readonly discoveryEnabled?: () => boolean;
  readonly modelClient: ModelClient;
  readonly run: (operation: () => Promise<void>, onFailure: (error: unknown) => void) => void;
  readonly send: (value: unknown) => boolean;
  readonly fail: (id: string | null, code: number, message: string) => void;
  readonly failOperation: (id: string, error: unknown) => void;
}

/** Same connection drain and approval owner; separates this actual RPC family. */
export class ModelRequests {
  constructor(private readonly options: ModelRequestOptions) {}

  handle(id: string, method: string, params: unknown): boolean {
    const o = this.options;
    if (method === "model/discover") {
      if (o.discoveryEnabled?.() !== true) o.fail(id, -32601, "Model discovery was not negotiated");
      else if (Buffer.byteLength(JSON.stringify(id)) > 4096)
        o.fail(id, -32600, "Discovery request id is too long; no request submitted");
      else {
        const input = modelDiscoverParamsSchema.safeParse(params);
        if (!input.success) o.fail(id, -32602, "Invalid params");
        else
          o.run(
            async () => {
              const controller = new AbortController();
              const timer = setTimeout(() => controller.abort(), 120_000);
              try {
                const config = await o.modelClient.readHuntCheckConfig();
                const source = modelDiscoveryConfigSourceSchema.parse(config.configSource);
                await o.modelClient.waitForStartup(controller.signal);
                controller.signal.throwIfAborted();
                const reports = await o.modelClient.discover({
                  ...(input.data.provider === undefined ? {} : { provider: input.data.provider }),
                  signal: controller.signal,
                });
                o.send({ jsonrpc: "2.0", id, result: projectModelDiscovery(reports, source) });
              } finally {
                clearTimeout(timer);
              }
            },
            (error) => o.failOperation(id, error),
          );
      }
      return true;
    }
    if (method === "model/list") {
      if (Buffer.byteLength(JSON.stringify(id)) > 4096) {
        o.fail(null, -32600, "Model list request id is too long");
        return true;
      }
      const input = modelListParamsSchema.safeParse(params);
      const page = modelListPageParamsSchema.safeParse(params);
      if (!input.success && !page.success) o.fail(id, -32602, "Invalid params");
      else
        o.run(
          async () => {
            const models = await o.modelClient.list();
            const result = page.success
              ? projectModelListPage(models, page.data, id)
              : projectModelList(
                  models,
                  input.success && input.data.includeCredentialStatus === true,
                );
            if (!modelListFrameFits(id, result))
              throw new ModelListPageError(-32000, "模型列表需要分页读取，请升级客户端后重试。");
            o.send({
              jsonrpc: "2.0",
              id,
              result,
            });
          },
          (error) =>
            error instanceof ModelListPageError
              ? o.fail(id, error.code, error.message)
              : o.failOperation(id, error),
        );
      return true;
    }
    if (method !== "model/test") return false;
    const input = modelTestParamsSchema.safeParse(params);
    if (!input.success) o.fail(id, -32602, "Invalid params");
    else
      o.run(
        async () => {
          const bound = await o.modelClient.bind(input.data.model, undefined, { purpose: "probe" });
          if (input.data.check !== "vision" || bound.capabilities?.includes("vision"))
            await o.modelClient.waitForStartup();
          const report = await runSmoke(bound, o.modelClient.adapterFor(bound), {
            capacity: o.modelClient.capacityFor(bound),
            ...(input.data.check === undefined ? {} : { check: input.data.check }),
          });
          o.send({ jsonrpc: "2.0", id, result: report });
        },
        (error) => o.failOperation(id, error),
      );
    return true;
  }
}
