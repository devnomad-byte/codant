import { createHash } from "node:crypto";
import type { HuntGitStdinProducer } from "./hunt-git-process.js";

export type GitIgnoreAnswer = Readonly<{
  path: string;
  matched: boolean;
  ignored: boolean;
}>;
export type GitIgnoreProof = Readonly<{
  requested: number;
  received: number;
  matched: number;
  inputBytes: number;
  inputSHA256: string;
  outputBytes: number;
  outputSHA256: string;
  resourcesClosed: true;
}>;

type Pending = {
  path: string;
  token: Buffer;
  admitted: boolean;
  resolve: (answer: GitIgnoreAnswer) => void;
  reject: (error: unknown) => void;
};
const LIMITS = {
  records: 100_000,
  bytes: 32 * 1024 * 1024,
  pathBytes: 4096,
  batch: 1024,
};

/** One private check-ignore stream; child, pipes and admitted callbacks remain with HuntGit. */
export class HuntGitIgnore {
  readonly #inputHash = createHash("sha256");
  readonly #outputHash = createHash("sha256");
  #requested = 0;
  #received = 0;
  #matched = 0;
  #inputBytes = 0;
  #outputBytes = 0;
  #pending: Pending[] = [];
  #next = 0;
  #fields: Buffer[] = [];
  readonly #fieldBytes: Buffer = Buffer.alloc(LIMITS.pathBytes + 6);
  #fieldLength = 0;
  #patternFirst = 0;
  #write: ((raw: Buffer) => Promise<void>) | undefined;
  #failure: unknown;
  #queryActive = false;
  #active = false;
  #captured = false;
  #closed = false;

  constructor(
    private readonly deps: {
      guard: () => void;
      checkCwd: () => Promise<void>;
      consumeMetadata: (bytes: number) => void;
      run: (
        producer: HuntGitStdinProducer,
        accept: (raw: Buffer) => Promise<void>,
      ) => Promise<{ code: number }>;
      /** Fixed captured stdin, with all original stdout acceptance completed before return. */
      runBatch?:
        | ((input: Buffer, accept: (raw: Buffer) => Promise<void>) => Promise<{ code: number }>)
        | undefined;
    },
  ) {}

  #guard(): void {
    this.deps.guard();
    if (this.#failure !== undefined) throw this.#failure;
  }

  abort(error: unknown): void {
    this.#failure ??=
      error instanceof Error ? error : new Error("原ignore native流失败", { cause: error });
    for (let index = this.#next; index < this.#pending.length; index++)
      this.#pending[index]?.reject(this.#failure);
  }

  #record(): void {
    this.#guard();
    const pending = this.#pending[this.#next];
    const [source, line, pattern, token] = this.#fields;
    if (
      pending === undefined ||
      !pending.admitted ||
      source === undefined ||
      line === undefined ||
      pattern === undefined ||
      token === undefined ||
      !token.equals(pending.token)
    )
      throw new Error("原ignore响应缺已准入的同序精确路径请求");
    const matched = source.length !== 0;
    if (matched) {
      const number = line.toString("ascii");
      if (
        !/^[1-9][0-9]*$/.test(number) ||
        !Buffer.from(number, "ascii").equals(line) ||
        !Number.isSafeInteger(Number(number)) ||
        pattern.length === 0
      )
        throw new Error("原ignore匹配响应行号或pattern无效");
      this.#matched++;
    } else if (line.length !== 0 || pattern.length !== 0)
      throw new Error("原ignore非匹配响应仍携带匹配字段");
    this.#received++;
    this.#fields = [];
    this.#next++;
    pending.resolve(
      Object.freeze({
        path: pending.path,
        matched,
        ignored: matched && pattern[0] !== 33,
      }),
    );
  }

