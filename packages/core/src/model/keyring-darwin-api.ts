import { loadKoffi } from "../native-koffi.js";
import type { KoffiFunc } from "koffi";

import { KeyringOperationError } from "./keyring-common.js";

type Pointer = bigint;
export interface DarwinKeyringApi {
  readonly add: KoffiFunc<(query: Pointer, result: null) => number>;
  readonly copy: KoffiFunc<(query: Pointer, result: Buffer) => number>;
  readonly update: KoffiFunc<(query: Pointer, attributes: Pointer) => number>;
  readonly remove: KoffiFunc<(query: Pointer) => number>;
  readonly keys: Readonly<Record<string, Pointer>>;
  string(value: string): Pointer;
  data(value: Buffer): Pointer;
  dictionary(entries: readonly (readonly [Pointer, Pointer])[]): Pointer;
  copyData(value: Pointer): Buffer;
  release(value: Pointer): void;
}

function pointer(value: unknown): Pointer {
  if (typeof value !== "bigint" || value === 0n) throw new KeyringOperationError("invalid", "load");
  return value;
}

/** Load only known Apple framework images, lazily on an explicit credential operation. */
export function loadDarwinKeyringApi(): DarwinKeyringApi {
  if (process.platform !== "darwin" || (process.arch !== "arm64" && process.arch !== "x64"))
    throw new KeyringOperationError("unavailable", "load");
  const koffi = loadKoffi();
  const cf = koffi.load("/System/Library/Frameworks/CoreFoundation.framework/CoreFoundation", {
    global: false,
  });
  const sec = koffi.load("/System/Library/Frameworks/Security.framework/Security", {
    global: false,
  });
  const keys: Record<string, Pointer> = {};
  for (const name of [
    "kSecClass",
    "kSecClassGenericPassword",
    "kSecAttrService",
    "kSecAttrAccount",
    "kSecValueData",
    "kSecReturnData",
    "kSecMatchLimit",
    "kSecMatchLimitOne",
    "kSecUseAuthenticationUI",
    "kSecUseAuthenticationUIFail",
  ])
    keys[name] = pointer(koffi.decode(sec.symbol(name), "void *"));
  keys.kCFBooleanTrue = pointer(koffi.decode(cf.symbol("kCFBooleanTrue"), "void *"));
  const keyCallbacks = pointer(cf.symbol("kCFTypeDictionaryKeyCallBacks"));
  const valueCallbacks = pointer(cf.symbol("kCFTypeDictionaryValueCallBacks"));
  const createString = cf.func("CFStringCreateWithCString", "void *", ["void *", "str", "uint32"]);
  const createData = cf.func("CFDataCreate", "void *", ["void *", "void *", "long"]);
  const createDictionary = cf.func("CFDictionaryCreate", "void *", [
    "void *",
    "void **",
    "void **",
    "long",
    "void *",
    "void *",
  ]);
  const getType = cf.func("CFGetTypeID", "ulong", ["void *"]);
  const dataType = cf.func("CFDataGetTypeID", "ulong", []);
  const dataLength = cf.func("CFDataGetLength", "long", ["void *"]);
  const range = koffi.struct({ location: "long", length: "long" });
  const getBytes = cf.func("CFDataGetBytes", "void", ["void *", range, "void *"]);
  const release = cf.func("CFRelease", "void", ["void *"]);
  return {
    add: sec.func("SecItemAdd", "int", ["void *", "void *"]) as DarwinKeyringApi["add"],
    copy: sec.func("SecItemCopyMatching", "int", ["void *", "void *"]) as DarwinKeyringApi["copy"],
    update: sec.func("SecItemUpdate", "int", ["void *", "void *"]) as DarwinKeyringApi["update"],
    remove: sec.func("SecItemDelete", "int", ["void *"]) as DarwinKeyringApi["remove"],
    keys: Object.freeze(keys),
    string: (value) => pointer(createString(null, value, 0x08000100)),
    data: (value) => pointer(createData(null, value, value.length)),
    dictionary: (entries) =>
      pointer(
        createDictionary(
          null,
          entries.map(([key]) => key),
          entries.map(([, value]) => value),
          entries.length,
          keyCallbacks,
          valueCallbacks,
        ),
      ),
    copyData(value) {
      if (getType(value) !== dataType()) throw new KeyringOperationError("invalid", "load");
      const length: unknown = dataLength(value);
      if (
        typeof length !== "number" ||
        !Number.isSafeInteger(length) ||
        length < 1 ||
        length > 24 * 1024
      )
        throw new KeyringOperationError("invalid", "load");
      const result = Buffer.alloc(length);
      getBytes(value, { location: 0, length }, result);
      return result;
    },
    release: (value) => {
      release(value);
    },
  };
}
