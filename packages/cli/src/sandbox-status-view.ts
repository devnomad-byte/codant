import type {
  SandboxResourcesParams,
  SandboxResourcesResponse,
  SandboxSetupResult,
  SandboxStatusResponse,
} from "@codant/api/sandbox";

/** Show control bytes and direction overrides literally, including in error/path text. */
export function sandboxVisible(text: string): string {
  return text.replace(
    /[\u0000-\u0009\u000b-\u001f\u007f-\u009f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069\ufeff]/gu,
    (character) => "\\u" + character.charCodeAt(0).toString(16).padStart(4, "0"),
  );
}

export function sandboxErrorText(error: unknown, ascii = false): string {
  if (error !== null && typeof error === "object" && "code" in error && error.code === -32601)
    return ascii
      ? "This daemon does not support sandbox diagnostics. Upgrade and restart it, or run codant sandbox status --offline in the terminal."
      : "当前 daemon 不支持沙箱诊断；请升级并重启 daemon。可另用 codant sandbox status --offline 读取本机安装状态。";
  return sandboxVisible(
    error instanceof Error
      ? error.message
      : ascii
        ? "Sandbox query failed. Try again."
        : "沙箱查询失败，请重试。",
  );
}

export function sandboxStatusText(result: SandboxStatusResponse, ascii = false): string {
  const offline = result.source === "offline";
  const countsKnown = !offline && result.runtime.state !== "unknown";
  if (ascii) {
    return sandboxVisible(
      [
        `Sandbox diagnostics | ${offline ? "Offline read-only, live state unconfirmed" : "Current daemon"} | ${result.platform} | ${result.mode}`,
        `Data directory: ${JSON.stringify(result.dataRoot)}`,
        `Workspace: ${JSON.stringify(result.workspace)}`,
        `Helper: ${result.helper.state} | Version ${result.helper.version ?? "unknown"} | ${result.helper.reason}`,
        `Directory layout: ${result.layout.state} | ${result.layout.reason}`,
        `Local setup: ${result.setup.state} | ${result.setup.reason}`,
        `Tool network: ${result.network.mode} | Original owner ${result.network.ownerId ?? "unknown"} | Policy ${result.network.policyId ?? "unknown"}`,
        `Runtime: ${result.runtime.state} | Original owner ${result.runtime.ownerId ?? "unknown"}`,
        `Execution resources: Active ${countsKnown ? result.runtime.active : "unknown"} | Retained ${countsKnown ? result.runtime.retained : "unknown"} | Confirmed closed ${countsKnown ? result.runtime.confirmed : "unknown"}`,
        `Original process tree closure: ${result.treeClosure === "native_required" ? "Native closure evidence required for each execution" : result.treeClosure === "unavailable" ? "Unavailable" : "Unknown"}`,
        "Native verification: not verified. Read-only diagnostics do not verify execution or isolation.",
        `Daemon guidance: ${result.nextStep}`,
        "List paths and execution resources with /sandbox resources. History and resources with unconfirmed closure are retained.",
      ].join("\n"),
    );
  }
  return sandboxVisible(
    [
      `沙箱诊断 · ${offline ? "离线只读，实时状态未确认" : "当前 daemon"} · ${result.platform} · ${result.mode}`,
      `数据目录：${JSON.stringify(result.dataRoot)}`,
      `工作区：${JSON.stringify(result.workspace)}`,
      `执行器：${result.helper.state} · 版本 ${result.helper.version ?? "未确认"} · ${result.helper.reason}`,
      `目录边界：${result.layout.state} · ${result.layout.reason}`,
      `本机初始化：${result.setup.state} · ${result.setup.reason}`,
      `工具网络：${result.network.mode} · 原出口 ${result.network.ownerId ?? "未确认"} · 策略 ${result.network.policyId ?? "未确认"}`,
      `运行时：${result.runtime.state} · 原 owner ${result.runtime.ownerId ?? "未确认"}`,
      `执行资源：运行中 ${countsKnown ? result.runtime.active : "未确认"} · 保留 ${countsKnown ? result.runtime.retained : "未确认"} · 已确认关闭 ${countsKnown ? result.runtime.confirmed : "未确认"}`,
      `原进程树关闭能力：${result.treeClosure === "native_required" ? "每次执行需要原生闭合证据" : result.treeClosure === "unavailable" ? "当前不可用" : "未确认"}`,
      "原生平台验证：未验证；诊断结果不等于执行或隔离验收通过。",
      `下一步：${result.nextStep}`,
      "查看目录与原执行资源：codant sandbox resources 或 TUI /sandbox resources。未确认资源保留，历史不按天数自动删除。",
    ].join("\n"),
  );
}

