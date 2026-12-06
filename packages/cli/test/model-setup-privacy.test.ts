import { PassThrough } from "node:stream";
import type * as ProcessModule from "node:process";
import { stripVTControlCharacters } from "node:util";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import * as api from "@codant/api/model";
import type { ModelCredentials } from "@codant/api/model";
import { runModelCommand } from "../src/model.js";

type TestInput = PassThrough & {
  isTTY: boolean;
  isRaw: boolean;
  setRawMode: (raw: boolean) => void;
};
const tty = vi.hoisted(() => ({
  input: undefined as TestInput | undefined,
  output: undefined as PassThrough | undefined,
  error: undefined as PassThrough | undefined,
}));
const credentials = vi.hoisted(() => ({
  login: vi.fn<ModelCredentials["login"]>(async (provider, _secret, storage) => ({
    provider,
    operation: "login",
    storage,
    status: "completed",
    phase: "complete",
    backendOutcome: "saved",
    referenceCommitted: true,
    envOverrides: false,
  })),
  logout: vi.fn<ModelCredentials["logout"]>(async (provider) => ({
    provider,
    operation: "logout",
    storage: "auth-file",
    status: "completed",
    phase: "complete",
    backendOutcome: "deleted",
    referenceCommitted: true,
    envOverrides: false,
  })),
  hasActiveWork: false,
  drain: vi.fn<ModelCredentials["drain"]>(async () => undefined),
}));
vi.mock("node:process", async (importOriginal) => ({
  ...(await importOriginal<typeof ProcessModule>()),
  get stdin() {
    return tty.input;
  },
  get stdout() {
    return tty.output;
  },
  get stderr() {
    return tty.error;
  },
}));
vi.mock("@codant/api/model", () => ({
  listModelProviders: vi.fn(async () => [
    {
      id: "deepseek",
      type: "openai-chat-completions",
      baseUrl: "https://example.invalid",
      builtin: true,
      requiresCredential: true,
    },
    {
      id: "ollama",
      type: "openai-chat-completions",
      baseUrl: "http://127.0.0.1:11434/v1",
      builtin: true,
      requiresCredential: false,
    },
  ]),
  listModelsLocal: vi.fn(async () => ({
    models: [
      {
        alias: "existing",
        provider: "deepseek",
        model: "existing",
        wire: "openai-chat-completions",
        baseUrl: "https://example.invalid",
        credential: "auth-file",
        envNames: [],
        contextWindow: 128000,
        capabilities: [],
        isDefault: true,
      },
    ],
  })),
  discoverModels: vi.fn<typeof api.discoverModels>(async ({ provider } = {}) => ({
    reports: [
      {
        provider: provider ?? "deepseek",
        status: "unchanged",
        addedCount: 0,
        skippedNonChatCount: 0,
        added: [],
        skippedNonChat: [],
        truncated: false,
      },
    ],
    totals: { providers: 1, added: 0, skippedNonChat: 0, failed: 0 },
    configSource: "fixture/config.toml",
    truncated: false,
  })),
  createModelCredentials: vi.fn((): ModelCredentials => credentials),
  useModel: vi.fn(async () => undefined),
  modelConfigPaths: () => ({ config: "fixture/config.toml", auth: "fixture/auth.toml" }),
  testModel: vi.fn(),
  configureModelVision: vi.fn((): never => {
    throw new Error("Blank image declaration must preserve current configuration");
  }),
}));

let captured = "";
let input: TestInput;
let output: PassThrough;
let errorOutput: PassThrough;
let retained: AggregateError | undefined;
let cleanupStarted = false;
let inputErrors = 0,
  outputErrors = 0;
const work = new Map<Promise<unknown>, { settled: boolean; rejected: boolean; reason: unknown }>();
const closes: { stream: PassThrough; original: Promise<undefined>; state: { closed: boolean } }[] =
  [];
