/**
 * 编译时型号建议；仅供用户明确手填参考，不证明服务已安装、加载或具有能力。
 * contextWindow 是历史建议数据，不是当前服务的有效窗口；发现、默认选择和运行
 * 预算不得从此表生成。真实目录 ID 由所选服务的有界发现独立确认。
 */
export interface BuiltinModelEntry {
  readonly model: string;
  readonly contextWindow: number;
}

export const BUILTIN_MODELS: Readonly<Record<string, readonly BuiltinModelEntry[]>> = {
  deepseek: [
    { model: "deepseek-flash", contextWindow: 1_000_000 },
    { model: "deepseek-v4-pro", contextWindow: 1_000_000 },
    { model: "deepseek-chat", contextWindow: 128_000 },
    { model: "deepseek-reasoner", contextWindow: 128_000 },
  ],
  bigmodel: [
    { model: "glm-5.3", contextWindow: 1_000_000 },
    { model: "glm-5.3-flash", contextWindow: 1_000_000 },
    { model: "glm-5.2", contextWindow: 1_000_000 },
    { model: "glm-5.1", contextWindow: 200_000 },
    { model: "glm-4.7", contextWindow: 200_000 },
    { model: "glm-4.6", contextWindow: 200_000 },
  ],
  zai: [
    { model: "glm-5.3", contextWindow: 1_000_000 },
    { model: "glm-5.3-flash", contextWindow: 1_000_000 },
    { model: "glm-5.2", contextWindow: 1_000_000 },
    { model: "glm-5.1", contextWindow: 200_000 },
    { model: "glm-4.7", contextWindow: 200_000 },
    { model: "glm-4.6", contextWindow: 200_000 },
  ],
  moonshot: [
    { model: "kimi-k3", contextWindow: 256_000 },
    { model: "kimi-k2.7-code", contextWindow: 256_000 },
    { model: "kimi-k2.6", contextWindow: 256_000 },
  ],
  minimax: [
    { model: "MiniMax-M3", contextWindow: 200_000 },
    { model: "MiniMax-M2.7", contextWindow: 200_000 },
  ],
  // 本地建议同样未验证服务可见性、加载状态或实际窗口。
  ollama: [
    { model: "qwen3-coder:30b", contextWindow: 262_144 },
    { model: "gpt-oss:20b", contextWindow: 131_072 },
    { model: "deepseek-r1:14b", contextWindow: 131_072 },
    { model: "llama3.1:8b", contextWindow: 131_072 },
  ],
  lmstudio: [
    // 用显式 discover 获取所选服务可见列表；可见不等于已加载。
  ],
};

/** Existing, bounded model ID suggestions; never evidence of service visibility or capability. */
export function getBuiltinModelSuggestions(provider: string): readonly string[] {
  if (!Object.hasOwn(BUILTIN_MODELS, provider)) return Object.freeze([]);
  return Object.freeze((BUILTIN_MODELS[provider] ?? []).slice(0, 16).map((entry) => entry.model));
}
