import { resolve } from "node:path";
import { authFilePath, credentialEnvNames, credentialEnvValue } from "./auth-environment.js";
import { AuthFileOwner, AuthStorageError } from "./auth-file-owner.js";
import { credentialSection, projectAuthFile } from "./auth-codec.js";
import type { AuthFile } from "./auth-codec.js";
import { encodeAuthMutation } from "./auth-local-edit.js";
import {
  assertAuthSnapshotReplaceable,
  AuthWriterGuard,
  publishAuthSnapshot,
  readAuthSnapshot,
  releaseAuthSnapshot,
  verifyAuthSnapshot,
} from "./auth-storage.js";
import type { AuthSnapshot } from "./auth-storage.js";
import {
  assertKeyringProvider,
  encodeKeyringSecret,
  KeyringOperationError,
} from "./keyring-common.js";
import { KeyringRuntime } from "./keyring.js";
import { ConfigError } from "./types.js";
import type {
  CredentialMetadata,
  CredentialMutationOptions,
  CredentialMutationResult,
  CredentialResolution,
} from "./credential-types.js";

class CredentialNotFoundError extends ConfigError {
  constructor() {
    super("已配置的 keyring 凭证不存在；请显式重新登录所选 provider");
  }
}

/** Refresh may continue only after a known authentication rejection, never an unknown owner. */
export function classifyCredentialResolutionFailure(
  error: unknown,
): "auth" | "invalid" | "unknown" {
  if (error instanceof CredentialNotFoundError) return "auth";
  if (error instanceof KeyringOperationError) {
    if (["unavailable", "locked", "denied"].includes(error.state)) return "auth";
    return error.state === "invalid" ? "invalid" : "unknown";
  }
  if (error instanceof AuthStorageError) return error.state === "privacy" ? "invalid" : "unknown";
  return error instanceof ConfigError ? "invalid" : "unknown";
}

function safeFailure(error: unknown): Readonly<{ code: string; message: string }> {
  if (error instanceof KeyringOperationError) return { code: error.state, message: error.message };
  if (error instanceof AuthStorageError) return { code: error.state, message: error.message };
  return {
    code: error instanceof ConfigError ? "config" : "unknown",
    message: "凭证操作未完成；请检查配置及原操作状态，不要自动重试",
  };
}

/** One real host/command instance owns every original backend process, FileHandle and writer guard. */
export class CredentialManager {
  readonly #path: string;
  readonly #runtime = new KeyringRuntime();
  readonly #files = new AuthFileOwner();
  readonly #jobs = new Set<Promise<unknown>>();
  readonly #guards = new Set<AuthWriterGuard>();
  #closing = false;
  #draining: Promise<void> | undefined;

  constructor(options: Pick<CredentialMutationOptions, "authFile"> = {}) {
    this.#path = resolve(options.authFile ?? authFilePath());
  }

  get hasActiveWork(): boolean {
    return (
      this.#jobs.size !== 0 ||
      this.#runtime.hasActiveWork ||
      this.#files.hasActiveWork ||
      this.#guards.size !== 0
    );
  }

  #track<T>(action: () => Promise<T>): Promise<T> {
    if (this.#closing || this.#jobs.size >= 16) return Promise.reject(new AuthStorageError("busy"));
    const job = Promise.resolve().then(action);
    this.#jobs.add(job);
    void job.then(
      () => {
        this.#jobs.delete(job);
      },
      () => {
        this.#jobs.delete(job);
      },
    );
    return job;
  }

