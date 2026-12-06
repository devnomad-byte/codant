# Changelog

## Unreleased

- 交互终端和管道会话在启动 Hook 前确认显式 `--mode`，新建和冷恢复都能从一开始使用所选模式。
- MCP 会话在新建和冷恢复的启动 Hook 前确认权限模式，并接受握手期间的合法 Hook 诊断。
- Windows 安装版在首次交互启动时准备当前版本的隔离运行时，避免升级后的首条 Hook 把登记准备计入执行时限。
- 首次模型设置可用 Ctrl+L 在当前面板切换中英文，保留已输入的凭证、草稿和原操作状态。
- 新增 npm 全局安装入口和平台包构建，覆盖 Windows x64、Linux x64 与 macOS 双架构。首次启动按发行摘要准备完整程序，保留现有 Codant 数据和独立安装。

- Windows 便携安装保留中断现场并尝试恢复，交互终端显示文件安装进度。

- 修复 Windows MSI 恢复会话时误切工作区，并在 Windows 分发打包时校验完整运行时及缺件提示。
- Linux x64 安装与启动时提示可能缺少 SSE4.2 的系统，并为 Windows MSI 和 Linux 归档补充原生依赖许可材料。
- 建立五包 TypeScript/pnpm workspace、格式/类型/构建/测试工具链。
- 添加 CLI help/version/serve/ping、单例 IPC daemon 与 JSON-RPC 初始化握手。
- 添加协议 schema 生成、包边界检查、许可证检查与三平台 CI 配置。
- 建立统一 DDD 目录、需求文档仓库版本和开源协作文档。

本节记录工作区实现，不表示已发布 0.0.1 或完成整个 v0.1。
