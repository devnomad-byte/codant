/**
 * DDD32 credential consumers. RAM storage/backend ports isolate all OS and file IO.
 * The actual CredentialManager and KeyringRuntime remain in the tested path.
 * Platform process/native/FD ownership is covered by the separate bounded fixture.
 */
import type { FileHandle } from "node:fs/promises";
import { resolve } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type * as EnvironmentModule from "../src/model/auth-environment.js";
import type * as FileOwnerModule from "../src/model/auth-file-owner.js";
import type * as StorageModule from "../src/model/auth-storage.js";

const ram = vi.hoisted(() => ({
  files: new Map<string, string>(),
  secrets: new Map<string, string>(),
  env: new Map<string, string>(),
  guards: new Set<string>(),
  loads: [] as string[],
  unavailable: false,
  readonly: false,
  saves: 0,
  deletes: 0,
  afterSave: undefined as (() => void) | undefined,
}));

vi.mock("../src/model/auth-environment.js", async (importOriginal) => {
  const original = await importOriginal<typeof EnvironmentModule>();
  return {
    ...original,
    credentialEnvValue: (names: readonly string[]) =>
      names
        .map((name) => ram.env.get(name))
        .find((value) => value !== undefined && value.length > 0),
  };
});

vi.mock("../src/model/keyring-win32.js", async () => {
  const { KeyringOperationError } = await import("../src/model/keyring-common.js");
  return {
    createWindowsKeyringBackend: () => ({
      status: "available",
      async save(provider: string, secret: string) {
        ram.saves++;
        if (ram.unavailable) throw new KeyringOperationError("unavailable", "save");
        ram.secrets.set(provider, secret);
        ram.afterSave?.();
      },
      async load(provider: string) {
        ram.loads.push(provider);
        if (ram.unavailable) throw new KeyringOperationError("unavailable", "load");
        return ram.secrets.get(provider);
      },
      async delete(provider: string) {
        ram.deletes++;
        if (ram.unavailable) throw new KeyringOperationError("unavailable", "delete");
        return ram.secrets.delete(provider);
      },
    }),
  };
});
vi.mock("../src/model/keyring-linux.js", async () => {
  const { createWindowsKeyringBackend } = await import("../src/model/keyring-win32.js");
  return { createLinuxKeyringBackend: createWindowsKeyringBackend };
});
vi.mock("../src/model/keyring-darwin.js", async () => {
  const { createWindowsKeyringBackend } = await import("../src/model/keyring-win32.js");
  const { KeyringProcessOwner } = await import("../src/model/keyring-process.js");
  return {
    DarwinKeyringOwner: class {
      readonly status = "available";
      readonly hasActiveWork = false;
      readonly #backend = createWindowsKeyringBackend(new KeyringProcessOwner());
      save(provider: string, secret: string) {
        return this.#backend.save(provider, secret);
      }
      load(provider: string) {
        return this.#backend.load(provider);
      }
      delete(provider: string) {
        return this.#backend.delete(provider);
      }
      async drain() {
        /* RAM backend has no physical native resources. */
      }
    },
  };
});

