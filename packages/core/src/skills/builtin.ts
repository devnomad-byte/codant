/**
 * 内置技能（DDD22 §4.3）：仅两个元技能（用户定调"不要过多，和 codex 一样"）——
 * skill-creator（创建/更新）+ skill-installer（安装）。本地化：目录约定、工具面、审批语义。
 */
import { resolve } from "node:path";

import type { SkillRecord } from "./model.js";

const SKILL_CREATOR_MD = `---
name: skill-creator
description: 为 Codant 蚁群创建或更新一个技能（SKILL.md）。当用户想把某个流程/套路/团队规范固化成可复用技能时使用。
metadata:
  short-description: 创建或更新技能
---

# Skill Creator（技能创建器）

把"用户反复教的做法"固化为技能资产。技能=文件夹+SKILL.md，三级渐进披露控制 token 成本。

## 目标作用域

- 用户级（默认，个人跨项目可用）：~/.codant/skills/<name>/SKILL.md
- 项目级（团队共享，随 git 提交）：<workspace>/.codant/skills/<name>/SKILL.md

沿用户已明确的作用域；未指定时使用用户级。目标由publish_skill固定，普通write_file仍只在原执行工作区写草稿。用户级每次发布由当前用户根任务的产品审批确认，子任务/邮箱不能借用该授权；项目级要求执行根就是语义项目根且原声明允许完整目录。

## 核心原则（写之前自检）

1. **假设蚁群已经能干**：只写"改变模型决策或提升产出质量"的信息。删掉通用建议、重复指令、投机性边界。
2. **保持用户意图与范围**：技能支持被请求的任务，不扩大授权、不改无关配置。一次示例/偏好不等于通用规则。
3. **发现便宜而精准**：name（kebab-case ≤64 字符）与 description（一行"何时用"）决定技能能否被发现——写实际能力与适用时机，不写能力清单和万能词。
4. **渐进披露**：常驻索引只放必要元数据；大块材料放references，正文通过load_skill首片和read_skill有界续读，使用同一skillId和resourceVersion，读取脚本不执行。
5. **自包含**：只引用确实存在且必需的工具/技能。

## SKILL.md 模板

\`\`\`
---
name: <kebab-case 名>
description: <一行：什么时候用这个技能>
---

# <技能名>

<目的与核心流程——只写非显然的约束与决策标准>

## 步骤
<必要步骤；脆弱环节给确定性指令，开放环节给判断标准>

## 参考
- references/xxx.md（需要时read_skill读取；保存skillId和resourceVersion）
\`\`\`

## 流程

1. 使用当前用户意图确定问题、触发时机和作用域；信息足够即继续，不反复询问已授权的选择。
2. 可选素材：用户提供的说明，或用 memory_search 检索相关记忆卡提炼（注明来源）。
3. 在原工作区新的专用草稿目录起草SKILL.md及实际需要的完整资源。可含references/scripts/assets、agents配置、LICENSE、任意附带文件和空目录；完整包最多256条、深8、总4MiB、单文件1MiB、SKILL.md256KiB。
4. inspect_skill_package({source:{kind:"local",path:"草稿相对目录"}})取得完整bundleVersion和当前场景opaque packageId；invalid/refused不会得到可发布草稿，修正后再检查。两个草稿额度不能静默替换。
5. create调用publish_skill({packageId,scope:"user"或"project",operation:"create"})，已有同名目标明确拒绝，包含并发创建的空目录。
6. update先inspect_skill_package({source:{kind:"installed",scope,name}})取得整个已安装目录的版本，再检查新草稿，publish_skill({packageId,scope,operation:"update",expectedBundleVersion})。旧包未覆盖的资源全部保留；资源类型冲突和过期版本拒绝。无效旧SKILL.md可保留完整基线用于修复。
7. 发布消耗一次ID。成功看真实published-available/disabled/overridden/unconfirmed状态，不假定下一轮生效、不自动启用；disabled到/skills管理，overridden报告同名作用域优先级project>user>builtin。失败或unknown保原actionId、phase和stage/history位置，不自动重试、回滚或清理，不覆盖既有材料。
`;

