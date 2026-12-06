# 参与 Codant

先阅读 [AGENTS.md](AGENTS.md) 和 [README](README.md)。请说明问题、受影响范围和验证结果。

使用 `feature/<name>` 分支，保留他人已有改动。贡献记录采用 `<type>(<scope>): <summary>`，scope 为 core/api/cli/ui/sdk/docs；不添加 `Co-Authored-By:` trailer。AI 助手只能在用户明确授权后 commit/push/merge。

开发环境、安装和检查命令见 README。协议、总线语义、审批、沙箱与凭证等变更按 AGENTS 的规则审查。新增依赖请说明用途、许可证和维护状况。

测试新行为及边界，协议/生命周期尽量使用真实 IPC 和子进程；不能把 mock 或仅配置 CI 称为三平台实测成功。用户可见输出需要快照。本地全量测试遵循 AGENTS 的授权要求；提交钩子运行 lint-staged 和类型检查。

PR 描述说明用户问题、最终行为、验证结果和未验证项。开源核心不混入运营商专项材料；不要提交密钥、用户会话、node_modules 或构建产物。