vi.mock("../src/model/auth-file-owner.js", async (importOriginal) => {
  const original = await importOriginal<typeof FileOwnerModule>();
  return {
    ...original,
    AuthFileOwner: class {
      readonly hasActiveWork = false;
      async settleExcept() {
        /* This unit boundary holds no physical descriptors. */
      }
      async drain() {
        /* Original FD lifecycle is verified in the bounded fixture. */
      }
    },
  };
});
vi.mock("../src/model/auth-storage.js", async (importOriginal) => {
  const actual = await importOriginal<typeof StorageModule>();
  const { parseAuthRecord } = await import("../src/model/auth-codec.js");
  const { AuthStorageError } = await import("../src/model/auth-file-owner.js");
  return {
    assertAuthSnapshotReplaceable: actual.assertAuthSnapshotReplaceable,
    readAuthSnapshot: async (_owner: unknown, path: string) => {
      const bytes = Buffer.from(ram.files.get(path) ?? "");
      const identity = ram.files.has(path)
        ? { mode: ram.readonly ? 0o100444n : 0o100666n }
        : undefined;
      return { path, bytes, identity, record: parseAuthRecord(bytes) };
    },
    releaseAuthSnapshot: async (_owner: unknown, snapshot: { bytes: Buffer }) => {
      snapshot.bytes.fill(0);
    },
    verifyAuthSnapshot: async (snapshot: { path: string; bytes: Buffer }) => {
      if (!snapshot.bytes.equals(Buffer.from(ram.files.get(snapshot.path) ?? "")))
        throw new AuthStorageError("changed");
    },
    publishAuthSnapshot: async (
      _owner: unknown,
      _guard: unknown,
      snapshot: { path: string; bytes: Buffer },
      next: Buffer,
    ) => {
      if (!snapshot.bytes.equals(Buffer.from(ram.files.get(snapshot.path) ?? "")))
        throw new AuthStorageError("changed");
      ram.files.set(snapshot.path, next.toString("utf8"));
    },
    AuthWriterGuard: class {
      readonly originalHandle = Object.freeze({}) as FileHandle;
      constructor(readonly path: string) {}
      static async acquire(_owner: unknown, path: string) {
        if (ram.guards.has(path)) throw new AuthStorageError("busy");
        ram.guards.add(path);
        return new this(path);
      }
      async assert() {
        if (!ram.guards.has(this.path)) throw new AuthStorageError("changed");
      }
      async finish() {
        ram.guards.delete(this.path);
      }
    },
  };
});

import { loadAuthFile, saveAuthFile, writeAuthKeyringMarker } from "../src/model/auth.js";
import { CredentialManager } from "../src/model/credential-manager.js";
import { KeyringRuntime } from "../src/model/keyring.js";
import { BUILTIN_PROVIDERS } from "../src/model/config.js";
import { wireHeaders } from "../src/model/chat.js";

const authPath = resolve("DDD32-RAM-auth.toml");
beforeEach(() => {
  ram.files.clear();
  ram.secrets.clear();
  ram.env.clear();
  ram.guards.clear();
  ram.loads.length = 0;
  ram.unavailable = false;
  ram.readonly = false;
  ram.saves = 0;
  ram.deletes = 0;
  ram.afterSave = undefined;
});

