import type {
  ModelSetupProvider,
  ModelSetupSnapshot,
  ModelSetupProvidersResponse,
  ModelSetupModelsResponse,
} from "@codant/api/model-setup-protocol";
export type SetupStep =
  | "providers"
  | "wire"
  | "endpoint"
  | "auth"
  | "target"
  | "credential"
  | "secret"
  | "models"
  | "model"
  | "context"
  | "output"
  | "chat"
  | "vision"
  | "review"
  | "alias"
  | "default"
  | "storage"
  | "save"
  | "result";
export interface SetupChoice {
  readonly id: string;
  readonly text: string;
}
export type SetupNotice = readonly [chinese: string, english: string];
export interface ModelSetupView {
  readonly owner: object;
  readonly ascii: boolean;
  readonly step: SetupStep;
  readonly heading: string;
  readonly details: readonly string[];
  readonly choices: readonly SetupChoice[];
  readonly selected: number;
  readonly scroll: number;
  readonly followSelection: boolean;
  readonly available: boolean;
  readonly busy: boolean;
  readonly field:
    { readonly owner: object; readonly label: string; readonly display: string } | undefined;
}
const setupHeadings: Record<SetupStep, readonly [string, string]> = {
  providers: ["选择服务", "Choose a provider"],
  wire: ["自定义协议", "Custom protocol"],
  endpoint: ["自定义端点", "Custom endpoint"],
  auth: ["鉴权方式", "Authentication"],
  target: ["确认实际目的地", "Confirm destination"],
  credential: ["凭证来源", "Credential source"],
  secret: ["输入隐藏凭证", "Enter credential"],
  models: ["模型目录", "Model catalog"],
  model: ["手填真实型号", "Enter model ID"],
  context: ["上下文窗口", "Context window"],
  output: ["输出上限", "Output limit"],
  chat: ["Chat输出字段", "Chat output field"],
  vision: ["单独图片检测", "Image check"],
  review: ["显式测试", "Run connection checks"],
  alias: ["保存别名", "Model alias"],
  default: ["默认模型", "Default model"],
  storage: ["凭证存储", "Credential storage"],
  save: ["确认保存", "Confirm save"],
  result: ["提交结果", "Save result"],
};
export function setupHeading(step: SetupStep, ascii: boolean): string {
  return setupHeadings[step][ascii ? 1 : 0];
}
export const setupFields = new Set<SetupStep>([
  "endpoint",
  "secret",
  "model",
  "context",
  "output",
  "alias",
]);
export function modelSetupChoices(input: {
  step: SetupStep;
  ascii: boolean;
  snapshot: ModelSetupSnapshot | undefined;
  unknown: boolean;
  providers: ModelSetupProvidersResponse | undefined;
  models: ModelSetupModelsResponse | undefined;
  provider: ModelSetupProvider | undefined;
  providerPages: number;
  modelPages: number;
}): SetupChoice[] {
  const { step, ascii, snapshot, unknown, providers, models, provider, providerPages, modelPages } =
    input;
  const choice = (id: string, chinese: string, english = chinese): SetupChoice => ({
    id,
    text: ascii ? english : chinese,
  });
  const separator = ascii ? " / " : " · ";
  if (unknown || snapshot?.operation?.settled === false)
    return [choice("query", "查询原操作（不重发）", "Check original operation (no retry)")];
  switch (step) {
    case "providers":
      return [
        ...(providers?.providers ?? []).map((p, i) =>
          choice(`provider:${i}`, [p.provider, p.source, p.wire].join(separator)),
        ),
        choice("custom", "自定义服务", "Custom provider"),
        ...(providers?.nextCursor
          ? [choice("providerNext", "下一页服务", "Next provider page")]
          : []),
        ...(providerPages > 1
          ? [choice("providerPrev", "上一页服务", "Previous provider page")]
          : []),
        choice("reload", "重读服务", "Reload providers"),
      ];
    case "wire":
      return ["openai-chat-completions", "anthropic-messages", "openai-responses"].map((id) =>
        choice(id, id),
      );
    case "auth":
      return [
        choice("authKey", "需要凭证", "Credential required"),
        choice("authNone", "明确无需凭证（本地服务）", "No credential (local service)"),
      ];
    case "target":
      return [
        choice(
          "targetConfirmed",
          "确认已展示的规范端点与协议",
          "Confirm this endpoint and protocol",
        ),
      ];
    case "credential":
      return [
        ...(provider?.credential === "available"
          ? [
              choice(
                "configured",
                "复用此原连接已有凭证（不换key）",
                "Use the existing credential for this connection",
              ),
            ]
          : []),
        choice("newKey", "输入新凭证，保存为新连接", "Enter a new credential for a new connection"),
      ];
    case "models":
      return [
        ...(models?.models ?? []).map((id, i) => choice(`model:${i}`, id)),
        choice("manual", "手填真实型号", "Enter model ID"),
        choice("discover", "显式发现 /models（只读）", "Discover /models (read only)"),
        ...(models?.nextCursor ? [choice("modelNext", "下一页型号", "Next model page")] : []),
        ...(modelPages > 1 ? [choice("modelPrev", "上一页型号", "Previous model page")] : []),
      ];
    case "chat":
      return [
        choice("chatDefault", "沿既有默认输出字段", "Use the default output field"),
        choice("max_tokens", "max_tokens"),
        choice("max_completion_tokens", "max_completion_tokens"),
      ];
    case "vision":
      return [
        choice("visionNo", "仅固定四项，不检测图片", "Run the four standard checks"),
        choice(
          "visionYes",
          "另加固定图片检测（不上传附件）",
          "Also test a built-in image (no attachments)",
        ),
      ];
    case "review":
      return [
        choice("test", "显式运行固定检查", "Run the connection checks"),
        ...(snapshot?.canCommit
          ? [
              choice(
                "tested",
                "检查全部通过，继续保存选项",
                "Checks passed. Continue to save options",
              ),
            ]
          : []),
        choice("manual", "修改型号与预算（须重新测试）", "Edit model and limits (requires retest)"),
      ];
    case "default":
      return [
        choice("defaultNo", "只追加型号，保留当前全局默认", "Keep the existing global default"),
        choice("defaultYes", "明确将新别名设为全局默认", "Set this model as the global default"),
      ];
    case "storage":
      return [
        choice(
          "auth-file",
          "认证文件（明文；旧备份可能含密钥）",
          "Auth file (plaintext; old backups may contain the key)",
        ),
        choice(
          "keyring",
          "系统凭证库 keyring（不可用则失败，不降级）",
          "System keyring (fails without a fallback)",
        ),
      ];
    case "save":
      return snapshot?.canCommit
        ? [
            choice("commit", "确认保存上述已测试候选", "Save the tested configuration"),
            choice("review", "返回检查结果", "Back to check results"),
          ]
        : [choice("query", "查询原测试资格", "Check eligibility to save")];
    case "result":
      return snapshot?.commit?.status === "committed"
        ? [
            choice("another", "继续添加模型", "Add another model"),
            choice("done", "返回欢迎 / 当前会话", "Return to the session"),
          ]
        : [
            choice("query", "查询原提交ID", "Check the original save ID"),
            ...(!unknown
              ? [
                  choice(
                    "cancel",
                    "取消此草稿，保留现有配置",
                    "Cancel this draft and keep the existing configuration",
                  ),
                ]
              : []),
          ];
    default:
      return [choice("field", "确认输入", "Confirm input")];
  }
}
