import { z } from "zod";
import { fileSuggestionParamsSchema, fileSuggestionPageSchema } from "@codant/core/file-suggestion";

export const sessionFileSuggestionsParamsSchema = z
  .strictObject({
    sessionId: z.string().min(1).max(256),
    ...fileSuggestionParamsSchema.unwrap().shape,
  })
  .readonly();
export const sessionFileSuggestionsResponseSchema = fileSuggestionPageSchema;
export type SessionFileSuggestionsParams = z.infer<typeof sessionFileSuggestionsParamsSchema>;
export type SessionFileSuggestionsResponse = z.infer<typeof sessionFileSuggestionsResponseSchema>;

export const fileSuggestionProtocolSchemas = {
  sessionFileSuggestionsParams: sessionFileSuggestionsParamsSchema,
  sessionFileSuggestionsResponse: sessionFileSuggestionsResponseSchema,
};
