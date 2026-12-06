import type { FrozenHuntCheck } from "./hunt-check-plan.js";
import type { HuntAdapterInput } from "./hunt-check-adapter-files.js";
export type HuntCheckFacts = Readonly<{
  checker: FrozenHuntCheck["definition"]["checker"];
  passed: boolean;
  actualFiles: readonly string[];
  actualInputs: readonly HuntAdapterInput[];
  results: readonly unknown[];
  counts: Readonly<{
    total: number;
    passed: number;
    failed: number;
    skipped: number;
    pending: number;
  }>;
  reason?: string;
}>;