const retention = {
  history: "长期历史",
  configuration: "用户配置",
  runtime: "运行资源",
  installation: "安装产物",
  retained: "闭合未确认，保留",
};
const asciiRetention: Record<keyof typeof retention, string> = {
  history: "Long-term history",
  configuration: "User configuration",
  runtime: "Runtime resources",
  installation: "Installed files",
  retained: "Retained: closure unconfirmed",
};

export function sandboxResourcesText(result: SandboxResourcesResponse, ascii = false): string {
  if (ascii) {
    return sandboxVisible(
      [
        `Sandbox resources | ${result.source === "offline" ? "Offline read-only" : "Current daemon"} | ${result.data.length} on this page`,
        `Data directory: ${JSON.stringify(result.dataRoot)}`,
        `Workspace: ${JSON.stringify(result.workspace)}`,
        `Directory snapshot: ${result.snapshotId}`,
        ...result.data.flatMap((row) => [
          `${row.id} | ${row.kind} | ${row.diskState}${row.phase === null ? "" : ` | ${row.phase}`}`,
          `  Path: ${JSON.stringify(row.path)}`,
          `  Purpose: ${row.purpose} | Owner: ${row.owner}`,
          `  Retention: ${asciiRetention[row.retention]} | ${row.reason}`,
        ]),
        ...(result.data.length === 0 ? ["(No resources on this page)"] : []),
        result.nextCursor === null ? "End of resources." : `Next cursor: ${result.nextCursor}`,
        "Directories may be absent until the corresponding feature is used. Private directories show purpose and metadata only.",
      ].join("\n"),
    );
  }
  return sandboxVisible(
    [
      `沙箱资源 · ${result.source === "offline" ? "离线只读" : "当前 daemon"} · 本页 ${result.data.length} 项`,
      `数据目录：${JSON.stringify(result.dataRoot)}`,
      `工作区：${JSON.stringify(result.workspace)}`,
      `目录快照：${result.snapshotId}`,
      ...result.data.flatMap((row) => [
        `${row.id} · ${row.kind} · ${row.diskState}${row.phase === null ? "" : ` · ${row.phase}`}`,
        `  路径：${JSON.stringify(row.path)}`,
        `  用途：${row.purpose} · 所属：${row.owner}`,
        `  保留：${retention[row.retention]} · ${row.reason}`,
      ]),
      ...(result.data.length === 0 ? ["（本页无资源）"] : []),
      result.nextCursor === null ? "资源已到末页。" : `nextCursor：${result.nextCursor}`,
      "未创建目录不等于功能缺失；私密目录只显示用途与元数据，不读取凭证内容。",
    ].join("\n"),
  );
}

/** Output remains a user-selected next page, never an automatic unbounded read. */
export function sandboxResourcesNext(
  result: SandboxResourcesResponse,
  params: SandboxResourcesParams,
  options: { tui?: boolean; offline?: boolean } = {},
): string {
  if (result.nextCursor === null) return "";
  const workspace = params.workspace ?? result.workspace;
  if (!options.tui)
    return `下一页：重复原 codant sandbox resources 命令并设置 --cursor ${result.nextCursor}；保留原 --workspace、--limit${options.offline ? " 和 --offline" : ""}。`;
  // TUI's literal quoted-word parser supports adjacent quote segments, with no shell execution.
  const quoted = "'" + workspace.replaceAll("'", `'"'"'`) + "'";
  return sandboxVisible(
    `/sandbox resources --workspace ${quoted} --limit ${params.limit ?? 16} --cursor ${result.nextCursor}`,
  );
}

export function sandboxSetupText(result: SandboxSetupResult): string {
  return sandboxVisible(
    `沙箱初始化：${result.state}\n${result.message}\n请使用 codant sandbox status --offline 重新读取安装状态；初始化不等于原生隔离验收通过。`,
  );
}