describe.skipIf(process.platform !== "win32")("DDD32 readonly credential references", () => {
  it("rejects login or logout before changing the keyring when the readonly reference must change", async () => {
    ram.readonly = true;
    const plaintext = '[fixture]\napi_key = "original"\n';
    ram.files.set(authPath, plaintext);
    ram.secrets.set("fixture", "old-vault");
    const login = new CredentialManager({ authFile: authPath });
    try {
      expect(await login.login("fixture", "new-vault", "keyring")).toMatchObject({
        status: "failed",
        backendOutcome: "unmodified",
        referenceCommitted: false,
        error: { code: "readonly" },
      });
      expect(ram.saves).toBe(0);
      expect(ram.secrets.get("fixture")).toBe("old-vault");
      expect(ram.files.get(authPath)).toBe(plaintext);
    } finally {
      await login.drain();
    }
    const marker = "[fixture]\nkeyring = true\n";
    ram.files.set(authPath, marker);
    const logout = new CredentialManager({ authFile: authPath });
    try {
      expect(await logout.logout("fixture")).toMatchObject({
        status: "failed",
        backendOutcome: "unmodified",
        referenceCommitted: false,
        error: { code: "readonly" },
      });
      expect(ram.deletes).toBe(0);
      expect(ram.secrets.get("fixture")).toBe("old-vault");
      expect(ram.files.get(authPath)).toBe(marker);
    } finally {
      await logout.drain();
    }
  });

  it("rotates an existing keyring reference without rewriting readonly extension fields", async () => {
    ram.readonly = true;
    const marker = '[fixture]\nkeyring = true\nextension = "keep-order"\n';
    ram.files.set(authPath, marker);
    const manager = new CredentialManager({ authFile: authPath });
    try {
      expect(await manager.login("fixture", "new-vault", "keyring")).toMatchObject({
        status: "completed",
        backendOutcome: "saved",
        referenceCommitted: true,
      });
      expect(ram.saves).toBe(1);
      expect(ram.secrets.get("fixture")).toBe("new-vault");
      expect(ram.files.get(authPath)).toBe(marker);
    } finally {
      await manager.drain();
    }
  });

  it("preserves an identical file credential but rejects a changed readonly credential", async () => {
    ram.readonly = true;
    const original = '[fixture]\napi_key = "same"\nextension = "keep-order"\n';
    ram.files.set(authPath, original);
    const manager = new CredentialManager({ authFile: authPath });
    try {
      expect(await manager.login("fixture", "same", "auth-file")).toMatchObject({
        status: "completed",
        referenceCommitted: true,
      });
      expect(await manager.login("fixture", "different", "auth-file")).toMatchObject({
        status: "failed",
        backendOutcome: "unmodified",
        error: { code: "readonly" },
      });
      expect(ram.files.get(authPath)).toBe(original);
      expect(ram.saves).toBe(0);
    } finally {
      await manager.drain();
    }
  });

  it("reports partial if the original reference changes after the backend save", async () => {
    const original = '[fixture]\napi_key = "original"\n';
    ram.files.set(authPath, original);
    ram.afterSave = () => ram.files.set(authPath, original + "# external change\n");
    const manager = new CredentialManager({ authFile: authPath });
    try {
      expect(await manager.login("fixture", "new-vault", "keyring")).toMatchObject({
        status: "partial",
        backendOutcome: "saved",
        referenceCommitted: false,
        error: { code: "changed" },
      });
      expect(ram.files.get(authPath)).toBe(original + "# external change\n");
      expect(ram.secrets.get("fixture")).toBe("new-vault");
    } finally {
      await manager.drain();
    }
  });

  it("reports partial if the original guard changes during a keyring rotation", async () => {
    const marker = "[fixture]\nkeyring = true\n";
    ram.files.set(authPath, marker);
    ram.afterSave = () => {
      ram.guards.delete(authPath);
    };
    const manager = new CredentialManager({ authFile: authPath });
    try {
      expect(await manager.login("fixture", "new-vault", "keyring")).toMatchObject({
        status: "partial",
        backendOutcome: "saved",
        referenceCommitted: false,
        error: { code: "changed" },
      });
      expect(ram.files.get(authPath)).toBe(marker);
      expect(ram.secrets.get("fixture")).toBe("new-vault");
    } finally {
      await manager.drain();
    }
  });
});

