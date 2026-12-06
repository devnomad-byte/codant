import { createHash } from "node:crypto";
import type { Hash } from "node:crypto";
import type { TextDecoder as NodeTextDecoder } from "node:util";
import { getManyValues, none } from "stream-chain/defs.js";
import type { Many } from "stream-chain/defs.js";
import * as parserModule from "stream-json/core/parser.js";
import type { ParserOptions, Token } from "stream-json/core/parser.js";
import { SESSION_FILE_COUNT, SESSION_FILE_PATH_BYTES } from "@codant/core/file-attachment";

import { IMAGE_B64_CHARS, IMAGE_COUNT } from "./image-input-protocol.js";
import {
  INPUT_QUEUE_PAGE_BYTES,
  INPUT_QUEUE_TEXT_BYTES,
  INPUT_QUEUE_WORKING_BYTES,
  queuedInputBodySchema,
} from "./session-queue-protocol.js";
import type { QueuedInputBody } from "./session-queue-protocol.js";

type RawParser = (text: string | typeof none) => Many<Token> | typeof none;
// Locked 3.7.0 exports jsonParser at runtime but omits its public declaration.
const jsonParser = (parserModule as unknown as { jsonParser(options: ParserOptions): RawParser })
  .jsonParser;
const fields = {
  root: {
    text: INPUT_QUEUE_TEXT_BYTES,
    intent: 8,
    permissionCeiling: 7,
    images: -1,
    files: -1,
    operation: -1,
  },
  image: { mime: 10, dataB64: IMAGE_B64_CHARS, detail: 8 },
  file: { path: SESSION_FILE_PATH_BYTES },
  operation: { kind: 4 },
} satisfies Record<string, Record<string, number>>;
interface Frame {
  kind: keyof typeof fields | "images" | "files";
  value: Record<string, unknown> | unknown[];
  seen: Set<string>;
  key?: string;
}

/** Caller reserves assembly capacity before construction and owns the returned body's lifetime. */
export class QueueBodyDecoder {
  #parser: RawParser | undefined;
  #decoder: NodeTextDecoder | undefined;
  #hash: Hash | undefined;
  #body: Record<string, unknown> | undefined;
  #frames: Frame[] = [];
  #scalar: { key: boolean; text: string; limit: number } | undefined;
  #failure: Error | undefined;
  #closed = false;
  #ended = false;
  #quoted = false;
  #escaped = false;
  #depth = 0;
  #received = 0;

  constructor(
    private readonly bytes: number,
    private readonly sha256: string,
  ) {
    if (
      !Number.isSafeInteger(bytes) ||
      bytes < 1 ||
      bytes > INPUT_QUEUE_WORKING_BYTES ||
      typeof sha256 !== "string" ||
      !/^[0-9a-f]{64}$/u.test(sha256)
    )
      throw new Error("Invalid queue body length or SHA-256");
    this.#parser = jsonParser({ packValues: false });
    this.#decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
    this.#hash = createHash("sha256");
  }

  #active(): [NodeTextDecoder, Hash] {
    if (this.#failure !== undefined) throw this.#failure;
    if (this.#closed || this.#decoder === undefined || this.#hash === undefined)
      throw new Error("Queue body decoder is closed");
    return [this.#decoder, this.#hash];
  }

  #fail(error: unknown): never {
    // Keep a bounded diagnostic, not schema issues/cause objects that could retain the body.
    this.#failure ??= new Error(
      error instanceof Error ? error.message.slice(0, 240) : "Queue body decoding failed",
    );
    this.dispose();
    throw this.#failure;
  }

