import { createConnection } from "node:net";

import { runtimePaths } from "@codant/core/platform";
import { authFilePath } from "@codant/core/model";
import { configFilePath } from "@codant/core/model";
import { BUILTIN_PROVIDERS } from "@codant/core/model";
import { getBuiltinModelSuggestions } from "@codant/core/model";
import { loadUserConfig } from "@codant/core/model";
import { ModelClient } from "@codant/core/model";
import { setDefaultModel } from "@codant/core/model";
import { configureModelVision as configureModelVisionConfig } from "@codant/core/model";
import { loginCredential, logoutCredential } from "@codant/core/model";
import type { CredentialMutationResult } from "@codant/core/model";
import { CredentialManager } from "@codant/core/model";
import { createModelStatusClient } from "./model-status-client.js";
import { projectModelList } from "./model-list-protocol.js";
import type { ModelListResponse } from "./model-list-protocol.js";
import { createModelDiscoveryClient } from "./model-discovery-client.js";
import {
  modelDiscoverParamsSchema,
  type ModelDiscoverResponse,
} from "./model-discovery-protocol.js";

import { JsonLineDecoder } from "./framing.js";
import {
  PROTOCOL_VERSION,
  responseSchema,
  modelTestParamsSchema,
  modelTestResponseSchema,
} from "./protocol.js";
import type { ModelTestResponse } from "./protocol.js";

class ModelRequestError extends Error {
  constructor(
    readonly code: number,
    message: string,
  ) {
    super(message);
  }
}

/** daemon 中介的模型方法（命令=API 薄封装，PRD 5.2）。 */
async function callModelMethod<T>(
  method: string,
  params: Record<string, unknown>,
  dataDirectory?: string,
  timeoutMs = 15_000,
): Promise<T> {
  const endpoint = runtimePaths(dataDirectory).endpoint;
  return new Promise<T>((resolve, reject) => {
    const socket = createConnection(endpoint);
    const decoder = new JsonLineDecoder();
    let stage: "initialize" | "call" = "initialize";
    let settled = false;
    const timer = setTimeout(
      () =>
        fail(new Error(`Daemon request timed out after ${Math.round(timeoutMs / 1000)} seconds`)),
      timeoutMs,
    );
    const fail = (error: Error): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      reject(error);
    };
    socket.once("error", (error) =>
      fail(new Error(`Cannot connect to daemon; run codant serve first. ${error.message}`)),
    );
    socket.once("close", () => {
      clearTimeout(timer);
      if (!settled)
        fail(new Error("Daemon disconnected before replying; read outcome unconfirmed"));
    });
    socket.once("connect", () => {
      socket.write(
        JSON.stringify({
          jsonrpc: "2.0",
          id: "init",
          method: "daemon/initialize",
          params: { protocolVersion: PROTOCOL_VERSION },
        }) + "\n",
      );
    });
    socket.on("data", (chunk: Buffer) => {
      try {
        for (const frame of decoder.push(chunk)) {
          if (settled) return;
          const message: unknown = JSON.parse(frame);
          if (
            message !== null &&
            typeof message === "object" &&
            !Array.isArray(message) &&
            "jsonrpc" in message &&
            message.jsonrpc === "2.0" &&
            "method" in message &&
            typeof message.method === "string" &&
            !("id" in message)
          )
            continue;
          const response = responseSchema.parse(message);
          if (response.id !== (stage === "initialize" ? "init" : "call")) {
            fail(new Error("Unexpected daemon response identity; read outcome unconfirmed"));
            return;
          }
          if ("error" in response) {
            fail(
              stage === "call"
                ? new ModelRequestError(
                    response.error.code,
                    `Daemon rejected request (${response.error.code}): ${response.error.message}`,
                  )
                : new Error("Daemon initialization rejected; no model request submitted"),
            );
            return;
          }
          if (stage === "initialize") {
            stage = "call";
            socket.write(JSON.stringify({ jsonrpc: "2.0", id: "call", method, params }) + "\n");
          } else {
            settled = true;
            clearTimeout(timer);
            socket.end();
            resolve(response.result as T);
          }
        }
      } catch (error) {
        fail(error instanceof Error ? error : new Error("Invalid daemon response"));
      }
    });
  });
}

export function listModels(dataDirectory?: string): Promise<ModelListResponse> {
  return createModelStatusClient({
    call: (method, params) => callModelMethod(method, params, dataDirectory),
    isCurrent: () => true,
    rpcCode: (error) => (error instanceof ModelRequestError ? error.code : undefined),
  }).list();
}

