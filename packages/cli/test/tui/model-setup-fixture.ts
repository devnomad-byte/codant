import { vi } from "vitest";
import { createModelSetupClient } from "@codant/api/model-setup-client";
import { modelSetupParamsSchema, modelSetupResponseSchema } from "@codant/api/model-setup-protocol";
import type {
  ModelSetupParams,
  ModelSetupResponse,
  ModelSetupSnapshot,
  ModelSetupTarget,
} from "@codant/api/model-setup-protocol";
import type { ModelSetupTransport } from "../../src/tui/daemon-model-setup.js";

export function setupPeer() {
  const jobs: { original: Promise<unknown>; done: boolean; reason?: unknown }[] = [];
  function own<T>(original: Promise<T>): Promise<T> {
    const job: { original: Promise<T>; done: boolean; reason?: unknown } = {
      original,
      done: false,
    };
    jobs.push(job);
    void original.then(
      () => {
        job.done = true;
      },
      (reason: unknown) => {
        job.done = true;
        job.reason = reason;
      },
    );
    return original;
  }
  const calls: ModelSetupParams[] = [],
    ownerId = "daemon-owner",
    hash = "a".repeat(64);
  let snapshot: ModelSetupSnapshot | undefined,
    models = 0,
    lost = false,
    fail = false,
    readonlyCommit = false,
    hold = false;
  let release: (() => void) | undefined, finished: Promise<void> | undefined;
  const lostCause = new Error("Original RAM connection lost");
  const reply = (
    action: Exclude<ModelSetupParams["action"], "providers" | "models">,
  ): ModelSetupResponse => {
    if (!snapshot) throw new Error("Original draft missing");
    return modelSetupResponseSchema.parse({ action, snapshot: structuredClone(snapshot) });
  };
  const call = vi.fn((method: string, input: Record<string, unknown>) => {
    if (method !== "model/setup") throw new Error("Unexpected setup method");
    const params = modelSetupParamsSchema.parse(input);
    calls.push(params);
    const original = own(
      (async (): Promise<ModelSetupResponse> => {
        if (params.action === "providers") {
          const start = Number(params.cursor ?? 0),
            total = 23;
          return modelSetupResponseSchema.parse({
            action: "providers",
            ownerId,
            configSource: "/RAM/config.toml",
            providers: Array.from({ length: Math.min(20, total - start) }, (_, index) => ({
              provider: "provider-" + (start + index),
              wire: "openai-chat-completions",
              baseUrl: "https://fixture.invalid/v1",
              auth: "credential",
              source: start + index === 0 ? "builtin" : "configured",
              credential: "available",
            })),
            revision: hash,
            total,
            nextCursor: start === 0 ? "20" : null,
          });
        }
        if (params.action === "create") {
          const target: ModelSetupTarget =
            params.provider.kind === "custom"
              ? {
                  provider: "fresh-custom",
                  wire: params.provider.wire,
                  baseUrl: params.provider.baseUrl.replace(/\/$/u, ""),
                  auth: params.provider.auth,
                  source: "custom",
                  configSource: "/RAM/config.toml",
                }
              : {
                  provider: params.provider.provider,
                  wire: "openai-chat-completions",
                  baseUrl: "https://fixture.invalid/v1",
                  auth: "credential",
                  source: "configured",
                  configSource: "/RAM/config.toml",
                };
          snapshot = {
            ownerId,
            draftId: params.draftId,
            revision: 0,
            target,
            credential: "missing",
            model: null,
            status: "ready",
            operation: null,
            checks: [],
            canCommit: false,
            commit: null,
            error: null,
          };
          return reply("create");
        }
        if (!snapshot || params.ownerId !== ownerId || params.draftId !== snapshot.draftId)
          throw new Error("Wrong original draft");
        if (params.action === "query") return reply("query");
        if (params.action === "models") {
          const start = Number(params.cursor ?? 0),
            total = 25;
          models++;
          return modelSetupResponseSchema.parse({
            action: "models",
            ownerId,
            draftId: params.draftId,
            discoveryOperationId: params.discoveryOperationId,
            models: Array.from(
              { length: Math.min(20, total - start) },
              (_, index) => "model-" + (start + index),
            ),
            revision: hash,
            total,
            nextCursor: start === 0 ? "20" : null,
          });
        }
        if (params.expectedRevision !== snapshot.revision)
          throw new Error("Guessed revision forbidden");
        snapshot.revision++;
        snapshot.error = null;
        snapshot.operation = {
          action: params.action,
          operationId: params.operationId,
          status: "completed",
          settled: true,
        };
        if (params.action === "credential") {
          snapshot.credential = params.credential.kind;
          snapshot.status = "ready";
        }
        if (params.action === "discover") snapshot.status = "ready";
        if (params.action === "test") {
          snapshot.model = {
            ...params.model,
            contextWindow: params.model.contextWindow ?? 32000,
            vision: params.vision,
          };
          snapshot.canCommit = false;
          if (hold) {
            const testSnapshot = structuredClone(snapshot);
            snapshot.operation.status = "running";
            snapshot.operation.settled = false;
            snapshot.status = "running";
            const gate = own(
              new Promise<void>((done) => {
                release = done;
              }),
            );
            finished = own(gate.then(() => undefined));
            await gate;
            testSnapshot.status = "cancelled";
            if (testSnapshot.operation) testSnapshot.operation.status = "cancelled";
            return modelSetupResponseSchema.parse({ action: "test", snapshot: testSnapshot });
          }
          const names: ModelSetupSnapshot["checks"][number]["check"][] = [
            "plain",
            "streaming",
            "tool_use",
            "json_mode",
            ...(params.vision ? ["vision" as const] : []),
          ];
          snapshot.checks = names.map((check, index) => ({
            check,
            status: fail && index === 0 ? ("fail" as const) : ("pass" as const),
            latencyMs: 1,
          }));
          snapshot.status = fail ? "failed" : "tested";
          snapshot.canCommit = !fail;
        }
        if (params.action === "commit") {
          snapshot.status = readonlyCommit ? "failed" : "committed";
          snapshot.canCommit = false;
          if (readonlyCommit) {
            snapshot.operation.status = "failed";
            snapshot.error = { code: "auth" };
          }
          snapshot.commit = {
            commitId: params.operationId,
            status: readonlyCommit ? "failed" : "committed",
            configPublished: !readonlyCommit,
            orphanCredential: false,
          };
          if (lost) throw lostCause;
        }
        if (params.action === "cancel") {
          release?.();
          if (finished) await finished;
          snapshot.status = "cancelled";
          snapshot.canCommit = false;
          snapshot.operation.status = "cancelled";
        }
        return reply(params.action);
      })(),
    );
    return original;
  });
  const client = createModelSetupClient({ call, isCurrent: () => true, supported: () => true });
  const source: ModelSetupTransport = {
    owner: {},
    ready: true,
    supported: true,
    isCurrent: () => true,
    request: client.request,
    models: {
      list: () => own(Promise.resolve({ models: [] })),
    },
  };
  return {
    source,
    calls,
    jobs,
    call,
    lostCause,
    get modelPages() {
      return models;
    },
    set loseCommit(value: boolean) {
      lost = value;
    },
    set failTest(value: boolean) {
      fail = value;
    },
    set failCommitReadonly(value: boolean) {
      readonlyCommit = value;
    },
    set holdTest(value: boolean) {
      hold = value;
    },
    get snapshot() {
      return snapshot;
    },
    own,
  };
}
