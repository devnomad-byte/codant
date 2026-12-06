import { mkdtemp, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Duplex } from "node:stream";
import type { Socket } from "node:net";

import { FakeClock, PheromoneBus } from "@codant/core/bus";
import { ConfigError, ModelClient } from "@codant/core/model";
import { afterEach, describe, expect, it, vi } from "vitest";

import { acceptConnection } from "../src/connection.js";
import { createDefaultSwarm } from "../src/default-swarm.js";
import { PROTOCOL_VERSION } from "../src/protocol.js";

// A broken startup must never proceed to background retention or model calls.
vi.mock("../src/scout.js", () => ({
  ScoutRuntime: function () {
    throw new Error("Unexpected runtime constructed after invalid configuration");
  },
}));
afterEach(() => {
  vi.unstubAllEnvs();
});

async function invalidConfig(): Promise<{ root: string; config: string }> {
  const root = await mkdtemp(join(tmpdir(), "codant-model-startup-"));
  const config = join(root, "config.toml");
  await writeFile(config, "[unfinished");
  return { root, config };
}

describe("actual model configuration failure consumers", () => {
  it("default startup fails before constructing the database or runtime", async () => {
    const { root, config } = await invalidConfig();
    vi.stubEnv("CODANT_CONFIG_FILE", config);
    await expect(createDefaultSwarm(root)).rejects.toBeInstanceOf(ConfigError);
    await expect(stat(join(root, "task-state.sqlite"))).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("a real model/list configuration failure maps to the existing -32022 RPC error", async () => {
    const { config } = await invalidConfig();
    const responses = new Map<string, (frame: Record<string, unknown>) => void>();
    const socket = new Duplex({
      read() {},
      write(chunk: Buffer, _encoding, callback) {
        const frame = JSON.parse(chunk.toString("utf8")) as Record<string, unknown>;
        responses.get(String(frame.id))?.(frame);
        callback();
      },
    });
    const call = (id: string, method: string, params: Record<string, unknown>) =>
      new Promise<Record<string, unknown>>((resolve) => {
        responses.set(id, resolve);
        socket.push(Buffer.from(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n"));
      });
    try {
      acceptConnection(socket as Socket, "fixture-daemon", {
        bus: new PheromoneBus(new FakeClock()),
        modelClient: new ModelClient({ configFile: config }),
      });
      await call("init", "daemon/initialize", { protocolVersion: PROTOCOL_VERSION });
      const frame = await call("models", "model/list", {});
      expect(frame.error).toMatchObject({ code: -32022 });
    } finally {
      socket.destroy();
    }
  });
});