  push(data: Uint8Array): void {
    const [decoder, hash] = this.#active();
    try {
      if (
        !(data instanceof Uint8Array) ||
        data.byteLength < 1 ||
        data.byteLength > INPUT_QUEUE_PAGE_BYTES ||
        this.#received + data.byteLength > this.bytes
      )
        throw new Error("Queue body chunk exceeds its byte budget");
      const chunk = Buffer.from(data);
      // Limit the parser's own stack before it creates tokens; syntax remains its responsibility.
      for (const byte of chunk) {
        if (this.#quoted) {
          if (this.#escaped) this.#escaped = false;
          else if (byte === 92) this.#escaped = true;
          else if (byte === 34) this.#quoted = false;
        } else if (byte === 34) this.#quoted = true;
        else if (byte === 123 || byte === 91) {
          if (++this.#depth > 3) throw new Error("Queue body exceeds three container levels");
        } else if (byte === 125 || byte === 93) {
          if (--this.#depth < 0) throw new Error("Queue body container is unmatched");
        }
      }
      this.#received += chunk.byteLength;
      hash.update(chunk);
      this.#parse(decoder.decode(chunk, { stream: true }));
    } catch (error) {
      this.#fail(error);
    }
  }

  finish(): QueuedInputBody {
    const [decoder, hash] = this.#active();
    try {
      if (this.#received !== this.bytes) throw new Error("Queue body byte length is incomplete");
      this.#parse(decoder.decode());
      this.#parse(none);
      if (
        !this.#ended ||
        this.#depth !== 0 ||
        this.#quoted ||
        this.#escaped ||
        this.#frames.length ||
        this.#scalar !== undefined ||
        hash.digest("hex") !== this.sha256
      )
        throw new Error("Queue body end or SHA-256 is unconfirmed");
      const body = queuedInputBodySchema.parse(this.#body);
      this.dispose();
      return body;
    } catch (error) {
      return this.#fail(error);
    }
  }

  dispose(): void {
    this.#closed = true;
    this.#parser = undefined;
    this.#decoder = undefined;
    this.#hash = undefined;
    this.#body = undefined;
    this.#frames = [];
    this.#scalar = undefined;
  }

  #parse(text: string | typeof none): void {
    if (this.#parser === undefined) throw new Error("Original queue body parser is unavailable");
    const output = this.#parser(text);
    if (output !== none) for (const token of getManyValues(output)) this.#token(token);
  }

  #save(value: unknown): void {
    const parent = this.#frames.at(-1);
    if (parent === undefined) throw new Error("Queue value has no original container");
    if (Array.isArray(parent.value)) parent.value.push(value);
    else {
      if (parent.key === undefined) throw new Error("Queue value has no original key");
      parent.value[parent.key] = value;
      delete parent.key;
    }
  }

  #container(array: boolean): void {
    const parent = this.#frames.at(-1);
    let kind: Frame["kind"];
    if (parent === undefined) {
      if (array || this.#body !== undefined) throw new Error("Queue body requires one root object");
      kind = "root";
    } else if (Array.isArray(parent.value)) {
      if (
        array ||
        parent.value.length >= (parent.kind === "images" ? IMAGE_COUNT : SESSION_FILE_COUNT)
      )
        throw new Error("Queue attachment array exceeds its shape or count");
      kind = parent.kind === "images" ? "image" : "file";
    } else if (
      parent.kind === "root" &&
      array &&
      (parent.key === "images" || parent.key === "files")
    )
      kind = parent.key;
    else if (parent.kind === "root" && !array && parent.key === "operation") kind = "operation";
    else throw new Error("Unexpected queue body container");
    const value = array ? [] : (Object.create(null) as Record<string, unknown>);
    if (parent === undefined) this.#body = value as Record<string, unknown>;
    else this.#save(value);
    this.#frames.push({ kind, value, seen: new Set() });
  }

  #startString(key: boolean): void {
    const frame = this.#frames.at(-1);
    if (
      this.#scalar !== undefined ||
      frame === undefined ||
      frame.kind === "images" ||
      frame.kind === "files"
    )
      throw new Error("Unexpected queue scalar");
    const allowed: Readonly<Record<string, number>> = fields[frame.kind];
    const limit = key ? 17 : frame.key === undefined ? undefined : allowed[frame.key];
    if (limit === undefined || limit < 0) throw new Error("Queue field requires a container");
    this.#scalar = { key, text: "", limit };
  }

  #endString(key: boolean): void {
    const scalar = this.#scalar,
      frame = this.#frames.at(-1);
    if (
      scalar === undefined ||
      scalar.key !== key ||
      frame === undefined ||
      frame.kind === "images" ||
      frame.kind === "files"
    )
      throw new Error("Queue scalar end is unmatched");
    this.#scalar = undefined;
    if (key) {
      if (!Object.hasOwn(fields[frame.kind], scalar.text) || frame.seen.has(scalar.text))
        throw new Error("Unknown, duplicate or prohibited queue body key");
      frame.seen.add(scalar.text);
      frame.key = scalar.text;
    } else this.#save(scalar.text);
  }

  #token(token: Token): void {
    switch (token.name) {
      case "startObject":
        this.#container(false);
        break;
      case "startArray":
        this.#container(true);
        break;
      case "endObject":
      case "endArray": {
        const frame = this.#frames.pop();
        if (
          frame === undefined ||
          Array.isArray(frame.value) !== (token.name === "endArray") ||
          frame.key !== undefined ||
          this.#scalar !== undefined
        )
          throw new Error("Queue container end is unmatched");
        if (this.#frames.length === 0) this.#ended = true;
        break;
      }
      case "startKey":
        this.#startString(true);
        break;
      case "startString":
        this.#startString(false);
        break;
      case "stringChunk": {
        const scalar = this.#scalar;
        if (scalar === undefined || scalar.text.length + token.value.length > scalar.limit)
          throw new Error("Queue body string exceeds its field limit");
        scalar.text += token.value;
        break;
      }
      case "endKey":
        this.#endString(true);
        break;
      case "endString":
        this.#endString(false);
        break;
      default:
        throw new Error("Queue body permits only its declared string fields and containers");
    }
  }
}
