/** Immutable trusted destination rules; no DNS or socket is opened here. */
import { BlockList, isIP } from "node:net";
import { domainToASCII } from "node:url";

export type ToolNetworkMode = "off" | "proxy" | "full";
export interface NetworkPolicyInput {
  readonly mode?: ToolNetworkMode;
  readonly allowedDomains?: readonly string[];
  readonly deniedDomains?: readonly string[];
}
export interface NetworkDestinationRule {
  readonly host: string;
  readonly port?: number;
}
export interface NormalizedNetworkPolicy {
  readonly mode: ToolNetworkMode;
  readonly allowed: readonly NetworkDestinationRule[];
  readonly denied: readonly NetworkDestinationRule[];
}
export interface NetworkDecision {
  readonly decision: "allow" | "deny";
  readonly reason: string;
}
const deny = (reason: string): NetworkDecision => ({ decision: "deny", reason });
const allow = (reason: string): NetworkDecision => ({ decision: "allow", reason });

export function normalizeNetworkHost(value: string): string {
  if (!value || Buffer.byteLength(value) > 1024 || /[\s\x00-\x1f\x7f/@%\\*?#]/u.test(value))
    throw new Error("网络主机格式非法");
  let host = value;
  if (host.startsWith("[")) {
    if (!host.endsWith("]") || isIP(host.slice(1, -1)) !== 6)
      throw new Error("IPv6主机必须使用完整方括号");
    host = host.slice(1, -1);
  }
  const family = isIP(host);
  if (family === 4) return host;
  if (family === 6) return new URL(`http://[${host}]/`).hostname.slice(1, -1);
  if (host.endsWith(".")) host = host.slice(0, -1);
  const ascii = domainToASCII(host).toLowerCase();
  if (
    !ascii ||
    ascii.length > 253 ||
    isIP(ascii) !== 0 ||
    !ascii
      .split(".")
      .every((label) => label.length <= 63 && /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/u.test(label))
  )
    throw new Error("网络域名必须是完整合法标签，不能使用歧义IP");
  return ascii;
}
function portNumber(value: string): number {
  if (!/^[1-9][0-9]{0,4}$/u.test(value) || Number(value) > 65535)
    throw new Error("网络端口必须是1到65535的整数");
  return Number(value);
}
export function normalizeNetworkRule(value: string): NetworkDestinationRule {
  if (!value || Buffer.byteLength(value) > 1024) throw new Error("网络规则超过单条字节预算");
  let host = value,
    port: number | undefined;
  if (value.startsWith("[")) {
    const match = /^\[([^\]]+)\](?::([^:]+))?$/u.exec(value);
    if (!match || isIP(match[1] ?? "") !== 6) throw new Error("IPv6规则格式非法");
    host = match[1] ?? "";
    if (match[2] !== undefined) port = portNumber(match[2]);
  } else if (isIP(value) !== 6 && value.includes(":")) {
    const pair = value.split(":");
    if (pair.length !== 2) throw new Error("网络authority格式非法");
    host = pair[0] ?? "";
    port = portNumber(pair[1] ?? "");
  }
  return Object.freeze({
    host: normalizeNetworkHost(host),
    ...(port === undefined ? {} : { port }),
  });
}
export function createNetworkPolicy(input: NetworkPolicyInput = {}): NormalizedNetworkPolicy {
  const mode = input.mode ?? "proxy",
    allowed = input.allowedDomains ?? [],
    denied = input.deniedDomains ?? [];
  if (
    !["off", "proxy", "full"].includes(mode) ||
    !Array.isArray(allowed) ||
    !Array.isArray(denied) ||
    allowed.length > 256 ||
    denied.length > 256
  )
    throw new Error("网络模式或规则数量非法");
  if (mode === "full" && (allowed.length > 0 || denied.length > 0))
    throw new Error("full网络模式不能同时配置allow/deny；请清空列表或改用proxy");
  let rawBytes = 0,
    normalizedBytes = 0;
  const rules = (values: readonly string[]): readonly NetworkDestinationRule[] =>
    Object.freeze(
      values.map((value) => {
        if (typeof value !== "string") throw new Error("网络规则必须是文本");
        rawBytes += Buffer.byteLength(value);
        const rule = normalizeNetworkRule(value);
        const canonical =
          rule.port === undefined
            ? rule.host
            : `${isIP(rule.host) === 6 ? `[${rule.host}]` : rule.host}:${rule.port}`;
        normalizedBytes += Buffer.byteLength(canonical);
        if (rawBytes > 64 * 1024 || normalizedBytes > 64 * 1024)
          throw new Error("网络规则超过64KiB总预算");
        return rule;
      }),
    );
  return Object.freeze({ mode, allowed: rules(allowed), denied: rules(denied) });
}
function matches(
  rule: NetworkDestinationRule,
  host: string,
  port: number,
  denied = false,
): boolean {
  return (
    (rule.port === undefined ? denied || port === 80 || port === 443 : rule.port === port) &&
    (sameAddress(rule.host, host) ||
      (isIP(rule.host) === 0 && isIP(host) === 0 && host.endsWith(`.${rule.host}`)))
  );
}
function sameAddress(expected: string, actual: string): boolean {
  if (expected === actual) return true;
  if (!isIP(expected) || !isIP(actual)) return false;
  const addresses = new BlockList();
  addresses.addAddress(expected, isIP(expected) === 4 ? "ipv4" : "ipv6");
  return addresses.check(actual, isIP(actual) === 4 ? "ipv4" : "ipv6");
}
function addressKind(host: string): "public" | "private" | "forbidden" {
  const family = isIP(host);
  if (!family) return "forbidden";
  if (host === "::1") return "private";
  const forbidden = new BlockList(),
    privateRanges = new BlockList();
  forbidden.addAddress("169.254.169.254", "ipv4");
  forbidden.addAddress("100.100.100.200", "ipv4");
  forbidden.addAddress("fd00:ec2::254", "ipv6");
  for (const [address, prefix] of [
    ["0.0.0.0", 8],
    ["169.254.0.0", 16],
    ["192.0.0.0", 24],
    ["192.0.2.0", 24],
    ["198.51.100.0", 24],
    ["203.0.113.0", 24],
    ["224.0.0.0", 4],
    ["240.0.0.0", 4],
  ] as const)
    forbidden.addSubnet(address, prefix, "ipv4");
  for (const [address, prefix] of [
    ["::", 96],
    ["fe80::", 10],
    ["fec0::", 10],
    ["ff00::", 8],
    ["2001:db8::", 32],
    ["2001::", 32],
    ["2002::", 16],
    ["64:ff9b::", 96],
    ["64:ff9b:1::", 48],
  ] as const)
    forbidden.addSubnet(address, prefix, "ipv6");
  for (const [address, prefix] of [
    ["10.0.0.0", 8],
    ["172.16.0.0", 12],
    ["192.168.0.0", 16],
    ["127.0.0.0", 8],
    ["100.64.0.0", 10],
    ["198.18.0.0", 15],
  ] as const)
    privateRanges.addSubnet(address, prefix, "ipv4");
  privateRanges.addSubnet("fc00::", 7, "ipv6");
  const type = family === 4 ? "ipv4" : "ipv6";
  return forbidden.check(host, type)
    ? "forbidden"
    : privateRanges.check(host, type)
      ? "private"
      : "public";
}
function localGrant(policy: NormalizedNetworkPolicy, host: string, port: number): boolean {
  return (
    policy.allowed.some((rule) => rule.host === host && rule.port === port) &&
    (host === "localhost" || (isIP(host) !== 0 && addressKind(host) === "private"))
  );
}
function loopbackAddress(host: string): boolean {
  if (host === "::1") return true;
  if (!isIP(host)) return false;
  const loopback = new BlockList();
  loopback.addSubnet("127.0.0.0", 8, "ipv4");
  return loopback.check(host, isIP(host) === 4 ? "ipv4" : "ipv6");
}
function selfProxy(host: string, port: number, proxyPort?: number): boolean {
  return port === proxyPort && (host === "localhost" || loopbackAddress(host));
}
export function decideNetworkTarget(
  policy: NormalizedNetworkPolicy,
  value: string,
  port: number,
  proxyPort?: number,
): NetworkDecision {
  if (policy.mode === "off") return deny("off");
  let host: string;
  try {
    host = normalizeNetworkHost(value);
  } catch {
    return deny("invalid_target");
  }
  if (!Number.isInteger(port) || port < 1 || port > 65535) return deny("invalid_port");
  if (selfProxy(host, port, proxyPort)) return deny("self_proxy");
  if (policy.denied.some((rule) => matches(rule, host, port, true))) return deny("denied_rule");
  const kind = isIP(host) ? addressKind(host) : undefined;
  if (kind === "forbidden") return deny("forbidden_address");
  if (policy.mode === "full") return allow("full");
  if ((host === "localhost" || kind === "private") && !localGrant(policy, host, port))
    return deny("private_address");
  return policy.allowed.some((rule) => matches(rule, host, port))
    ? allow("allowed")
    : deny("not_allowed");
}
/** DNS callers must reject the whole candidate set if any address is denied. */
export function decideNetworkAddress(
  policy: NormalizedNetworkPolicy,
  value: string,
  port: number,
  address: string,
  proxyPort?: number,
): NetworkDecision {
  const target = decideNetworkTarget(policy, value, port, proxyPort);
  if (target.decision === "deny") return target;
  let host: string, numeric: string;
  try {
    host = normalizeNetworkHost(value);
    if (!isIP(address)) return deny("invalid_address");
    numeric = normalizeNetworkHost(address);
  } catch {
    return deny("invalid_address");
  }
  if (selfProxy(numeric, port, proxyPort)) return deny("self_proxy");
  if (policy.denied.some((rule) => matches(rule, numeric, port, true)))
    return deny("denied_address");
  const kind = addressKind(numeric);
  if (kind === "forbidden") return deny("forbidden_address");
  if (
    kind === "private" &&
    policy.mode !== "full" &&
    !(
      localGrant(policy, host, port) &&
      (host === "localhost" ? loopbackAddress(numeric) : sameAddress(host, numeric))
    )
  )
    return deny("private_address");
  return target;
}