const SKILL_INSTALLER_MD = `---
name: skill-installer
description: 从 GitHub 仓库或本地目录安装 Codant 技能到 ~/.codant/skills。当用户要安装/列出可装技能时使用。
metadata:
  short-description: 从 GitHub 或本地安装技能
policy:
  allow-implicit-invocation: false
---

# Skill Installer（技能安装器）

⚠ 安装的技能是第三方提示词——只安装用户信任来源的技能。技能不会获得任何提权：其中提到的写文件/网络操作照常走审批与沙箱。

## 来源

- GitHub：owner/repo 下的技能目录路径（用户给出；社区目录如 openai/skills 的 skills/.curated/ 也兼容）
- 本地目录：原工作区内的完整技能包；通过专用inspect/publish安装。

## 技能目录特征（安装前校验）

目标目录必须含合法 SKILL.md（frontmatter 有 name 与目录名一致的 name、description）。

## 流程（GitHub 来源）

1. 使用用户给定的repo、ref和技能相对目录；未知来源或位置不足时说明缺少什么，不捏造固定提交。
2. inspect_skill_package({source:{kind:"github",repo:"owner/repo",ref:"main或用户指定ref",path:"skills/name"}})。宿主固定导入器沿原命令策略/审批/Bus动作/OS沙箱及受限代理，只从官方API固定提交读取完整文件树，校验所有字节、执行位及Git SHA。源码凭证只由宿主可选GH_TOKEN/GITHUB_TOKEN经私有stdin传递；不要把token放参数、命令、日志或回复。
3. 核完整回执的commit、bundleVersion、资源数量和packageId；完整二进制、空目录及附带LICENSE/agents文件一起安装。local来源用同一inspect工具。计划模式允许local/installed读取，不联网或发布；scout无管理工具。
4. 使用publish_skill的create或update完整发布，更新先inspect installed并带expectedBundleVersion；已有目标不猜测覆盖，保所有旧额外资源。同名作用域project>user>builtin；不自动启用。
5. 报告真实状态/actionId和有界诊断；导入材料与发布stage/history保留，不运行清理、git clone、archive/raw/SSH/宿主网络替代流程。

## 列出可装

用户问"有什么可装的"且给了来源 repo 时：列出该 repo 技能目录清单（标注已安装）。

## 失败处理

网络、原代理、沙箱能力、目录或完整性失败如实报告。unknown/failed不能自动重试；保原动作及材料，由实际状态决定下一步，不用未校验的替代下载绕过拒绝。真实Windows或其它宿主能力不足须准确refused，不能关闭隔离补验。
`;

function builtinRecord(
  name: string,
  description: string,
  md: string,
  allowImplicit: boolean,
): SkillRecord {
  // bodyPath 指向不可读的占位（内置正文由 record 随附——见 builtinBody）
  return {
    name,
    description,
    shortDescription: name === "skill-creator" ? "创建或更新技能" : "从 GitHub 或本地安装技能",
    allowImplicit,
    bodyPath: `builtin://${name}/SKILL.md`,
    scope: "builtin",
  };
}

const RECORDS: readonly SkillRecord[] = [
  builtinRecord(
    "skill-creator",
    "为 Codant 蚁群创建或更新一个技能（SKILL.md）。当用户想把某个流程/套路/团队规范固化成可复用技能时使用。",
    SKILL_CREATOR_MD,
    true,
  ),
  builtinRecord(
    "skill-installer",
    "从 GitHub 仓库或本地目录安装 Codant 技能到 ~/.codant/skills。当用户要安装/列出可装技能时使用。",
    SKILL_INSTALLER_MD,
    false,
  ),
];

/** 内置注册表（discovery 合并用）。 */
export function builtinSkills(): readonly SkillRecord[] {
  return RECORDS;
}

/** 内置正文（L2 注入源——文件系统外的常量）。 */
export function builtinBody(name: string): string | undefined {
  if (name === "skill-creator") return SKILL_CREATOR_MD;
  if (name === "skill-installer") return SKILL_INSTALLER_MD;
  return undefined;
}

/** 帮助 skill-creator 定位用户级目录（运行时数据根）。 */
export function builtinUserSkillsDirHint(): string {
  return resolve(
    process.env.CODANT_DATA_DIR ??
      `${process.env["USERPROFILE"] ?? process.env.HOME ?? "~"}/.codant`,
    "skills",
  );
}
