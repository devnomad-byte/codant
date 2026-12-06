import { z } from "zod";
import type { NetworkAccess } from "../sandbox/network-access.js";

const unavailable = z
  .strictObject({
    version: z.literal(1),
    source: z.literal("tool-network-policy"),
    content: z.string().max(500),
  })
  .parse({
    version: 1,
    source: "tool-network-policy",
    content:
      "内置 web_fetch 不可用：工具网络关闭或缺少可信出口。用户可在 TUI 使用 /network 或运行 codant network status 查看；修改可信网络配置需重启 daemon。厂商托管搜索及其他联网工具以本轮提供的能力、独立配置和授权为准。",
  });

/** Fixed host policy fact, not a grant to use any network. */
export function webFetchAvailability(network: NetworkAccess | undefined): {
  readonly available: boolean;
  readonly notice: string;
} {
  const available = network !== undefined && network.policy.mode !== "off";
  return { available, notice: available ? "" : unavailable.content };
}
