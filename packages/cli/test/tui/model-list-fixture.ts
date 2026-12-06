import { modelListDetailedResponseSchema, projectModelList } from "@codant/api/model-list-protocol";

/** Legacy session tests mock one fixed directory, not the pagination implementation. */
export function modelListFixture(value: unknown, params: Record<string, unknown>): unknown {
  if (
    typeof value !== "object" ||
    value === null ||
    !("models" in value) ||
    !Array.isArray(value.models)
  )
    return value;
  const { models } = modelListDetailedResponseSchema.parse({
    models: value.models.map((row: unknown) => ({
      provider: "fixture",
      model: "fixture",
      wire: "openai-chat-completions",
      baseUrl: "https://fixture.invalid/v1",
      credential: "none",
      envNames: [],
      contextWindow: 8192,
      capabilities: [],
      ...(typeof row === "object" && row !== null ? row : {}),
    })),
  });
  return params.paginate === true
    ? { models, revision: "f".repeat(64), nextCursor: null, total: models.length }
    : projectModelList(models, params.includeCredentialStatus === true);
}
