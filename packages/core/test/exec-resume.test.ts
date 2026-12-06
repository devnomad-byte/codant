import { describe, expect, it, vi } from "vitest";
import { runExec } from "../src/exec/run.js";
import { ConfigError } from "../src/model/types.js";
import type { ModelClient } from "../src/model/client.js";

// This retired execution entry must reject before model access or history discovery.
vi.mock("../src/platform.js", () => ({
  dataRoot: () => {
    throw new Error("Retired exec must not discover retained history");
  },
}));

describe("DDD30 F: retired isolated exec compatibility boundary", () => {
  it.each([false, true])(
    "rejects legacy initialHistory without execution (ephemeral=%s)",
    async (ephemeral) => {
      let modelReads = 0;
      let events = 0;
      const deps = {
        get modelClient(): ModelClient {
          modelReads++;
          throw new Error("Retired exec must not acquire a model");
        },
      };
      const attempt = runExec(deps, {
        prompt: "continue",
        mode: "confirm",
        ephemeral,
        workspaceRoot: "/RAM/retained-workspace",
        initialHistory: [
          { role: "user", content: "retained original question" },
          { role: "assistant", content: "retained original reply" },
        ],
        onEvent: () => {
          events++;
        },
      });
      await expect(attempt).rejects.toBeInstanceOf(ConfigError);
      await expect(attempt).rejects.toThrow("独立 core exec 已停止");
      expect(modelReads).toBe(0);
      expect(events).toBe(0);
    },
  );
});
