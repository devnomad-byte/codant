import { CredentialManager } from "./credential-manager.js";
import { authFilePath } from "./auth-environment.js";
import { AuthFileOwner } from "./auth-file-owner.js";
import { parseAuthRecord } from "./auth-codec.js";
import type { AuthFile } from "./auth-codec.js";
import { encodeAuthMutation } from "./auth-local-edit.js";
import {
  AuthWriterGuard,
  publishAuthSnapshot,
  readAuthSnapshot,
  releaseAuthSnapshot,
  verifyAuthSnapshot,
} from "./auth-storage.js";
import type { AuthSnapshot } from "./auth-storage.js";
import { ConfigError } from "./types.js";
import type {
  CredentialMetadata,
  CredentialMutationOptions,
  CredentialMutationResult,
  CredentialResolution,
} from "./credential-types.js";

export { authFilePath } from "./auth-environment.js";
export type { AuthFile } from "./auth-codec.js";
export type { CredentialResolution } from "./credential-types.js";

/** Legacy public read uses the same protected original descriptor, without keyring IO. */
export async function loadAuthFile(path = authFilePath()): Promise<AuthFile> {
  const manager = new CredentialManager({ authFile: path });
  try {
    return await manager.getAuthFile();
  } finally {
    await manager.drain();
  }
}

/** Legacy explicit reference edits preserve extensions/original bytes; no implicit OS mutation. */
export async function saveAuthFile(auth: AuthFile, path = authFilePath()): Promise<void> {
  const owner = new AuthFileOwner();
  let guard: AuthWriterGuard | undefined;
  let snapshot: AuthSnapshot | undefined;
  try {
    guard = await AuthWriterGuard.acquire(owner, path);
    snapshot = await readAuthSnapshot(owner, path);
    let bytes: Buffer = Buffer.from(snapshot.bytes);
    let record = snapshot.record;
    try {
      for (const [provider, section] of Object.entries(auth)) {
        const next = encodeAuthMutation(bytes, record, provider, section);
        bytes.fill(0);
        bytes = next;
        record = parseAuthRecord(bytes);
      }
      if (bytes.equals(snapshot.bytes)) await verifyAuthSnapshot(snapshot);
      else await publishAuthSnapshot(owner, guard, snapshot, bytes);
    } finally {
      bytes.fill(0);
    }
  } finally {
    try {
      if (snapshot !== undefined) await releaseAuthSnapshot(owner, snapshot);
      if (guard !== undefined) {
        await owner.settleExcept(new Set([guard.originalHandle]));
        await guard.finish();
      }
    } finally {
      await owner.drain();
    }
  }
}

export async function writeAuthProvider(
  provider: string,
  apiKey: string,
  path = authFilePath(),
): Promise<void> {
  const manager = new CredentialManager({ authFile: path });
  try {
    const result = await manager.login(provider, apiKey, "auth-file");
    if (result.status !== "completed")
      throw new ConfigError(result.error?.message ?? "凭证文件更新未确认");
  } finally {
    await manager.drain();
  }
}

export async function writeAuthKeyringMarker(
  provider: string,
  path = authFilePath(),
): Promise<void> {
  await saveAuthFile({ [provider]: { keyring: true } }, path);
}

export async function resolveCredential(
  provider: string,
  apiKeyEnv: string | undefined,
  path = authFilePath(),
): Promise<CredentialResolution> {
  const manager = new CredentialManager({ authFile: path });
  try {
    return await manager.resolve(provider, apiKeyEnv);
  } finally {
    await manager.drain();
  }
}

export async function getCredentialMetadata(
  provider: string,
  apiKeyEnv?: string,
  path = authFilePath(),
): Promise<CredentialMetadata> {
  const manager = new CredentialManager({ authFile: path });
  try {
    return await manager.getMetadata(provider, apiKeyEnv);
  } finally {
    await manager.drain();
  }
}

export async function loginCredential(
  provider: string,
  secret: string,
  storage: "auth-file" | "keyring",
  options: CredentialMutationOptions = {},
): Promise<CredentialMutationResult> {
  const manager = new CredentialManager(options);
  try {
    return await manager.login(provider, secret, storage, options);
  } finally {
    await manager.drain();
  }
}

export async function logoutCredential(
  provider: string,
  options: CredentialMutationOptions = {},
): Promise<CredentialMutationResult> {
  const manager = new CredentialManager(options);
  try {
    return await manager.logout(provider, options);
  } finally {
    await manager.drain();
  }
}
