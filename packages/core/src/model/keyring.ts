import { KeyringOperationError } from "./keyring-common.js";
import type { KeyringOperation } from "./keyring-common.js";
import { KeyringProcessOwner } from "./keyring-process.js";
import { DarwinKeyringOwner } from "./keyring-darwin.js";
import { createLinuxKeyringBackend } from "./keyring-linux.js";
import { createWindowsKeyringBackend } from "./keyring-win32.js";

export type KeyringStatus = "available" | "unavailable";

export interface KeyringBackend {
  readonly status: KeyringStatus;
  save(provider: string, key: string): Promise<void>;
  load(provider: string): Promise<string | undefined>;
  delete(provider: string): Promise<boolean>;
}

/** A host owns its original processes/native calls; selecting a backend performs no probe IO. */
export class KeyringRuntime {
  readonly #process = new KeyringProcessOwner();
  readonly #darwin: DarwinKeyringOwner | undefined;
  readonly #backend: KeyringBackend | null;
  #closing = false;

  constructor() {
    this.#darwin = process.platform === "darwin" ? new DarwinKeyringOwner() : undefined;
    const backend =
      this.#darwin ??
      (process.platform === "win32"
        ? createWindowsKeyringBackend(this.#process)
        : process.platform === "linux"
          ? createLinuxKeyringBackend(this.#process)
          : null);
    this.#backend =
      backend === null
        ? null
        : Object.freeze({
            status: backend.status,
            save: async (provider: string, key: string) => {
              this.#admit("save");
              await backend.save(provider, key);
            },
            load: async (provider: string) => {
              this.#admit("load");
              return backend.load(provider);
            },
            delete: async (provider: string) => {
              this.#admit("delete");
              return backend.delete(provider);
            },
          });
  }

  get backend(): KeyringBackend | null {
    return this.#backend;
  }

  get hasActiveWork(): boolean {
    return this.#process.hasActiveWork || this.#darwin?.hasActiveWork === true;
  }

  async drain(): Promise<void> {
    this.#closing = true;
    await Promise.all([this.#process.drain(), this.#darwin?.drain()]);
  }

  #admit(operation: KeyringOperation): void {
    if (this.#closing) throw new KeyringOperationError("busy", operation);
  }
}

/** The caller must retain this runtime and await its original physical drain. */
export async function getKeyringBackend(runtime: KeyringRuntime): Promise<KeyringBackend | null> {
  return runtime.backend;
}