describe("DDD32 credential consumers through actual owners", () => {
  it("environment wins over a keyring reference without loading the backend", async () => {
    ram.env.set("DEEPSEEK_API_KEY", "fixture-env-key");
    ram.files.set(authPath, "[deepseek]\nkeyring = true\n");
    const manager = new CredentialManager({ authFile: authPath });
    try {
      expect(await manager.resolve("deepseek", "DEEPSEEK_API_KEY")).toMatchObject({
        source: "env",
        apiKey: "fixture-env-key",
      });
      expect(ram.loads).toEqual([]);
    } finally {
      await manager.drain();
    }
  });
  it("metadata never resolves a keyring secret; selected binding does", async () => {
    ram.files.set(authPath, "[zai]\nkeyring = true\n");
    ram.secrets.set("zai", "fixture-vault-key");
    const manager = new CredentialManager({ authFile: authPath });
    try {
      expect(await manager.getMetadata("zai", "ZAI_API_KEY")).toMatchObject({
        source: "keyring",
        verification: "configured-unverified",
      });
      expect(ram.loads).toEqual([]);
      expect(await manager.resolve("zai", "ZAI_API_KEY")).toMatchObject({
        source: "keyring",
        apiKey: "fixture-vault-key",
      });
      expect(ram.loads).toEqual(["zai"]);
    } finally {
      await manager.drain();
    }
  });
  it("unavailable and missing credentials remain distinct actionable failures", async () => {
    ram.files.set(authPath, "[zai]\nkeyring = true\n");
    const manager = new CredentialManager({ authFile: authPath });
    try {
      ram.unavailable = true;
      await expect(manager.resolve("zai", "ZAI_API_KEY")).rejects.toMatchObject({
        state: "unavailable",
      });
      ram.unavailable = false;
      await expect(manager.resolve("zai", "ZAI_API_KEY")).rejects.toThrow(
        "已配置的 keyring 凭证不存在",
      );
      expect(ram.files.get(authPath)).toContain("keyring = true");
    } finally {
      await manager.drain();
    }
  });
  it("explicit plaintext compatibility and marker edits preserve unrelated sections", async () => {
    ram.files.set(
      authPath,
      '[deepseek]\napi_key = "fixture-plain-key"\n\n[extension]\nkeep = true\n',
    );
    const manager = new CredentialManager({ authFile: authPath });
    try {
      expect(await manager.resolve("deepseek", "DEEPSEEK_API_KEY")).toMatchObject({
        source: "auth-file",
        apiKey: "fixture-plain-key",
      });
    } finally {
      await manager.drain();
    }
    await writeAuthKeyringMarker("moonshot", authPath);
    expect((await loadAuthFile(authPath)).moonshot).toEqual({ keyring: true });
    expect(ram.files.get(authPath)).toContain("keep = true");
    expect(ram.loads).toEqual([]);
  });

  it("DDD32 unchanged legacy marker retains the exact original TOML", async () => {
    const original =
      "# fixture comment\r\n[fixture]\r\nkeyring = true\r\nnote = 'keep position'\r\n";
    ram.files.set(authPath, original);

    await writeAuthKeyringMarker("fixture", authPath);

    expect(ram.files.get(authPath)).toBe(original);
    expect(ram.guards.size).toBe(0);
    expect([ram.loads.length, ram.saves, ram.deletes]).toEqual([0, 0, 0]);
  });

  it("DDD32 unchanged legacy file credential retains an inactive keyring field", async () => {
    const original =
      "# fixture comment\n[fixture]\napi_key = 'sample-only'\nkeyring = false\nnote = 'keep'\n";
    ram.files.set(authPath, original);

    await saveAuthFile({ fixture: { api_key: "sample-only" } }, authPath);

    expect(ram.files.get(authPath)).toBe(original);
    expect(ram.guards.size).toBe(0);
    expect([ram.loads.length, ram.saves, ram.deletes]).toEqual([0, 0, 0]);
  });

  it("actual runtime admission closes after original drain without probing", async () => {
    const runtime = new KeyringRuntime();
    expect(runtime.hasActiveWork).toBe(false);
    expect(ram.loads).toEqual([]);
    await runtime.drain();
    await expect(runtime.backend?.load("zai")).rejects.toMatchObject({ state: "busy" });
  });
});

describe("DDD32 local model wire compatibility", () => {
  it("built-in local services retain explicit no-auth configuration", () => {
    expect(BUILTIN_PROVIDERS.ollama).toMatchObject({
      type: "openai-chat-completions",
      base_url: "http://127.0.0.1:11434/v1",
      auth: "none",
    });
    expect(BUILTIN_PROVIDERS.lmstudio).toMatchObject({
      base_url: "http://127.0.0.1:1234/v1",
      auth: "none",
    });
  });
  it("empty key omits authorization while a selected credential preserves bearer auth", () => {
    const bound = {
      alias: "fixture",
      provider: "ollama",
      wire: "openai-chat-completions" as const,
      baseUrl: "http://127.0.0.1:11434/v1",
      model: "fixture",
      apiKey: "",
      retry: { maxRetries: 0, initialDelayMs: 1, maxDelayMs: 1 },
      contextWindow: 4096,
    };
    expect(wireHeaders(bound)).toEqual({ "content-type": "application/json" });
    expect(wireHeaders({ ...bound, apiKey: "fixture-selected-key" }).authorization).toBe(
      "Bearer fixture-selected-key",
    );
  });
});
