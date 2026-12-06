export { memoryUsageParamsSchema, memoryUsageResponseSchema } from "@codant/core/memory-usage";
export type {
  MemoryUsageParams,
  MemoryUsageResponse,
  MemoryUsageEntry,
} from "@codant/core/memory-usage";
export const MEMORY_USAGE_METHODS = ["memory/usage"] as const;
