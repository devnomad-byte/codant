/** Build-bound source admission is lazy; each Hunt owns its original registration. */
import { realpathSync } from "node:fs";
import { isAbsolute, resolve } from "node:path";
import { WindowsCheckerCodeLease } from "../sandbox/windows-checker-code.js";
import { HuntCheckerHost } from "./hunt-checker-host.js";

type Acquire = Readonly<{
  configSource?: string;
  signal: AbortSignal;
  assertCurrent: () => void;
  progress: () => void;
}>;

export class HuntCheckerHostRegistration {
  readonly ready: Promise<HuntCheckerHost>;
  #native: WindowsCheckerCodeLease | undefined;
  #closing: Promise<void> | undefined;
  #closed = false;
  #stopRequested = false;

  constructor(
    manifestSHA256: string,
    dataDirectory: string,
    private readonly options: Acquire,
    private readonly assertSource: () => void,
    private readonly released: () => void,
  ) {
    // The source and Scout register this object before this original microtask runs.
    this.ready = Promise.resolve().then(async () => {
      this.assertCurrent();
      if (process.platform === "win32") {
        this.#native = new WindowsCheckerCodeLease({
          dataDirectory,
          ...(options.configSource === undefined ? {} : { configSource: options.configSource }),
          hostExecutable: realpathSync.native(process.execPath),
          manifestSHA256,
          signal: options.signal,
          assertCurrent: () => this.assertCurrent(),
          progress: options.progress,
        });
        await this.#native.ready;
        this.assertCurrent();
      }
      const host = await HuntCheckerHost.open(manifestSHA256, {
        assertCurrent: () => this.assertCurrent(),
        ...(this.#native === undefined ? {} : { codeLease: this.#native }),
      });
      this.assertCurrent();
      return host;
    });
    void this.ready.catch(() => undefined);
  }

  assertCurrent(): void {
    if (this.#closed || this.#stopRequested) throw new Error("本次Hunt checker来源使用权已撤销");
    this.assertSource();
    this.options.assertCurrent();
    this.options.signal.throwIfAborted();
  }

  close(): Promise<void> {
    if (this.#closing !== undefined) return this.#closing;
    this.#stopRequested = true;
    this.#closing = (async () => {
      await Promise.allSettled([this.ready]);
      await this.#native?.close();
      this.#native?.assertClosed();
      this.#closed = true;
      this.released();
      this.options.progress();
    })();
    return this.#closing;
  }

  async drain(): Promise<void> {
    if (this.#closing === undefined) throw new Error("原Hunt检查尚未释放checker来源owner");
    await this.#closing;
    this.assertClosed();
  }

  assertClosed(): void {
    if (!this.#closed) throw new Error("本次Hunt checker来源物理资源尚未闭合");
    this.#native?.assertClosed();
  }
}

/** Constructing/binding this source never reads layout or launches setup/native helpers. */
export class HuntCheckerHostSource {
  readonly #registrations = new Set<HuntCheckerHostRegistration>();
  #dataDirectory: string | undefined;
  #stopping = false;

  constructor(private readonly manifestSHA256: string) {
    if (!/^[a-f0-9]{64}$/u.test(manifestSHA256))
      throw new Error("固定checker来源缺构建绑定的manifest身份");
  }

  bind(dataDirectory: string): void {
    if (
      this.#stopping ||
      this.#dataDirectory !== undefined ||
      !isAbsolute(dataDirectory) ||
      resolve(dataDirectory) !== dataDirectory
    )
      throw new Error("checker来源只能绑定本daemon唯一解析的数据根");
    this.#dataDirectory = dataDirectory;
  }

  acquire(options: Acquire): HuntCheckerHostRegistration {
    this.#assertAdmission();
    const dataDirectory = this.#dataDirectory;
    if (dataDirectory === undefined) throw new Error("checker来源缺原数据根");
    options.assertCurrent();
    options.signal.throwIfAborted();
    const original = new HuntCheckerHostRegistration(
      this.manifestSHA256,
      dataDirectory,
      options,
      () => {
        if (!this.#registrations.has(original)) throw new Error("原checker来源已释放本次Hunt注册");
      },
      () => {
        this.#registrations.delete(original);
      },
    );
    this.#registrations.add(original);
    return original;
  }

  #assertAdmission(): void {
    if (this.#stopping || this.#dataDirectory === undefined)
      throw new Error("原checker来源准入已关闭或缺同daemon数据根");
  }

  stop(): void {
    this.#stopping = true;
  }

  async drain(): Promise<void> {
    this.stop();
    await Promise.all([...this.#registrations].map((owner) => owner.drain()));
    if (this.#registrations.size !== 0) throw new Error("原checker来源仍持有未闭合Hunt资源");
  }

  get hasActiveWork(): boolean {
    return this.#registrations.size !== 0;
  }
}
