import type { NetworkStatusResult } from "@codant/api/network-protocol";

const states = {
  pending: "等待代理就绪",
  ready: "已就绪",
  failed: "出口失败",
  closing: "已撤销准入，正在关闭",
  close_failed: "原资源关闭未确认",
  closed: "已关闭",
} as const;
const asciiStates = {
  pending: "waiting for proxy",
  ready: "ready",
  failed: "egress failed",
  closing: "admission revoked, closing",
  close_failed: "close unconfirmed",
  closed: "closed",
} satisfies Record<keyof typeof states, string>;
const requirements = {
  linux_native_required: "派发时核对已验证Linux执行器和bubblewrap",
  seatbelt_required: "派发时核对macOS Seatbelt",
  windows_unavailable: "Windows命令沙箱当前不可用",
  windows_native_required: "派发时核对Windows原生执行器及显式setup；/sandbox查看实际状态",
  platform_unavailable: "当前平台或架构不支持命令沙箱",
} as const;
const asciiRequirements = {
  linux_native_required: "Linux executor and bubblewrap checked at dispatch",
  seatbelt_required: "macOS Seatbelt checked at dispatch",
  windows_unavailable: "Windows command sandbox unavailable",
  windows_native_required: "Windows native executor and setup checked at dispatch. See /sandbox",
  platform_unavailable: "Command sandbox unavailable on this platform or architecture",
} satisfies Record<keyof typeof requirements, string>;

/** Complete rules stay in the transcript; its viewport supplies normal scrolling. */
export function networkStatusText(result: NetworkStatusResult, ascii = false): string {
  const m = result.metadata;
  const source = JSON.stringify(m.source);
  const visibleSource = ascii
    ? source.replace(/[^ -~]/g, (unit) => "\\u" + unit.charCodeAt(0).toString(16).padStart(4, "0"))
    : source;
  const audit =
    m.log.state === "unavailable"
      ? ascii
        ? "Decision log: not configured"
        : "决策日志：尚未配置"
      : ascii
        ? `Decision log: ${m.log.state} | confirmed ${m.log.confirmed} | dropped ${m.log.dropped} | ${m.log.reason}` +
          (m.log.pending ? " | write awaiting confirmation" : "")
        : `决策日志：${m.log.state} · 确认 ${m.log.confirmed} · 丢弃 ${m.log.dropped} · ${m.log.reason}` +
          (m.log.pending ? " · 原写入等待确认" : "");
  const kind = ascii ? { allow: "Allow", deny: "Deny" } : { allow: "允许", deny: "拒绝" };
  const ports = ascii
    ? { allow: " (default ports 80/443)", deny: " (all ports)" }
    : { allow: "（默认80/443端口）", deny: "（所有端口）" };
  return [
    ascii
      ? `Tool network: configured ${m.configuredMode} | current ${m.effectiveMode} | ${asciiStates[m.state]}`
      : `工具网络：配置 ${m.configuredMode} · 当前 ${m.effectiveMode} · ${states[m.state]}`,
    ascii
      ? `Configuration source: ${visibleSource}${m.sourceTruncated ? " (display truncated)" : ""}`
      : `配置来源：${visibleSource}${m.sourceTruncated ? "（来源显示有省略）" : ""}`,
    ascii
      ? "Restart the daemon after changing configuration. Models and MCP use separate connections."
      : "修改用户网络配置后需重启daemon；模型和MCP使用各自通道。",
    ascii
      ? `Command sandbox: ${asciiRequirements[m.commandCapability.reason]}. Network status and sandbox readiness are checked separately.`
      : `命令沙箱：${requirements[m.commandCapability.reason]}；网络就绪不代表沙箱已确认可用。`,
    ascii
      ? `Egress: clients ${m.resources.clients} | upstreams ${m.resources.upstreams} | DNS ${m.resources.pendingDns}` +
        (m.resources.unconfirmedResources ? " | resource close unconfirmed" : "")
      : `原出口：客户端 ${m.resources.clients} · 上游 ${m.resources.upstreams} · DNS ${m.resources.pendingDns}` +
        (m.resources.unconfirmedResources ? " · 原资源未确认" : ""),
    audit,
    ascii ? `Policy: ${m.policyId}` : `策略：${m.policyId}`,
    ascii
      ? `All rules (${result.data.length}). In proxy mode, deny rules take priority and an empty allowlist denies all.`
      : `全部规则（${result.data.length}条；proxy拒绝优先，proxy空允许列表拒绝）`,
    ...(result.data.length === 0
      ? [ascii ? "(no rules)" : "（无规则）"]
      : result.data.map((rule) => {
          const host = rule.host.includes(":") ? `[${rule.host}]` : rule.host;
          return (
            `${rule.index + 1}. ${kind[rule.kind]} ${host}` +
            (rule.port === undefined ? ports[rule.kind] : `:${rule.port}`)
          );
        })),
    ascii
      ? "Full network access follows command approval and file sandbox rules."
      : "网络full仍遵守命令审批和文件沙箱。",
  ].join("\n");
}
