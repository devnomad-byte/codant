import { types } from "node:util";

import { ModelFailure } from "./types.js";

const MAX_BODY_BYTES = 32 * 1024 * 1024;
const MAX_POOL_BYTES = 4 * MAX_BODY_BYTES;
const MAX_TICKETS = 1_024 + 64;
const bodyBrand: unique symbol = Symbol("capacity-body");

export interface CapacityBodyTicket {
  readonly [bodyBrand]: true;
  readonly body: string;
  readonly bytes: number;
}

function invalid(): ModelFailure {
  return new ModelFailure(
    "INVALID",
    "模型请求正文须为32MiB内的普通JSON数据，不能包含动态序列化或循环引用",
  );
}

/** Recognize an intrinsic prototype across realms without reading or invoking user getters. */
function intrinsicPrototype(prototype: object, name: string): boolean {
  if (types.isProxy(prototype)) return false;
  const constructor = Object.getOwnPropertyDescriptor(prototype, "constructor");
  if (constructor === undefined || !("value" in constructor)) return false;
  const value: unknown = constructor.value;
  return (
    typeof value === "function" &&
    !types.isProxy(value) &&
    Function.prototype.toString.call(value) === `function ${name}() { [native code] }` &&
    Object.getOwnPropertyDescriptor(value, "prototype")?.value === prototype
  );
}

/** Native stringify must have no opportunity to execute code between measuring and emitting. */
function safeObject(value: object, name: "Object" | "Array" | "Function"): void {
  if (types.isProxy(value)) throw invalid();
  const json = JSON as typeof JSON & { isRawJSON?: (input: unknown) => boolean };
  if (json.isRawJSON?.(value)) throw invalid();
  const prototype = Object.getPrototypeOf(value) as object | null;
  if (prototype !== null && !intrinsicPrototype(prototype, name)) throw invalid();
  let cursor: object | null = value;
  while (cursor !== null) {
    if (types.isProxy(cursor)) throw invalid();
    const hook = Object.getOwnPropertyDescriptor(cursor, "toJSON");
    if (hook !== undefined) {
      if (!("value" in hook) || typeof hook.value === "function") throw invalid();
      break; // A non-callable own value shadows inherited hooks, just as JSON.stringify does.
    }
    cursor = Object.getPrototypeOf(cursor) as object | null;
  }
}

function omitted(value: unknown): boolean {
  if (typeof value === "function") safeObject(value, "Function");
  return value === undefined || typeof value === "function" || typeof value === "symbol";
}

function dataValue(value: object, key: string, inherited: boolean): unknown {
  let cursor: object | null = value;
  while (cursor !== null) {
    if (types.isProxy(cursor)) throw invalid();
    const descriptor = Object.getOwnPropertyDescriptor(cursor, key);
    if (descriptor !== undefined) {
      if (!("value" in descriptor)) throw invalid();
      return descriptor.value as unknown;
    }
    if (!inherited) break;
    cursor = Object.getPrototypeOf(cursor) as object | null;
  }
  return undefined;
}

interface Frame {
  readonly value: object;
  readonly keys: readonly string[] | undefined;
  readonly length: number;
  index: number;
  emitted: number;
}

export function quotedJsonBytes(text: string): number {
  let bytes = 0;
  const add = (count: number): void => {
    bytes += count;
    if (bytes > MAX_BODY_BYTES) throw invalid();
  };
  add(2);
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index);
    if (code === 34 || code === 92 || (code >= 8 && code <= 10) || code === 12 || code === 13)
      add(2);
    else if (code < 32) add(6);
    else if (code >= 0xd800 && code <= 0xdbff) {
      const next = text.charCodeAt(index + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        add(4);
        index += 1;
      } else add(6);
    } else if (code >= 0xdc00 && code <= 0xdfff) add(6);
    else add(code < 128 ? 1 : code < 2_048 ? 2 : 3);
  }
  return bytes;
}

