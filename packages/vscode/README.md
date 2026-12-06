# Codant VS Code 扩展

扩展通过用户明确选择的 `ide-bridge-UUID.json` 连接本机 Codant daemon。它不启动第二个内核，不扫描固定 lock，不把端口或 PID 当作授权。IDE 桥记录、Bearer token 和原生权限检查只在扩展宿主内；网页不接收这些数据。

需要 VS Code 1.113.0 或更新兼容版本、支持 ESM 的本地 workspace 扩展宿主。交付目标为 Node 22.22.1+ 的22系列，构建工具也支持24系列；Node版本号本身不能证明 ACL/native 能力可用。原生权限能力或目标 payload 缺失时明确拒绝，避免降低私密记录验证。

1. 先按仓库 README 配置并运行 `codant serve --ide`，保留它返回的准确 IDE 桥记录路径。
2. 打开 Codant 侧栏，使用“选择 IDE 桥记录”明确选择该本机记录。设置仅接受用户全局值，工作区配置不能替换它。实例变化或记录无效时重新明确选择。
3. 使用受信任工作区；多根或无根时明确选择本次根。连接就绪后新建、选择或恢复原会话；未知受理只查询原 UUID/任务，不自动重发。

面板提供对话、历史、计划、上下文、用量、只读差异、蚁群七个现场视图，审批队列使用原 approvalId/执行身份。图文与明确文件引用使用原草稿 UUID 和 FIFO；成功受理才清同一稿，失败保全文和附件。历史分页保原来源；当前计划只显示宿主已确认关系；用量未知明确标注；差异保完整字节来源与未知转换提示。状态栏和面板展示原连接、会话 mode 与忙闲；关闭/回收页面保原草稿并防旧回执改变新现场。

构建使用已安装的锁定依赖：esbuild 0.24.2、ws 8.21.3、Koffi 3.3.1、Zod 4.6.5。不会在构建中运行 install、自动下载 native、vsce 或删除/清理脚本。实际公共 API 源码图被完整捕获，扩展 ESM 与网页 IIFE 在内存中构建；不引入 daemon/SQLite，也不依赖源码 fallback。

依赖由工作区根 `pnpm-lock.yaml` 管理；现有交付器不需要 `@vscode/vsce`。扩展目录中的旧 npm 锁文件保留作历史，不用于当前安装与构建。

在仓库根目录以明确目标、当地发布者标识和全新绝对输出目录运行：

```powershell
node packages/vscode/esbuild.mjs --output "C:\CodantBuild\codant-win32-x64-001" --target win32-x64 --publisher codant-local --vsix
```

输出父目录须已存在，最后一级目录须全新。目标支持 win32/darwin/linux/alpine 的 x64/arm64；只有已安装并匹配该目标的 Koffi loader 与全部 native triplet、许可证齐全才构建。当前机器缺少其它目标资产时会在输出创建之前拒绝，支持目标名不表示跨平台验收通过。

输出包含完整扩展目录、两个 dist 入口、原 ws/Koffi 运行时和对应 native payload、Apache-2.0 与第三方 MIT 许可证、构建来源记录，以及选择 `--vsix` 时的本地安装包。固定安全相对路径、字节与数量预算避免无界输出；写入只用独占创建。已有目录/文件不覆盖；失败或关闭未知时保已创建内容和原错误，不自动清理，不宣称交付完成。

通过 VS Code 扩展视图“从 VSIX 安装”选择该本地包。网页仅加载本扩展 dist 资源，使用 nonce CSP 与 textContent；没有工作区脚本地址、token 或源码 fallback。装包内容检查、实际 Node22/native/IDE 运行、三平台测试及发布验收分别记录，内存替身验证不能替代它们。本地构建不发布 Marketplace 或 npm。

许可证：本项目 Apache-2.0；随包 ws、Koffi 与 Zod 为 MIT，见 `LICENSE`、`THIRD_PARTY_LICENSES/` 和运行时原许可证文件。