const answerListeners: ((chunk: Buffer) => void)[] = [];
const denied = vi.fn((): never => {
  throw new Error("External model setup request forbidden");
});
function own<T>(original: Promise<T>): Promise<T> {
  const state = { settled: false, rejected: false, reason: undefined as unknown };
  work.set(original, state);
  void original.then(
    () => {
      state.settled = true;
    },
    (reason: unknown) => {
      state.settled = true;
      state.rejected = true;
      state.reason = reason;
    },
  );
  return original;
}
function writeAnswer(value: string): Promise<undefined> {
  return own(
    new Promise<undefined>((resolve, reject) => {
      try {
        input.write(value, (error) => {
          if (error) reject(error);
          else resolve(undefined);
        });
      } catch (cause) {
        reject(cause);
      }
    }),
  );
}
beforeEach(() => {
  if (retained !== undefined) throw retained;
  expect(cleanupStarted).toBe(false);
  expect(work.size + closes.length + answerListeners.length).toBe(0);
  vi.clearAllMocks();
  vi.stubGlobal("fetch", denied);
  captured = "";
  input = Object.assign(new PassThrough(), {
    isTTY: true,
    isRaw: false,
    setRawMode(raw: boolean) {
      this.isRaw = raw;
    },
  });
  output = Object.assign(new PassThrough(), { isTTY: true, columns: 80, rows: 24 });
  errorOutput = new PassThrough();
  for (const stream of [input, output, errorOutput]) {
    const state = { closed: false };
    const original = new Promise<undefined>((resolve) => {
      stream.once("close", () => {
        state.closed = true;
        resolve(undefined);
      });
    });
    closes.push({ stream, original, state });
  }
  tty.input = input;
  tty.output = output;
  tty.error = errorOutput;
  output.on("data", (chunk: Buffer) => {
    captured += chunk.toString("utf8");
  });
  errorOutput.on("data", (chunk: Buffer) => {
    captured += chunk.toString("utf8");
  });
  vi.spyOn(process.stdout, "write").mockImplementation((chunk, encoding, callback) => {
    captured += String(chunk);
    const complete = typeof encoding === "function" ? encoding : callback;
    complete?.(null);
    return true;
  });
  vi.spyOn(process.stderr, "write").mockImplementation((chunk, encoding, callback) => {
    captured += String(chunk);
    const complete = typeof encoding === "function" ? encoding : callback;
    complete?.(null);
    return true;
  });
});
afterEach(async () => {
  if (retained !== undefined) throw retained;
  if (cleanupStarted) throw new Error("Original model setup cleanup already started");
  cleanupStarted = true;
  try {
    for (const [original, state] of work) {
      if (!state.settled) throw new Error("Original model setup work pending", { cause: original });
      if (state.rejected) throw state.reason;
    }
    expect(input.isRaw).toBe(false);
    expect(input.listenerCount("error")).toBe(inputErrors);
    expect(output.listenerCount("error")).toBe(outputErrors);
    for (const { stream, state } of closes)
      expect(stream.listenerCount("close")).toBe(state.closed ? 0 : 1);
    expect(denied).not.toHaveBeenCalled();
    for (const listener of answerListeners) output.removeListener("data", listener);
    for (const { stream } of closes) {
      if (!stream.destroyed) stream.destroy();
    }
    for (const { stream, original, state } of closes) {
      await original;
      expect(state.closed).toBe(true);
      expect(stream.closed).toBe(true);
    }
  } catch (cause) {
    retained = new AggregateError([cause], "Original model setup fixture retained", { cause });
    throw retained;
  }
  tty.input = tty.output = tty.error = undefined;
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  work.clear();
  closes.length = answerListeners.length = 0;
  cleanupStarted = false;
});

function answer(provider: string, key: string, interrupt?: "ctrl-c" | "eof" | "error"): void {
  inputErrors = input.listenerCount("error");
  outputErrors = output.listenerCount("error");
  const done = new Set<string>();
  const listener = (chunk: Buffer): void => {
    const text = stripVTControlCharacters(chunk.toString("utf8"));
    for (const [prompt, value] of [
      ["厂商: ", provider],
      ["key: ", key],
      ["设为默认", ""],
      ["图片能力（on=声明/off=撤销；回车=保留）: ", ""],
    ]) {
      if (!text.includes(prompt ?? "") || done.has(prompt ?? "")) continue;
      done.add(prompt ?? "");
      void own(
        new Promise<undefined>((resolve, reject) => {
          setImmediate(() => {
            try {
              if (prompt === "key: " && interrupt !== undefined) {
                void writeAnswer(key);
                if (interrupt === "ctrl-c") void writeAnswer("\u0003");
                else if (interrupt === "eof") input.push(null);
                else input.emit("error", new Error("fixture input failed"));
              } else void writeAnswer(`${value ?? ""}\r`);
              resolve(undefined);
            } catch (cause) {
              reject(cause);
            }
          });
        }),
      );
    }
  };
  answerListeners.push(listener);
  output.on("data", listener);
}

