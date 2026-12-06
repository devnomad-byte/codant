import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Duplex } from "node:stream";
import type { Socket } from "node:net";

import { FakeClock, PheromoneBus } from "@codant/core/bus";
import { ModelClient } from "@codant/core/model";
import { expect, it } from "vitest";

import { acceptConnection } from "../src/connection.js";
import { PROTOCOL_VERSION, modelListResponseSchema } from "../src/protocol.js";

it.each([false, true])(
  "actual model/list RPC preserves safe credential state, noAuth=%s",
  async (noAuth) => {
    const root = await mkdtemp(join(tmpdir(), "codant-credential-rpc-"));
    const configFile = join(root, "config.toml");
    const authFile = join(root, "auth.toml");
    const secret = "dummy-rpc-sensitive-key";
    await writeFile(
      configFile,
      '[providers.fixture]\ntype = "openai-chat-completions"\nbase_url = "http://127.0.0.1:11434/v1"\n' +
        (noAuth ? 'auth = "none"\n' : "") +
        '[models.current]\nprovider = "fixture"\nmodel = "current"\n',
    );
    await writeFile(authFile, `[fixture]\napi_key = "${secret}" trailing\n`, { mode: 0o600 });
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
        modelClient: new ModelClient({ configFile, authFile }),
      });
      await call("init", "daemon/initialize", { protocolVersion: PROTOCOL_VERSION });
      const frame = await call("models", "model/list", {});
      expect(JSON.stringify(frame)).not.toContain(secret);
      if (noAuth) {
        expect(modelListResponseSchema.parse(frame.result).models).toMatchObject([
          { credential: "none", envNames: [] },
        ]);
      } else expect(frame.error).toMatchObject({ code: -32022 });
    } finally {
      socket.destroy();
    }
  },
);