/** Iterative exact UTF-8 accounting; it never materializes a quoted string or JSON copy. */
function measure(value: unknown): number {
  let bytes = 0;
  let edges = 0;
  const ancestors = new Set<object>();
  const stack: Frame[] = [];
  const add = (count: number): void => {
    bytes += count;
    if (bytes > MAX_BODY_BYTES) throw invalid();
  };
  const visit = (item: unknown): void => {
    if (item === null) {
      add(4);
      return;
    }
    if (typeof item === "string") {
      add(quotedJsonBytes(item));
      return;
    }
    if (typeof item === "boolean") {
      add(item ? 4 : 5);
      return;
    }
    if (typeof item === "number") {
      add(Number.isFinite(item) ? String(item).length : 4);
      return;
    }
    if (typeof item !== "object") throw invalid();
    // isProxy precedes even Array.isArray, which otherwise throws on revoked proxies.
    if (types.isProxy(item)) throw invalid();
    const array = Array.isArray(item);
    safeObject(item, array ? "Array" : "Object");
    if (ancestors.has(item)) throw invalid();
    const keys = array ? undefined : Object.keys(item);
    const length = keys === undefined ? Number(dataValue(item, "length", false)) : keys.length;
    edges += length;
    if (!Number.isSafeInteger(length) || length < 0 || edges > MAX_BODY_BYTES) throw invalid();
    add(2 + (array && length > 0 ? length - 1 : 0));
    ancestors.add(item);
    stack.push({ value: item, keys, length, index: 0, emitted: 0 });
  };
  if (omitted(value)) throw invalid();
  visit(value);
  while (stack.length > 0) {
    const frame = stack[stack.length - 1];
    if (frame === undefined) throw invalid();
    if (frame.index === frame.length) {
      stack.pop();
      ancestors.delete(frame.value);
      continue;
    }
    const key = frame.keys === undefined ? String(frame.index) : frame.keys[frame.index];
    frame.index += 1;
    if (key === undefined) throw invalid();
    const item = dataValue(frame.value, key, frame.keys === undefined);
    if (omitted(item)) {
      if (frame.keys === undefined) add(4);
      continue;
    }
    if (frame.keys !== undefined) {
      if (frame.emitted++ > 0) add(1);
      add(quotedJsonBytes(key));
      add(1);
    }
    visit(item);
  }
  return bytes;
}

/** One owner's bounded reservations, held across logical retries and physical cleanup. */
export class CapacityBodyPool {
  readonly #tickets = new Map<CapacityBodyTicket, number>();
  readonly #scopes = new Map<CapacityBodyTicket, object>();
  #usedBytes = 0;
  #size = 0;
  #closed = false;

  get usedBytes(): number {
    return this.#usedBytes;
  }
  get size(): number {
    return this.#size;
  }

  hasScope(scope: object): boolean {
    return [...this.#scopes.values()].some((owner) => owner === scope);
  }

  serialize(value: unknown, scope?: object): CapacityBodyTicket {
    if (this.#closed) throw new ModelFailure("INVALID", "模型正文owner已关闭");
    const bytes = measure(value);
    if (this.#usedBytes + bytes > MAX_POOL_BYTES || this.#size >= MAX_TICKETS)
      throw new ModelFailure("RATE_LIMIT", "模型正文共享预约已满，本次请求未发送");
    // Reservation precedes the only stringify. No await or executable input exists in between.
    this.#usedBytes += bytes;
    this.#size += 1;
    try {
      const body = JSON.stringify(value);
      if (typeof body !== "string" || Buffer.byteLength(body, "utf8") !== bytes) throw invalid();
      const ticket = Object.freeze({ [bodyBrand]: true as const, body, bytes });
      this.#tickets.set(ticket, bytes);
      if (scope !== undefined) this.#scopes.set(ticket, scope);
      return ticket;
    } catch {
      this.#usedBytes -= bytes;
      this.#size -= 1;
      throw new ModelFailure("INVALID", "模型正文序列化或字节复核失败，本次请求未发送");
    }
  }

  release(ticket: CapacityBodyTicket): boolean {
    const bytes = this.#tickets.get(ticket);
    if (bytes === undefined) return false;
    this.#tickets.delete(ticket);
    this.#scopes.delete(ticket);
    this.#usedBytes -= bytes;
    this.#size -= 1;
    return true;
  }

  close(): void {
    this.#closed = true;
  }
}
