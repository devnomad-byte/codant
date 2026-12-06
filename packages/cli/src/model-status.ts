import type { ModelListItem } from "@codant/api/model-list-protocol";

/** Presentation shared by model list, setup and the live TUI bootstrap. */
export function describeModelStatus(
  model: ModelListItem,
  environment: "current-process" | "daemon" = "current-process",
): string {
  const source = model.credentialStatus?.source ?? model.credential;
  const credential = {
    env:
      environment === "daemon"
        ? "daemon 启动环境已配置，未验证（新 shell 需重启生效）"
        : "当前 CLI 环境已配置，未验证",
    "auth-file": "凭证文件已配置，未验证",
    keyring: "OS 钥匙串引用已配置，未验证",
    none: "配置为无需密钥",
    missing: "未配置密钥",
  }[source];
  const origin = {
    discovered: "目录发现，当前加载未知",
    manual: "用户手填",
    unrecorded: "来源未记录",
  }[model.modelOrigin ?? "unrecorded"];
  const budget = model.contextBudget?.source;
  const context =
    budget === "conservative-local"
      ? "本地保守预算"
      : budget === "configured"
        ? "配置预算"
        : "默认预算";
  const endpoint = model.endpointClass === "loopback" ? "；连接本机地址，实际推理位置未知" : "";
  const vision = model.capabilities.includes("vision") ? "图片已声明" : "图片未声明";
  return `${credential}；${origin}，${vision}，能力未实测；${context}${model.contextWindow} tokens，服务窗口未验证${endpoint}`;
}
