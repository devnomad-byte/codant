import { ConfigError } from "./types.js";

export type ModelEndpointClass = "loopback" | "remote";

export interface ResolvedModelEndpoint {
  readonly baseUrl: string;
  readonly endpointClass: ModelEndpointClass;
  readonly inferenceLocation: "unknown";
}

/** Configured address only; a loopback service may itself proxy a cloud model. */
export function resolveModelEndpoint(baseUrl: string): ResolvedModelEndpoint {
  if (
    !/^https?:\/\//i.test(baseUrl) ||
    [...baseUrl].some((character) => {
      const code = character.charCodeAt(0);
      return code <= 32 || code === 127;
    }) ||
    baseUrl.includes("\\") ||
    baseUrl.includes("?") ||
    baseUrl.includes("#")
  )
    throw new ConfigError("模型端点须为明确的 HTTP(S) 地址，不能包含认证信息、查询或片段");
  let endpoint: URL;
  try {
    endpoint = new URL(baseUrl);
  } catch {
    throw new ConfigError("模型端点地址无效；请检查可信用户配置");
  }
  const authority = baseUrl.slice(baseUrl.indexOf("://") + 3).split("/", 1)[0];
  if (
    authority?.includes("@") ||
    endpoint.username !== "" ||
    endpoint.password !== "" ||
    endpoint.hostname === ""
  )
    throw new ConfigError("模型端点不能包含认证信息；请使用独立凭证配置");
  const host = endpoint.hostname.toLowerCase().replace(/\.$/, "");
  const loopback =
    host === "localhost" ||
    host === "[::1]" ||
    /^127\.\d+\.\d+\.\d+$/.test(host) ||
    /^\[::ffff:7f[0-9a-f]{2}:[0-9a-f]{1,4}\]$/.test(host);
  return Object.freeze({
    baseUrl: endpoint.href.replace(/\/+$/, ""),
    endpointClass: loopback ? "loopback" : "remote",
    inferenceLocation: "unknown",
  });
}