/** Current-process configuration and environment; no daemon start or keyring secret retrieval. */
export async function listModelsLocal(): Promise<ModelListResponse> {
  const client = new ModelClient();
  try {
    return projectModelList(await client.list(), true);
  } finally {
    await client.drain();
  }
}

export async function testModel(
  options: { model?: string; dataDirectory?: string; check?: "vision" } = {},
): Promise<ModelTestResponse> {
  const { dataDirectory, ...params } = options;
  const input = modelTestParamsSchema.parse(params);
  // 原启动准备最多 60s，四项各 30s，另留 30s 给绑定与传输；不延长单项检查。
  let raw: unknown;
  try {
    raw = await callModelMethod<unknown>("model/test", input, dataDirectory, 210_000);
  } catch (cause) {
    if (
      input.check === "vision" &&
      cause instanceof ModelRequestError &&
      (cause.code === -32601 || cause.code === -32602)
    )
      throw new Error("Daemon不支持图片专项检测；请升级daemon后重试，未回退普通检查。", { cause });
    throw cause;
  }
  const report = modelTestResponseSchema.parse(raw);
  if (
    input.check === "vision" &&
    (report.checks.length !== 1 || report.checks[0]?.check !== "vision")
  )
    throw new Error("Daemon未返回唯一图片专项结果；请升级daemon后重试，未回退普通检查。");
  return report;
}

// —— 本地配置与凭证管理；模型HTTP发现统一经过原daemon。 ——

export interface ModelCredentials {
  readonly hasActiveWork: boolean;
  login(
    provider: string,
    secret: string,
    storage: "auth-file" | "keyring",
    options?: { apiKeyEnv?: string },
  ): Promise<CredentialMutationResult>;
  logout(provider: string, options?: { apiKeyEnv?: string }): Promise<CredentialMutationResult>;
  drain(): Promise<void>;
}

/** The caller retains this exact owner, reports its phase, then waits for physical settlement. */
export function createModelCredentials(options: { authFile?: string } = {}): ModelCredentials {
  const owner = new CredentialManager(options);
  return {
    get hasActiveWork() {
      return owner.hasActiveWork;
    },
    login: (provider, secret, storage, settings) =>
      owner.login(provider, secret, storage, settings),
    logout: (provider, settings) => owner.logout(provider, settings),
    drain: () => owner.drain(),
  };
}

export function loginModelCredential(
  provider: string,
  secret: string,
  storage: "auth-file" | "keyring",
  options: { authFile?: string; apiKeyEnv?: string } = {},
): Promise<CredentialMutationResult> {
  return loginCredential(provider, secret, storage, options);
}

export function logoutModelCredential(
  provider: string,
  options: { authFile?: string; apiKeyEnv?: string } = {},
): Promise<CredentialMutationResult> {
  return logoutCredential(provider, options);
}
export type { CredentialMutationResult } from "@codant/core/model";

/** Existing explicit file-mode API remains a confirmed-only write. */
export async function writeModelAuth(
  provider: string,
  apiKey: string,
  authFile?: string,
): Promise<void> {
  const result = await loginModelCredential(
    provider,
    apiKey,
    "auth-file",
    authFile === undefined ? {} : { authFile },
  );
  if (result.status !== "completed")
    throw new Error(result.error?.message ?? "凭证引用写入尚未确认，请检查当前状态，不自动重试。");
}

