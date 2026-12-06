import { gitToolSpecs } from "./git-tools.js";
import { workerToolSpecs } from "./worker-tool-specs.js";
import type { McpRoundTools } from "./mcp-round.js";
import type { SessionInitOwner } from "./session-init-owner.js";

/** A builtin-only declaration, before any MCP inventory or external search preparation. */
export function initializationTools(owner: SessionInitOwner): McpRoundTools {
  owner.assertCurrent();
  const names = new Set([
    "read_file",
    "list_dir",
    "glob",
    "grep",
    "update_plan",
    "write_file",
    "git_status",
    "git_diff",
    "git_log",
    "git_blame",
  ]);
  return {
    tools: [...workerToolSpecs(), ...gitToolSpecs()]
      .filter((tool) => names.has(tool.name))
      .map((tool) =>
        tool.name !== "write_file"
          ? tool
          : {
              ...tool,
              description:
                "仅排他创建当前项目根 AGENTS.md，拒绝已有文件；先侦查真实项目再写完整指南。",
              parameters: {
                ...tool.parameters,
                properties: {
                  path: { type: "string", enum: ["AGENTS.md"] },
                  content: { type: "string", description: "根据本次实际侦查形成的非空完整指南" },
                },
              },
            },
      ),
    selections: new Map(),
    projections: new Map(),
    context: {
      role: "system",
      content:
        "本轮是用户明确授权的 /init：侦查当前项目后仅创建根 AGENTS.md。已有文件、链接和特殊实体均不可覆盖。不能借命令、MCP、委派或编辑扩大写入范围。只有原文件创建并关闭确认才算生成；未实际创建时准确报告未生成。",
    },
  };
}
