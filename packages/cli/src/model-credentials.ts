import { stderr as errorOutput, stdin as input } from "node:process";

import {
  listModelProviders,
  createModelCredentials,
  type CredentialMutationResult,
} from "@codant/api/model";

import { writeExecOutput } from "./exec-output.js";
import { askModelQuestion } from "./model-prompt.js";

/** Each command waits for the original API credential owner; failures never change storage. */
export async function loginCommand(rest: readonly string[]): Promise<number> {
  const providers = rest.filter((arg) => !arg.startsWith("--"));
  if (
    providers.length !== 1 ||
    rest.some((arg) => arg.startsWith("--") && arg !== "--keyring") ||
    rest.filter((arg) => arg === "--keyring").length > 1
  ) {
    process.stderr.write(
      "用法: codant model login <厂商> [--keyring]；--keyring 不会自动改存明文。\n",
    );
    return 1;
  }
  const provider = providers[0];
  const selected = (await listModelProviders()).find((item) => item.id === provider);
  if (selected === undefined) {
    process.stderr.write("厂商未配置；先运行 codant model providers 查看或添加连接。\n");
    return 1;
  }
  const useKeyring = rest.includes("--keyring");
  const notice =
    "注意：密钥将明文保存在本地认证文件，旧备份可能含密钥；可加 --keyring 使用系统凭证库。\n";
  if (!useKeyring && !input.isTTY) {
    try {
      await writeExecOutput(errorOutput, notice);
    } catch (cause) {
      throw new Error("无法显示明文存储提示，未读取或保存密钥。", { cause });
    }
  }
  const key = (
    input.isTTY
      ? await askModelQuestion(useKeyring ? "key: " : `${notice}key: `, true)
      : await readSecretStdin()
  ).trim();
  if (!key || Buffer.byteLength(key, "utf8") > 16384) {
    process.stderr.write("密钥为空或超过16KiB，未保存。\n");
    return 1;
  }
  const owner = createModelCredentials();
  try {
    const result = await owner.login(
      selected.id,
      key,
      useKeyring ? "keyring" : "auth-file",
      selected.apiKeyEnv === undefined ? {} : { apiKeyEnv: selected.apiKeyEnv },
    );
    const exitCode = reportCredentialResult(result);
    if (owner.hasActiveWork)
      process.stderr.write("正在等待原凭证操作的进程或原生回调收束；不会重试。\n");
    return exitCode;
  } finally {
    await owner.drain();
  }
}

export async function logoutCommand(rest: readonly string[]): Promise<number> {
  const provider = rest[0];
  if (
    rest.length !== 1 ||
    provider === undefined ||
    provider.length === 0 ||
    provider.startsWith("--") ||
    Buffer.byteLength(provider, "utf8") > 512 ||
    /[\u0000-\u001f\u007f]/u.test(provider)
  ) {
    process.stderr.write("用法: codant model logout <厂商>\n");
    return 1;
  }
  let apiKeyEnv: string | undefined;
  try {
    apiKeyEnv = (await listModelProviders()).find((item) => item.id === provider)?.apiKeyEnv;
  } catch {
    process.stderr.write("模型配置暂不可读；仍按原凭证厂商注销，环境变量保持原样。\n");
  }
  const owner = createModelCredentials();
  try {
    const result = await owner.logout(provider, apiKeyEnv === undefined ? {} : { apiKeyEnv });
    const exitCode = reportCredentialResult(result);
    if (owner.hasActiveWork)
      process.stderr.write("正在等待原凭证操作的进程或原生回调收束；不会重试。\n");
    return exitCode;
  } finally {
    await owner.drain();
  }
}

/** Safe public phase receipt, shared by login, logout and setup. Never echo backend errors. */
export function reportCredentialResult(result: CredentialMutationResult): number {
  if (result.envOverrides) process.stdout.write("环境变量仍优先生效；本次操作未改变环境变量。\n");
  if (result.status !== "completed") {
    if (
      result.status === "failed" &&
      result.error?.code === "readonly" &&
      result.backendOutcome === "unmodified" &&
      !result.referenceCommitted
    ) {
      process.stderr.write(
        "认证文件 auth.toml 具有只读属性，本次未修改凭证。确认有权修改后，可解除只读属性再重试。\n",
      );
      return 1;
    }
    const state =
      result.status === "unknown"
        ? "原操作结果尚未确认"
        : result.status === "failed"
          ? "操作未完成，后端未修改"
          : "操作仅部分完成";
    process.stderr.write(
      `${state}（${result.phase}，后端${result.backendOutcome}，` +
        `引用${result.referenceCommitted ? "已提交" : "未提交"}）。不自动重试；` +
        "请核查 OS 钥匙串和凭证文件后再决定下一步。\n",
    );
    return 1;
  }
  process.stdout.write(
    result.operation === "logout"
      ? "凭证记录已确认注销。\n"
      : result.storage === "keyring"
        ? "OS 钥匙串保存与凭证引用提交均已确认。\n"
        : "凭证文件保存已确认（明文文件模式）。\n",
  );
  return 0;
}

function readSecretStdin(): Promise<string> {
  return new Promise((resolve, reject) => {
    if (input.readableEnded || input.destroyed) {
      reject(new Error("标准输入已关闭，未保存密钥。"));
      return;
    }
    const chunks: Buffer[] = [];
    let bytes = 0;
    const release = (): void => {
      input.removeListener("data", collect);
      input.removeListener("end", end);
      input.removeListener("error", fail);
      input.removeListener("close", close);
    };
    const wipe = (): void => {
      for (const chunk of chunks) chunk.fill(0);
    };
    const collect = (chunk: Buffer | string): void => {
      const copy = Buffer.from(chunk);
      bytes += copy.length;
      if (bytes > 16384) {
        copy.fill(0);
        release();
        wipe();
        input.pause();
        reject(new Error("标准输入密钥超过16KiB，未保存。"));
      } else chunks.push(copy);
    };
    const end = (): void => {
      release();
      const joined = Buffer.concat(chunks);
      try {
        resolve(new TextDecoder("utf-8", { fatal: true }).decode(joined));
      } catch {
        reject(new Error("标准输入不是有效 UTF-8，未保存。"));
      } finally {
        joined.fill(0);
        wipe();
      }
    };
    const fail = (): void => {
      release();
      wipe();
      reject(new Error("标准输入失败，未保存密钥。"));
    };
    const close = (): void => {
      if (!input.readableEnded) fail();
    };
    input.on("data", collect);
    input.once("end", end);
    input.once("error", fail);
    input.once("close", close);
  });
}