  #accept(raw: Buffer): Promise<void> {
    try {
      this.#guard();
      if (!Buffer.isBuffer(raw) || this.#inputBytes + this.#outputBytes + raw.length > LIMITS.bytes)
        throw new RangeError("原ignore输出超32MiB预算");
      this.deps.consumeMetadata(raw.length);
      this.#outputBytes += raw.length;
      this.#outputHash.update(raw);
      let start = 0;
      while (start < raw.length) {
        this.#guard();
        const pending = this.#pending[this.#next];
        if (pending === undefined || !pending.admitted)
          throw new Error("原ignore无已准入请求时收到额外字节");
        const end = raw.indexOf(0, start);
        const finish = end < 0 ? raw.length : end;
        const pattern = this.#fields.length === 2;
        const bound = pattern
          ? LIMITS.bytes
          : this.#fields.length === 1
            ? 16
            : this.#fields.length === 3
              ? LIMITS.pathBytes + 6
              : LIMITS.pathBytes;
        if (this.#fieldLength + finish - start > bound)
          throw new RangeError("原ignore四字段超固定单条预算");
        if (pattern) {
          if (this.#fieldLength === 0 && finish > start) this.#patternFirst = raw[start] as number;
        } else this.#fieldBytes.set(raw.subarray(start, finish), this.#fieldLength);
        this.#fieldLength += finish - start;
        if (end < 0) break;
        const field = pattern
          ? this.#fieldLength === 0
            ? Buffer.alloc(0)
            : Buffer.from([this.#patternFirst])
          : Buffer.from(this.#fieldBytes.subarray(0, this.#fieldLength));
        this.#fieldLength = 0;
        this.#fields.push(field);
        if (this.#fields.length === 4) this.#record();
        start = end + 1;
      }
      return Promise.resolve();
    } catch (error) {
      this.abort(error);
      return Promise.reject(error);
    }
  }

  async query(paths: readonly string[]): Promise<readonly GitIgnoreAnswer[]> {
    this.#guard();
    const write = this.#write;
    if (
      !this.#active ||
      this.#queryActive ||
      (write === undefined && this.deps.runBatch === undefined) ||
      this.#next !== this.#pending.length ||
      this.#fields.length !== 0 ||
      this.#fieldLength !== 0 ||
      paths.length < 1 ||
      paths.length > LIMITS.batch
    )
      throw new Error("原ignore请求必须来自同pump且上一批完整闭合");
    if (this.#requested + paths.length > LIMITS.records)
      throw new RangeError("原ignore候选超过10万名称预算");
    this.#queryActive = true;
    this.#pending = [];
    this.#next = 0;
    const answers: Promise<GitIgnoreAnswer>[] = [];
    const seen = new Set<string>();
    for (const path of paths) {
      this.#guard();
      const raw = Buffer.from(path);
      if (
        raw.length < 1 ||
        raw.length > LIMITS.pathBytes ||
        raw.toString("utf8") !== path ||
        path.includes("\0") ||
        path.split("/").some((part) => part === "" || part === "." || part === "..") ||
        seen.has(path)
      )
        throw new Error("原ignore候选路径不完整、重复或越界");
      seen.add(path);
      const token = Buffer.concat([Buffer.from(":(top)"), raw]);
      let resolve!: (answer: GitIgnoreAnswer) => void, reject!: (error: unknown) => void;
      const answer = new Promise<GitIgnoreAnswer>((yes, no) => {
        resolve = yes;
        reject = no;
      });
      // Install rejection observation before any write can synchronously fail or emit output.
      void answer.catch(() => {});
      answers.push(answer);
      this.#pending.push({ path, token, admitted: false, resolve, reject });
    }
    this.#requested += paths.length;
    let begin = 0;
    try {
      while (begin < this.#pending.length) {
        this.#guard();
        let end = begin,
          size = 0;
        while (end < this.#pending.length) {
          const item = this.#pending[end];
          if (item === undefined) throw new Error("原ignore请求RAM项缺失");
          if (size + item.token.length + 1 > 64 * 1024) break;
          size += item.token.length + 1;
          end++;
        }
        if (end === begin || this.#inputBytes + this.#outputBytes + size > LIMITS.bytes)
          throw new RangeError("原ignore输入超64KiB单写或32MiB累计预算");
        const records: Buffer[] = [];
        for (let index = begin; index < end; index++) {
          const item = this.#pending[index];
          if (item === undefined) throw new Error("原ignore写入请求RAM项缺失");
          item.admitted = true;
          records.push(item.token, Buffer.from([0]));
        }
        const raw = Buffer.concat(records, size);
        this.deps.consumeMetadata(raw.length);
        this.#inputBytes += raw.length;
        this.#inputHash.update(raw);
        if (this.deps.runBatch !== undefined) {
          const matched = this.#matched,
            received = this.#received;
          const result = await this.deps.runBatch(raw, (bytes) => this.#accept(bytes));
          this.#guard();
          if (
            this.#received - received !== end - begin ||
            this.#fields.length !== 0 ||
            this.#fieldLength !== 0 ||
            result.code !== (this.#matched === matched ? 1 : 0)
          )
            throw new Error("原ignore子批响应或含否定规则的匹配退出码未完整闭合");
        } else if (write !== undefined) await write(raw);
        else throw new Error("原ignore没有同已发行stdin能力");
        begin = end;
      }
      const result = await Promise.all(answers);
      this.#guard();
      if (
        this.#next !== this.#pending.length ||
        this.#fields.length !== 0 ||
        this.#fieldLength !== 0
      )
        throw new Error("原ignore整批响应未完整闭合");
      return Object.freeze(result);
    } catch (error) {
      this.abort(error);
      throw error;
    } finally {
      this.#queryActive = false;
    }
  }

  capture(
    scan: (
      query: (paths: readonly string[]) => Promise<readonly GitIgnoreAnswer[]>,
    ) => Promise<void>,
  ): Promise<GitIgnoreProof> {
    if (this.#captured) throw new Error("原ignore生产扫描不得重派");
    this.#captured = true;
    return Promise.resolve()
      .then(async () => {
        this.#guard();
        if (this.deps.runBatch !== undefined) {
          this.#active = true;
          try {
            await scan((paths) => this.query(paths));
            this.#guard();
            if (
              this.#requested !== this.#received ||
              this.#next !== this.#pending.length ||
              this.#fields.length !== 0 ||
              this.#fieldLength !== 0
            )
              throw new Error("原ignore全扫描记录计数或末字段未闭合");
          } finally {
            this.#active = false;
          }
        } else {
          const result = await this.deps.run(
            {
              checkCwd: this.deps.checkCwd,
              abort: (error) => this.abort(error),
              pump: async (write) => {
                this.#guard();
                this.#write = write;
                this.#active = true;
                try {
                  await scan((paths) => this.query(paths));
                  this.#guard();
                  if (
                    this.#requested !== this.#received ||
                    this.#next !== this.#pending.length ||
                    this.#fields.length !== 0 ||
                    this.#fieldLength !== 0
                  )
                    throw new Error("原ignore全扫描记录计数或末字段未闭合");
                } catch (error) {
                  this.abort(error);
                  throw error;
                } finally {
                  this.#active = false;
                  this.#write = undefined;
                }
              },
            },
            (raw) => this.#accept(raw),
          );
          this.#guard();
          if (result.code !== (this.#matched === 0 ? 1 : 0))
            throw new Error("原ignore native退出码与包括否定规则的匹配计数矛盾");
        }
        this.#closed = true;
        return Object.freeze({
          requested: this.#requested,
          received: this.#received,
          matched: this.#matched,
          inputBytes: this.#inputBytes,
          inputSHA256: this.#inputHash.copy().digest("hex"),
          outputBytes: this.#outputBytes,
          outputSHA256: this.#outputHash.copy().digest("hex"),
          resourcesClosed: true,
        });
      })
      .catch((error: unknown) => {
        this.abort(error);
        throw error;
      });
  }

  assertClosed(): void {
    this.#guard();
    if (!this.#closed) throw new Error("原ignore child、pipes与accepted pump尚未确认");
  }
}
