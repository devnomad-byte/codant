import { expect, it, vi } from "vitest";
import type { ModelClient, ModelSetupCommitter } from "@codant/core/model";
import type { ModelSetupConnection, ModelSetupSource } from "../src/model-setup-source.js";
import type * as ModelSetupSourceModule from "../src/model-setup-source.js";
import { ModelSetupDraft } from "../src/model-setup-draft.js";
import { modelSetupSnapshotSchema } from "../src/model-setup-protocol.js";

const fixture = vi.hoisted(() => ({ source: undefined as ModelSetupSource | undefined }));
vi.mock("../src/model-setup-source.js", async (importOriginal) => ({
  ...(await importOriginal<typeof ModelSetupSourceModule>()),
  readModelSetupSource: async () => fixture.source,
}));

it("exposes a confirmed readonly credential failure through the existing setup protocol", async () => {
  const provider = {
    type: "openai-chat-completions" as const,
    base_url: "https://example.invalid/v1",
    auth: "credential" as const,
  };
  const source = {
    config: {
      configSource: "D:/fixture/config.toml",
      providers: { fixture: provider },
      models: {},
    },
    raw: {},
    text: "",
  } as unknown as ModelSetupSource;
  fixture.source = source;
  const connection: ModelSetupConnection = {
    sourceProvider: "fixture",
    freshProvider: "fresh-fixture",
    provider,
    reuseAllowed: true,
    target: {
      provider: "fixture",
      source: "configured",
      wire: "openai-chat-completions",
      baseUrl: provider.base_url,
      auth: "credential",
      configSource: source.config.configSource,
    },
  };
  const client = {
    startDraftSmoke: () => ({
      result: Promise.resolve({
        model: "fixture-model",
        checks: ["plain", "streaming", "tool_use", "json_mode"].map((check) => ({
          check,
          status: "pass",
          latencyMs: 1,
        })),
      }),
      settled: Promise.resolve(),
    }),
  } as unknown as ModelClient;
  const committer = {
    commit: async () => ({
      commitId: "commit-one",
      status: "failed",
      configPublished: false,
      orphanCredential: false,
      credential: {
        status: "failed",
        backendOutcome: "unmodified",
        referenceCommitted: false,
        error: { code: "readonly" },
      },
    }),
  } as unknown as ModelSetupCommitter;
  const draft = new ModelSetupDraft("owner", "draft", source, connection, client, committer);
  const base = { ownerId: "owner", draftId: "draft" };
  const credential = await draft.execute({
    ...base,
    action: "credential",
    operationId: "credential-one",
    expectedRevision: 0,
    credential: { kind: "provided", secret: "fixture-only" },
  });
  const tested = await draft.execute({
    ...base,
    action: "test",
    operationId: "test-one",
    expectedRevision: credential.revision,
    model: { id: "fixture-model", contextWindow: 8192 },
    vision: false,
  });
  expect(tested.canCommit).toBe(true);
  const saved = await draft.execute({
    ...base,
    action: "commit",
    operationId: "commit-one",
    expectedRevision: tested.revision,
    alias: "fixture-alias",
    makeDefault: false,
    storage: "keyring",
  });
  expect(modelSetupSnapshotSchema.parse(saved)).toMatchObject({
    status: "failed",
    error: { code: "auth" },
    operation: { action: "commit", operationId: "commit-one", settled: true },
    commit: { commitId: "commit-one", configPublished: false, orphanCredential: false },
  });
  await draft.drain();
});