  drain(): Promise<void> {
    return (this.#draining ??= (async () => {
      this.#closing = true;
      await Promise.allSettled([...this.#jobs]);
      await this.#runtime.drain();
      try {
        await this.#files.settleExcept(
          new Set([...this.#guards].map((guard) => guard.originalHandle)),
        );
        for (const guard of this.#guards) {
          await guard.finish();
          this.#guards.delete(guard);
        }
      } finally {
        await this.#files.drain();
      }
    })());
  }

  async #read<T>(action: (snapshot: AuthSnapshot) => T): Promise<T> {
    const snapshot = await readAuthSnapshot(this.#files, this.#path);
    try {
      return action(snapshot);
    } finally {
      await releaseAuthSnapshot(this.#files, snapshot);
    }
  }

  getAuthFile(): Promise<AuthFile> {
    return this.#track(() => this.#read((snapshot) => projectAuthFile(snapshot.record)));
  }

  getMetadata(provider: string, apiKeyEnv?: string): Promise<CredentialMetadata> {
    return this.#track(async () => {
      assertKeyringProvider(provider, "load");
      const envNames = credentialEnvNames(provider, apiKeyEnv);
      if (credentialEnvValue(envNames) !== undefined)
        return Object.freeze({ source: "env", verification: "configured-unverified", envNames });
      return this.#read((snapshot) => {
        const section = credentialSection(snapshot.record, provider);
        const source =
          section?.keyring === true
            ? "keyring"
            : section?.api_key !== undefined
              ? "auth-file"
              : "missing";
        return Object.freeze({ source, verification: "configured-unverified" as const, envNames });
      });
    });
  }

  resolve(provider: string, apiKeyEnv?: string): Promise<CredentialResolution> {
    return this.#track(async () => {
      assertKeyringProvider(provider, "load");
      const envNames = credentialEnvNames(provider, apiKeyEnv);
      const value = credentialEnvValue(envNames);
      if (value !== undefined) return { apiKey: value, source: "env", envNames };
      const section = await this.#read((snapshot) => credentialSection(snapshot.record, provider));
      if (section?.api_key !== undefined)
        return { apiKey: section.api_key, source: "auth-file", envNames };
      if (section?.keyring !== true) return { envNames };
      const backend = this.#runtime.backend;
      if (backend === null) throw new KeyringOperationError("unavailable", "load");
      const apiKey = await backend.load(provider);
      if (apiKey === undefined) throw new CredentialNotFoundError();
      return { apiKey, source: "keyring", envNames };
    });
  }

  login(
    provider: string,
    secret: string,
    storage: "auth-file" | "keyring",
    options: Pick<CredentialMutationOptions, "apiKeyEnv" | "requireMissing"> = {},
  ): Promise<CredentialMutationResult> {
    return this.#track(() =>
      this.#mutate(provider, "login", storage, options.apiKeyEnv, secret, options.requireMissing),
    );
  }

  logout(
    provider: string,
    options: Pick<CredentialMutationOptions, "apiKeyEnv"> = {},
  ): Promise<CredentialMutationResult> {
    return this.#track(() => this.#mutate(provider, "logout", "none", options.apiKeyEnv));
  }

  async #mutate(
    provider: string,
    operation: "login" | "logout",
    requested: "auth-file" | "keyring" | "none",
    apiKeyEnv: string | undefined,
    secret?: string,
    requireMissing = false,
  ): Promise<CredentialMutationResult> {
    let storage = requested;
    let phase: CredentialMutationResult["phase"] =
      operation === "login" ? "backend-save" : "backend-delete";
    let status: CredentialMutationResult["status"] = "failed";
    let backendOutcome: CredentialMutationResult["backendOutcome"] = "unmodified";
    let referenceCommitted = false;
    let envOverrides = false;
    let dispatched = false;
    let error: CredentialMutationResult["error"];
    let snapshot: AuthSnapshot | undefined;
    let guard: AuthWriterGuard | undefined;
    let next: Buffer | undefined;
    try {
      assertKeyringProvider(provider, operation === "login" ? "save" : "delete");
      if (operation === "login") encodeKeyringSecret(secret ?? "");
      envOverrides = credentialEnvValue(credentialEnvNames(provider, apiKeyEnv)) !== undefined;
      guard = await AuthWriterGuard.acquire(this.#files, this.#path);
      this.#guards.add(guard);
      snapshot = await readAuthSnapshot(this.#files, this.#path);
      if (requireMissing && Object.hasOwn(snapshot.record, provider))
        throw new ConfigError("新连接的凭证分节已存在；未替换原凭证，请重新选择连接标识");
      const old = credentialSection(snapshot.record, provider);
      if (operation === "logout")
        storage =
          old?.keyring === true ? "keyring" : old?.api_key !== undefined ? "auth-file" : "none";
      const section =
        operation === "logout"
          ? undefined
          : storage === "keyring"
            ? { keyring: true }
            : { api_key: secret ?? "" };
      const sameReference =
        operation === "login" &&
        ((storage === "keyring" && old?.keyring === true) ||
          (storage === "auth-file" && old?.api_key === secret));
      // Preserve original bytes and extension ordering when the credential reference is unchanged.
      next = sameReference
        ? Buffer.from(snapshot.bytes)
        : encodeAuthMutation(snapshot.bytes, snapshot.record, provider, section);
      const referenceChanges = !next.equals(snapshot.bytes);
      await guard.assert();
      await verifyAuthSnapshot(snapshot);
      if (referenceChanges) assertAuthSnapshotReplaceable(snapshot);
      if (storage === "keyring") {
        const backend = this.#runtime.backend;
        if (backend === null)
          throw new KeyringOperationError("unavailable", operation === "login" ? "save" : "delete");
        dispatched = true;
        if (operation === "login") {
          await backend.save(provider, secret ?? "");
          backendOutcome = "saved";
        } else backendOutcome = (await backend.delete(provider)) ? "deleted" : "absent";
      }
      phase = "reference-commit";
      if (!referenceChanges) {
        await guard.assert();
        await verifyAuthSnapshot(snapshot);
      }
      else {
        dispatched = true;
        await publishAuthSnapshot(this.#files, guard, snapshot, next);
      }
      referenceCommitted = true;
      phase = "complete";
      status = "completed";
    } catch (failure) {
      error = safeFailure(failure);
      const knownRejection =
        failure instanceof KeyringOperationError &&
        ["unavailable", "busy", "locked", "denied"].includes(failure.state);
      if (backendOutcome === "saved" || backendOutcome === "deleted" || backendOutcome === "absent")
        status = "partial";
      else if (!dispatched || knownRejection) status = "failed";
      else {
        status = "unknown";
        backendOutcome = "unknown";
      }
    } finally {
      try {
        next?.fill(0);
        if (snapshot !== undefined) await releaseAuthSnapshot(this.#files, snapshot);
        if (guard !== undefined && !this.#runtime.hasActiveWork) {
          await this.#files.settleExcept(new Set([guard.originalHandle]));
          await guard.finish();
          this.#guards.delete(guard);
        }
      } catch (failure) {
        error = safeFailure(failure);
        status = backendOutcome === "saved" || backendOutcome === "deleted" ? "partial" : "unknown";
      }
    }
    return Object.freeze({
      provider,
      operation,
      storage,
      status,
      phase,
      backendOutcome,
      referenceCommitted,
      envOverrides,
      ...(error === undefined ? {} : { error }),
    });
  }
}
