import type { HostedToolSpec, ToolSpec } from "../model/types.js";
import { isHostedTool } from "../model/types.js";
import type { SearchPlan } from "../search/plan.js";
import type { DelegateBridge } from "./delegate.js";
import { delegateToolSpecs } from "./delegate.js";
import { isMemoryReadTool, memoryToolSpecsV2 } from "./memory-tools.js";
import { gitToolSpecs } from "./git-tools.js";
import { scoutToolSpecs } from "./tools.js";
import { isSkillTool } from "../skills/skill-tools.js";
import { checkPermission } from "./permission.js";
import type { PermissionMode } from "./permission.js";
import { UPDATE_PLAN_SPEC } from "./plan.js";
import { workerRoleAllows } from "./worker-role.js";
import type { WorkerCaste } from "./worker-role.js";
import { collaborationToolSpecs } from "./collaboration.js";
import type { CollaborationBridge } from "./collaboration.js";
import { desktopToolSpecs, isDesktopTool } from "./desktop-tools.js";

/** Project declarations only. Hosted search and separately gated tools keep their existing owners. */
export function toolsForPermissionMode(
  tools: readonly (ToolSpec | HostedToolSpec)[],
  mode: PermissionMode,
): readonly (ToolSpec | HostedToolSpec)[] {
  if (mode !== "plan") return tools;
  return tools.filter(
    (tool) =>
      isHostedTool(tool) ||
      isDesktopTool(tool.name) ||
      isMemoryReadTool(tool.name) ||
      isSkillTool(tool.name) ||
      tool.name === "inspect_skill_package" ||
      checkPermission(mode, tool.name) !== "deny",
  );
}

export function workerToolSpecs(): ToolSpec[] {
  return [
    ...scoutToolSpecs(),
    {
      name: UPDATE_PLAN_SPEC.name,
      description: UPDATE_PLAN_SPEC.description,
      parameters: UPDATE_PLAN_SPEC.parameters as ToolSpec["parameters"],
    },
    {
      name: "edit_file",
      description:
        "编辑工作区内一个文件：精确查找 old_string 并替换为 new_string。要求先 read_file（系统强制）。old_string 必须唯一（或设 replace_all=true）。",
      parameters: {
        type: "object",
        properties: {
          path: { type: "string", description: "文件路径" },
          path_encoding: {
            type: "string",
            enum: ["json-base64"],
            description:
              "普通文件名必须省略此字段；只有工具返回的完整 codant-path-v1: 候选才可原样填 json-base64，不能自行编码或猜测。",
          },
          old_string: { type: "string", description: "要查找的精确文本" },
          new_string: { type: "string", description: "替换后的文本" },
          replace_all: { type: "boolean", description: "替换所有出现（默认 false）" },
        },
        required: ["path", "old_string", "new_string"],
      },
    },
    {
      name: "apply_patch",
      description:
        "多文件补丁（V4A 格式）：一次增/删/改/移动多个文件。先 read_file 原 Update/Delete/Move 源；Add/Move 目标必须缺失，空 Add 和零块纯 Move 合法。审批前完整只读规划，批准后按补丁原顺序提交同一计划；中途失败保留完整已确认成果和 staging，请先检查当前文件再处理未完成部分，不要原样重放。多文件修改首选此工具，单点小改可用 edit_file。格式：\n*** Begin Patch\n*** Add File: <路径>\n+<新文件内容行，每行含 LF>\n*** Update File: <路径>\n*** Move to: <新路径>（可选，必须紧随 Update 文件头）\n@@ <可选锚文本>\n <上下文行，ASCII 空格前缀；单空格为空上下文>\n-<删除行>\n+<新增行>\n*** End of File（可选，块须匹配真实 EOF）\n*** Delete File: <路径>\n*** End Patch\n替换通常使用独立的 @@。@@ 锚文本会先定位锚行，再从下一行开始匹配本块旧行；替换锚行本身应改用普通 @@ 或选择更早的锚行。无锚纯插入在 EOF，非空锚纯插入在锚后；未改正文和换行保留。一个文件的多块放在同一 Update，重复目标/别名/交叉 Move 拒绝。上限：补丁1MiB/32768行、256文件、4096块，单源8MiB、源与规划内容合计32MiB、Update最多262144原行、全计划64MiB计费字符比较工作，超限拒绝而非裁剪。例：\n*** Begin Patch\n*** Update File: src/a.ts\n@@ export function foo()\n-return 1\n+return 2\n*** End Patch\n双块例：\n*** Begin Patch\n*** Update File: config.txt\n@@\n-first=old\n+first=new\n@@\n-last=old\n+last=new\n*** End Patch",
      parameters: {
        type: "object",
        properties: {
          patch: { type: "string", description: "V4A 补丁全文（不要包进 JSON 数组）" },
        },
        required: ["patch"],
      },
    },
    {
      name: "bash",
      description: `在 workspace 目录执行 shell 命令（30 秒超时），返回 stdout+stderr。当前宿主平台：${process.platform}。Windows 命令串由系统 cmd.exe 执行，Linux/macOS 由 /bin/sh -c 执行；工具名 bash 不代表已安装 Bash/WSL。PowerShell 语法须显式调用 PowerShell，且以实际安装和权限为准。`,
      parameters: {
        type: "object",
        properties: { command: { type: "string", description: "要执行的命令" } },
        required: ["command"],
      },
    },
    {
      name: "web_fetch",
      description:
        "获取一个 HTTP/HTTPS URL 的文本内容（64KiB 截断，30 秒超时）。用于查文档、看 API 说明、搜报错。",
      parameters: {
        type: "object",
        properties: { url: { type: "string", description: "要获取的 URL" } },
        required: ["url"],
      },
    },
    {
      name: "write_file",
      description: "创建或覆写工作区内一个文件。覆盖已有文件前自动备份。",
      parameters: {
        type: "object",
        properties: {
          path: { type: "string", description: "文件路径" },
          content: { type: "string", description: "完整文件内容" },
        },
        required: ["path", "content"],
      },
    },
  ];
}

/** Both real Worker model entries use the original ordered tool surface. */
export function taskTools(
  searchPlan: SearchPlan,
  delegate: DelegateBridge | undefined,
  mcp: readonly ToolSpec[],
  caste: WorkerCaste = "worker",
  skills: readonly ToolSpec[] = [],
  collaboration?: CollaborationBridge,
  desktop = false,
  webFetchAvailable = true,
): (ToolSpec | HostedToolSpec)[] {
  const communication = collaboration === undefined ? [] : collaborationToolSpecs();
  if (caste === "scout")
    return [...scoutToolSpecs(), ...memoryToolSpecsV2(), ...skills, ...communication].filter(
      (tool) => workerRoleAllows(caste, tool.name),
    );
  const tools: (ToolSpec | HostedToolSpec)[] = [
    ...workerToolSpecs().filter((tool) => webFetchAvailable || tool.name !== "web_fetch"),
    ...memoryToolSpecsV2(),
    ...(delegate !== undefined ? delegateToolSpecs() : []),
    ...communication,
    ...(desktop ? desktopToolSpecs() : []),
    ...mcp,
    ...gitToolSpecs(),
    ...skills,
  ];
  if (searchPlan.mode === "hosted") tools.push(searchPlan.tool);
  if (searchPlan.mode === "client-kimi") tools.push(searchPlan.tool);
  return tools;
}
