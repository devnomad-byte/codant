import { lstatSync } from "node:fs";
import { lstat } from "node:fs/promises";
import { dirname, resolve } from "node:path";

import { isInvalidHandle, type NativePtr, win32Ffi, Win32Error } from "./win32-ffi.js";
import { prepareWindowsDataRootForWrite } from "./windows-data-root.js";
import { windowsNativeDirectory } from "./windows-native-artifact.js";
import { WindowsPrivateDirectory } from "./windows-private-directory.js";

declare const __CODANT_STANDALONE__: boolean;

type StorageIdentity = Readonly<{ dev: bigint; ino: bigint }>;

export function usesNativeWindowsPrivateStorage(): boolean {
  if (process.platform !== "win32") return false;
  const standalone = typeof __CODANT_STANDALONE__ !== "undefined" && __CODANT_STANDALONE__;
  if (
    standalone ||
    !lstatSync(new URL("../../src/sandbox/command-rule-path.ts", import.meta.url), {
      throwIfNoEntry: false,
    })?.isFile()
  )
    return true;
  const ancestors: string[] = [];
  for (let path = resolve(windowsNativeDirectory()); ; path = dirname(path)) {
    ancestors.unshift(path);
    if (dirname(path) === path) break;
  }
  const api = win32Ffi();
  for (const path of ancestors) {
    const attributes = api.getFileAttributesW(path);
    if (attributes === 0xffff_ffff) return api.getLastError() !== 2;
    if ((attributes & 0x410) !== 0x10) return true;
  }
  return true;
}

export function createWindowsInputQueueObject(
  path: string,
  parent: StorageIdentity,
  assertCurrent: () => void,
): WindowsPrivateDirectory {
  return new WindowsPrivateDirectory(path, assertCurrent, parent, "input-queue-object");
}

export function createWindowsRuntimeLogObject(
  path: string,
  parent: StorageIdentity,
  assertCurrent: () => void,
): WindowsPrivateDirectory {
  return new WindowsPrivateDirectory(path, assertCurrent, parent, "runtime-log-object");
}

/** Owns the native first-open receipts and the pinned objects for one sandbox resource. */
export class WindowsSandboxRuntimeStorage {
  readonly #pins = new WindowsPrivateStoragePins();
  #creation: WindowsPrivateDirectory | undefined;

  async prepareSharedDirectory(
    path: string,
    parent: StorageIdentity,
    assertCurrent: () => void,
  ): Promise<void> {
    assertCurrent();
    try {
      await lstat(path);
    } catch (error) {
      if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
      assertCurrent();
      this.#pins.pin(dirname(path), parent, true);
      await prepareWindowsDataRootForWrite(path);
    }
  }

  async create(
    path: string,
    parent: StorageIdentity,
    directory: boolean,
    assertCurrent: () => void,
  ): Promise<StorageIdentity> {
    if (this.#creation) throw new Error("原沙箱资源创建尚未收束。");
    const creation = new WindowsPrivateDirectory(
      path,
      assertCurrent,
      parent,
      "sandbox-runtime-object",
    );
    // While ready is pending, retain the original helper for drain, even after a deadline.
    this.#creation = creation;
    const receipt = await creation.ready;
    creation.assertSettled();
    this.#creation = undefined;
    assertCurrent();
    const identity = { dev: BigInt(receipt.dev), ino: BigInt(receipt.ino) };
    this.#pins.pin(path, identity, directory);
    return identity;
  }

  async drainCreation(): Promise<void> {
    if (this.#creation) {
      await this.#creation.drain();
      this.#creation = undefined;
    }
  }

  closePins(): void {
    this.#pins.close();
  }
}

/** First-open protection for original objects identified by native creation receipts. */
export class WindowsPrivateStoragePins {
  readonly #handles: NativePtr[] = [];
  #closeFailure: Error | undefined;

  get physicallyClosed(): boolean {
    return this.#handles.length === 0 && this.#closeFailure === undefined;
  }

  pin(
    path: string,
    expected: StorageIdentity,
    directory: boolean,
    access: "empty" | "existing" | "freeze" = "empty",
  ): void {
    if (this.#closeFailure) throw this.#closeFailure;
    const api = win32Ffi();
    // Open the original object itself, deny replacement, and freeze bytes when requested.
    const handle = api.createFileW(
      path,
      0x81,
      access === "freeze" ? 1 : 3,
      null,
      3,
      0x0220_0000,
      null,
    );
    if (isInvalidHandle(handle)) throw new Win32Error("CreateFileW", api.getLastError());
    this.#handles.push(handle);
    const info = Buffer.alloc(52); // BY_HANDLE_FILE_INFORMATION
    if (api.getFileInformationByHandle(handle, info) === 0)
      throw new Win32Error("GetFileInformationByHandle", api.getLastError());
    const attributes = info.readUInt32LE(0);
    const ino = BigInt.asIntN(
      64,
      (BigInt(info.readUInt32LE(44)) << 32n) | BigInt(info.readUInt32LE(48)),
    );
    if (
      (attributes & 0x410) !== (directory ? 0x10 : 0) ||
      BigInt(info.readUInt32LE(28)) !== expected.dev ||
      ino !== expected.ino ||
      (!directory &&
        (info.readUInt32LE(40) !== 1 ||
          (access === "empty" && (info.readUInt32LE(32) !== 0 || info.readUInt32LE(36) !== 0))))
    )
      throw new Error("Original Windows storage object is not ready for the new store");
  }

  close(): void {
    if (this.#closeFailure) throw this.#closeFailure;
    for (const handle of this.#handles.splice(0).reverse()) {
      try {
        const api = win32Ffi();
        if (api.closeHandle(handle) === 0) throw new Win32Error("CloseHandle", api.getLastError());
      } catch (cause) {
        // Never retry a raw handle after an unconfirmed first close.
        this.#closeFailure ??= new Error("Windows startup storage handle close is unconfirmed", {
          cause,
        });
      }
    }
    if (this.#closeFailure) throw this.#closeFailure;
  }
}