describe("model setup and login use native hidden input", () => {
  it("does not echo a secret and can select an existing model when discovery adds nothing", async () => {
    const secret = "dummy-private-key";
    answer("deepseek", secret);
    const command = own(runModelCommand(["setup"]));
    expect(await command).toBe(0);
    await Promise.all(work.keys());
    expect(credentials.login).toHaveBeenCalledWith("deepseek", secret, "auth-file", {});
    expect(credentials.drain).toHaveBeenCalledTimes(1);
    expect(api.useModel).toHaveBeenCalledWith("existing");
    expect(vi.mocked(api.discoverModels).mock.calls).toEqual([[{ provider: "deepseek" }]]);
    expect(api.configureModelVision).not.toHaveBeenCalled();
    expect(api.testModel).not.toHaveBeenCalled();
    expect(captured).toContain("图片能力保留原声明，未实测");
    expect(captured).not.toContain(secret);
    expect(captured).not.toContain("终端会回显");
    expect(input.isRaw).toBe(false);
    expect(stripVTControlCharacters(captured).replace(/\r/g, "")).toMatchInlineSnapshot(`
      "模型发现由已运行的 daemon 使用其配置、环境变量与凭证执行；不会继承当前 CLI 新增的环境变量。请先运行 codant serve。
      选择厂商（回车=deepseek）：deepseek / ollama
      厂商: deepseek
      连接端点：https://example.invalid
      key: 
      凭证文件保存已确认（明文文件模式）。
      正在读取模型列表…
      Daemon配置："fixture/config.toml"
      deepseek：服务目录已读取，已有别名保留
      统计：1个厂商，已新增0个模型，跳过0个非对话模型，0个厂商失败。
      现有别名和默认配置保留；可用 model use 选择，model test 验证所选连接。
        existing  凭证文件已配置，未验证；来源未记录，图片未声明，能力未实测；默认预算128000 tokens，服务窗口未验证
      此前模型发现可能已保存配置；以下默认模型与图片能力选择将在输入有效后提交。
      设为默认（回车=existing）: 
      图片能力（on=声明/off=撤销；回车=保留）:\u0020
      完成。默认模型：existing。图片能力保留原声明，未实测。运行 codant model test 验证普通连接，model test --vision 显式检测固定图片。
      "
    `);
  });

  it("interactive login accepts a key without echo or creating key.txt", async () => {
    answer("deepseek", "dummy-login-key");
    expect(await runModelCommand(["login", "deepseek"])).toBe(0);
    expect(credentials.login).toHaveBeenCalledWith("deepseek", "dummy-login-key", "auth-file", {});
    expect(credentials.drain).toHaveBeenCalledTimes(1);
    expect(captured).toContain("明文保存在本地认证文件");
    expect(captured.indexOf("明文保存在本地认证文件")).toBeLessThan(captured.indexOf("key: "));
    expect(captured).not.toContain("dummy-login-key");
    expect(captured).not.toContain("key.txt");
    expect(input.isRaw).toBe(false);
  });

  it("keyring login keeps the selected backend without a file-mode warning", async () => {
    answer("deepseek", "dummy-keyring-key");
    expect(await runModelCommand(["login", "deepseek", "--keyring"])).toBe(0);
    expect(credentials.login).toHaveBeenCalledWith("deepseek", "dummy-keyring-key", "keyring", {});
    expect(captured).toContain("OS 钥匙串保存与凭证引用提交均已确认");
    expect(captured).not.toContain("明文保存在本地认证文件");
    expect(captured).not.toContain("dummy-keyring-key");
  });

  it("stdin login warns about plaintext without echoing the key", async () => {
    input.isTTY = false;
    const command = own(runModelCommand(["login", "deepseek"]));
    await writeAnswer("dummy-pipe-key");
    input.end();
    expect(await command).toBe(0);
    expect(credentials.login).toHaveBeenCalledWith("deepseek", "dummy-pipe-key", "auth-file", {});
    expect(captured).toContain("明文保存在本地认证文件");
    expect(captured).not.toContain("dummy-pipe-key");
  });

  it("does not read or save a piped key when the warning cannot be written", async () => {
    input.isTTY = false;
    errorOutput._write = (_chunk, _encoding, callback) => {
      callback(new Error("fixture warning output failed"));
    };
    await expect(runModelCommand(["login", "deepseek"])).rejects.toThrow(
      "无法显示明文存储提示，未读取或保存密钥",
    );
    expect(credentials.login).not.toHaveBeenCalled();
    expect(api.createModelCredentials).not.toHaveBeenCalled();
  });

  it.each(["prompt", "newline"] as const)(
    "waits for the actual secret %s output callback before saving",
    async (part) => {
      let didWrite: (() => void) | undefined;
      const written = new Promise<void>((resolve) => {
        didWrite = resolve;
      });
      let release: ((error?: Error | null) => void) | undefined;
      const nativeWrite = output._write.bind(output);
      output._write = (chunk: Buffer, encoding, callback) => {
        nativeWrite(chunk, encoding, (error) => {
          const text = chunk.toString("utf8");
          if (part === "prompt" ? text.endsWith("key: ") : text === "\n") {
            release = callback;
            didWrite?.();
          } else callback(error);
        });
      };
      // Observe a broken baseline's late error without leaking it outside this fixture.
      output.on("error", () => undefined);
      answer("deepseek", "dummy-late-output-key");
      const command = runModelCommand(["login", "deepseek"]).then(
        (code) => ({ code }),
        (error: unknown) => ({ error }),
      );
      await written;
      await new Promise<void>((resolve) => setImmediate(resolve));
      const savedBeforeWriteSettled = credentials.login.mock.calls.length > 0;
      release?.(new Error("fixture output failed"));
      const result = await command;
      expect(savedBeforeWriteSettled).toBe(false);
      expect(result).toMatchObject({ error: expect.any(Error) });
      expect(credentials.login).not.toHaveBeenCalled();
      expect(api.createModelCredentials).not.toHaveBeenCalled();
    },
  );

  it.each(["ctrl-c", "eof", "error"] as const)(
    "%s cannot save partial secret input",
    async (interrupt) => {
      answer("deepseek", "dummy-partial-key", interrupt);
      await expect(runModelCommand(["setup"])).rejects.toThrow();
      expect(credentials.login).not.toHaveBeenCalled();
      expect(api.createModelCredentials).not.toHaveBeenCalled();
      expect(captured).not.toContain("dummy-partial-key");
      expect(input.isRaw).toBe(false);
      expect(input.listenerCount("error")).toBe(0);
    },
  );

  it("auth:none setup skips credential entry and uses its existing models", async () => {
    vi.mocked(api.listModelsLocal).mockResolvedValueOnce({
      models: [
        {
          alias: "local",
          provider: "ollama",
          model: "local",
          wire: "openai-chat-completions",
          baseUrl: "http://127.0.0.1:11434/v1",
          credential: "none",
          envNames: [],
          contextWindow: 4096,
          capabilities: [],
          isDefault: true,
          credentialStatus: { source: "none", verification: "configured-unverified" },
          contextBudget: { source: "conservative-local", serviceVerified: false },
          endpointClass: "loopback",
          inferenceLocation: "unknown",
        },
      ],
    });
    answer("ollama", "unused-dummy-key");
    const command = own(runModelCommand(["setup"]));
    expect(await command).toBe(0);
    await Promise.all(work.keys());
    expect(credentials.login).not.toHaveBeenCalled();
    expect(api.createModelCredentials).not.toHaveBeenCalled();
    expect(credentials.drain).not.toHaveBeenCalled();
    expect(captured).not.toContain("key: ");
    expect(api.useModel).toHaveBeenCalledWith("local");
    expect(vi.mocked(api.discoverModels).mock.calls).toEqual([[{ provider: "ollama" }]]);
    expect(api.configureModelVision).not.toHaveBeenCalled();
    expect(api.testModel).not.toHaveBeenCalled();
    expect(captured).not.toContain("unused-dummy-key");
    expect(captured).toContain("图片能力保留原声明，未实测");
    expect(stripVTControlCharacters(captured)).toContain("完成。默认模型：local");
  });
});
