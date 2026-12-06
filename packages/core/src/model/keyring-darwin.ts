import {
  assertKeyringProvider,
  decodeKeyringSecret,
  encodeKeyringSecret,
  KeyringOperationError,
} from "./keyring-common.js";
import type { KeyringOperation } from "./keyring-common.js";
import type { KeyringBackend } from "./keyring.js";
import { loadDarwinKeyringApi } from "./keyring-darwin-api.js";
import type { DarwinKeyringApi } from "./keyring-darwin-api.js";

const NO_ENTRY = -25300;
const DUPLICATE = -25299;
const LOCKED = -25308;
const DENIED = -25293;

type NativeOwner = {
  readonly closed: Promise<void>;
  readonly refs: bigint[];
  readonly input: Buffer;
  readonly output: Buffer;
};

/** Original native calls and their retained CF references survive public timeout/rejection. */
export class DarwinKeyringOwner implements KeyringBackend {
  readonly status = "available" as const;
  readonly #pending = new Map<string, NativeOwner>();
  #api: DarwinKeyringApi | undefined;
  #closing = false;

  get hasActiveWork(): boolean {
    return this.#pending.size !== 0;
  }

  async drain(): Promise<void> {
    this.#closing = true;
    await Promise.all([...this.#pending.values()].map((owner) => owner.closed));
  }

  async save(provider: string, secret: string): Promise<void> {
    await this.#run("save", provider, encodeKeyringSecret(secret));
  }
  async load(provider: string): Promise<string | undefined> {
    const value = await this.#run("load", provider);
    return typeof value === "string" ? value : undefined;
  }
  async delete(provider: string): Promise<boolean> {
    return (await this.#run("delete", provider)) === true;
  }

  async #run(
    operation: KeyringOperation,
    provider: string,
    secret?: string,
  ): Promise<string | boolean | undefined> {
    assertKeyringProvider(provider, operation);
    if (this.#closing || this.#pending.has(provider) || this.#pending.size >= 16)
      throw new KeyringOperationError("busy", operation);
    let confirmClose!: () => void;
    const owner: NativeOwner = {
      closed: new Promise<void>((resolve) => {
        confirmClose = resolve;
      }),
      refs: [],
      input: Buffer.from(secret ?? "", "utf8"),
      output: Buffer.alloc(8),
    };
    this.#pending.set(provider, owner);
    return new Promise((resolve, reject) => {
      let expired = false;
      let settled = false;
      const fail = (error: unknown) => {
        if (!settled) {
          settled = true;
          reject(
            error instanceof KeyringOperationError
              ? error
              : new KeyringOperationError("unknown", operation),
          );
        }
      };
      const timer = setTimeout(() => {
        expired = true;
        fail(new KeyringOperationError("unknown", operation));
      }, 10_000);
      const perform = async () => {
        const { refs, output, input } = owner;
        let api: DarwinKeyringApi | undefined;
        const own = (ref: bigint) => {
          refs.push(ref);
          return ref;
        };
        const check = () => {
          if (expired) throw new KeyringOperationError("unknown", operation);
        };
        try {
          try {
            api = this.#api ??= loadDarwinKeyringApi();
          } catch {
            throw new KeyringOperationError("unavailable", operation);
          }
          const native = api;
          const key = (name: string) => {
            const value = native.keys[name];
            if (value === undefined) throw new KeyringOperationError("invalid", operation);
            return value;
          };
          const base: (readonly [bigint, bigint])[] = [
            [key("kSecClass"), key("kSecClassGenericPassword")],
            [key("kSecAttrService"), own(native.string("codant-" + provider))],
            [key("kSecAttrAccount"), own(native.string("codant"))],
            [key("kSecUseAuthenticationUI"), key("kSecUseAuthenticationUIFail")],
          ];
          // Synchronous dispatch failure is unknown; buffers/refs stay held until a real callback.
          const invoke = (
            dispatch: (done: (error: unknown, result: unknown) => void) => void,
          ): Promise<number> =>
            new Promise((yes, no) => {
              try {
                dispatch((error, result) => {
                  if (error !== null && error !== undefined)
                    no(new KeyringOperationError("unknown", operation));
                  else if (typeof result !== "number" || !Number.isInteger(result))
                    no(new KeyringOperationError("invalid", operation));
                  else yes(result);
                });
              } catch {
                fail(new KeyringOperationError("unknown", operation));
              }
            });
          let code: number;
          check();
          if (operation === "save") {
            const data = own(native.data(input));
            const attributes = own(native.dictionary([[key("kSecValueData"), data]]));
            const query = own(native.dictionary([...base, [key("kSecValueData"), data]]));
            code = await invoke((done) => {
              native.add.async(query, null, done);
            });
            if (code === DUPLICATE) {
              check();
              const match = own(native.dictionary(base));
              code = await invoke((done) => {
                native.update.async(match, attributes, done);
              });
            }
          } else if (operation === "load") {
            const query = own(
              native.dictionary([
                ...base,
                [key("kSecReturnData"), key("kCFBooleanTrue")],
                [key("kSecMatchLimit"), key("kSecMatchLimitOne")],
              ]),
            );
            code = await invoke((done) => {
              native.copy.async(query, output, done);
            });
            const value = output.readBigUInt64LE();
            if (value !== 0n) own(value);
          } else {
            const query = own(native.dictionary(base));
            code = await invoke((done) => {
              native.remove.async(query, done);
            });
          }
          check();
          if (code === NO_ENTRY && operation !== "save")
            return operation === "delete" ? false : undefined;
          if (code !== 0)
            throw new KeyringOperationError(
              code === LOCKED ? "locked" : code === DENIED ? "denied" : "unknown",
              operation,
            );
          if (operation === "load") {
            const value = output.readBigUInt64LE();
            if (value === 0n) throw new KeyringOperationError("invalid", operation);
            const bytes = native.copyData(value);
            try {
              return decodeKeyringSecret(
                new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes),
              );
            } finally {
              bytes.fill(0);
            }
          }
          return true;
        } finally {
          let released = true;
          if (api !== undefined) {
            while (refs.length > 0) {
              const ref = refs[refs.length - 1];
              if (ref === undefined) break;
              try {
                api.release(ref);
                refs.pop();
              } catch {
                released = false;
                break;
              }
            }
          }
          clearTimeout(timer);
          input.fill(0);
          output.fill(0);
          if (released) {
            if (this.#pending.get(provider) === owner) this.#pending.delete(provider);
            confirmClose();
          } else fail(new KeyringOperationError("unknown", operation));
        }
      };
      void perform().then((value) => {
        if (!settled) {
          settled = true;
          resolve(value);
        }
      }, fail);
    });
  }
}