export async function discoverModels(
  options: {
    provider?: string;
    dataDirectory?: string;
    configFile?: string;
    authFile?: string;
  } = {},
): Promise<ModelDiscoverResponse> {
  if (Object.hasOwn(options, "configFile") || Object.hasOwn(options, "authFile"))
    return Promise.reject(
      new Error("模型发现使用 daemon 的配置与凭证；不接受客户端 configFile/authFile 路径。"),
    );
  const input = modelDiscoverParamsSchema.parse(
    options.provider === undefined ? {} : { provider: options.provider },
  );
  return new Promise<ModelDiscoverResponse>((resolve, reject) => {
    const socket = createConnection(runtimePaths(options.dataDirectory).endpoint);
    const decoder = new JsonLineDecoder();
    let settled = false;
    let submitted = false;
    let sequence = 0;
    let pending:
      { id: string; resolve(value: unknown): void; reject(error: Error): void } | undefined;
    const fail = (error: Error): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      pending?.reject(error);
      pending = undefined;
      socket.destroy();
      reject(error);
    };
    const unconfirmed = (): Error =>
      new Error(
        submitted
          ? "模型发现结果未确认；请检查 daemon 配置，不自动重发。"
          : "Daemon连接或协商未完成；模型发现未发送，请先运行 codant serve。",
      );
    // Includes connection establishment, negotiation and the original discovery request.
    const timer = setTimeout(() => fail(unconfirmed()), 130_000);
    const client = createModelDiscoveryClient({
      isCurrent: () => !settled && !socket.destroyed,
      call: (method, params) =>
        new Promise<unknown>((accept, decline) => {
          if (settled || pending !== undefined) {
            decline(new Error("模型发现连接不可用；未重发请求。"));
            return;
          }
          const id = String(++sequence);
          pending = { id, resolve: accept, reject: decline };
          try {
            if (method === "model/discover") submitted = true;
            socket.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
          } catch (error) {
            fail(error instanceof Error ? error : unconfirmed());
          }
        }),
    });
    socket.once("error", () => fail(unconfirmed()));
    socket.once("close", () => fail(unconfirmed()));
    socket.once("connect", () => {
      void client.discover(input).then(
        (result) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          socket.end();
          resolve(result);
        },
        (error: unknown) => fail(error instanceof Error ? error : unconfirmed()),
      );
    });
    socket.on("data", (chunk: Buffer) => {
      try {
        for (const frame of decoder.push(chunk)) {
          if (settled) return;
          const message: unknown = JSON.parse(frame);
          if (
            message !== null &&
            typeof message === "object" &&
            !Array.isArray(message) &&
            "jsonrpc" in message &&
            message.jsonrpc === "2.0" &&
            "method" in message &&
            typeof message.method === "string" &&
            !("id" in message)
          )
            continue;
          const response = responseSchema.parse(message);
          if (pending === undefined || response.id !== pending.id) {
            fail(unconfirmed());
            return;
          }
          const request = pending;
          pending = undefined;
          if ("error" in response)
            request.reject(new ModelRequestError(response.error.code, response.error.message));
          else request.resolve(response.result);
        }
      } catch (error) {
        fail(error instanceof Error ? error : unconfirmed());
      }
    });
  });
}

/** Read-only suggestions use the existing catalog and never access credentials or endpoints. */
export function getModelSuggestions(provider: string): readonly string[] {
  return getBuiltinModelSuggestions(provider);
}

export function useModel(alias: string, configFile?: string): Promise<void> {
  return setDefaultModel(alias, configFile);
}

/** Local trusted configuration only; this query never constructs a credential/model client. */
export async function readModelVision(alias: string): Promise<{ alias: string; vision: boolean }> {
  const config = await loadUserConfig();
  const model =
    typeof alias === "string" && Object.hasOwn(config.models, alias)
      ? config.models[alias]
      : undefined;
  if (model === undefined) throw new Error(`模型 '${alias}' 不存在；可用别名见 codant model list`);
  return { alias, vision: model.capabilities?.includes("vision") === true };
}

export function configureModelVision(
  alias: string,
  enabled: boolean,
  options: { makeDefault?: boolean } = {},
): Promise<void> {
  return configureModelVisionConfig(alias, enabled, options);
}

export interface ProviderSummary {
  readonly id: string;
  readonly type: string;
  readonly baseUrl: string;
  readonly apiKeyEnv?: string;
  readonly builtin: boolean;
  readonly requiresCredential: boolean;
}

/** 厂商清单（v1.3）：内置预设+用户自定义，加厂商的入口视图。 */
export async function listModelProviders(configFile?: string): Promise<ProviderSummary[]> {
  const config = await loadUserConfig(configFile);
  const summaries: ProviderSummary[] = [];
  for (const [id, provider] of Object.entries(config.providers)) {
    summaries.push({
      id,
      type: provider.type,
      baseUrl: provider.base_url,
      ...(provider.api_key_env !== undefined ? { apiKeyEnv: provider.api_key_env } : {}),
      builtin: id in BUILTIN_PROVIDERS,
      requiresCredential: provider.auth !== "none",
    });
  }
  return summaries;
}

/** 配置/凭证文件位置（提示信息用；密钥本体永不打印）。 */
export function modelConfigPaths(): { config: string; auth: string } {
  return { config: configFilePath(), auth: authFilePath() };
}
