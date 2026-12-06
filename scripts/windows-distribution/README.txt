Codant Windows x64 完整启动包

1. 将 ZIP 复制到另一台 Windows x64 电脑，右键“全部解压”。不要在压缩包内直接启动。
2. 双击 Start-Codant.cmd。它会将完整程序安装到当前用户的
   %USERPROFILE%\.codant-programs\windows-x64-<版本标识>。
   首次复制需要一些时间。无需另装 Node、pnpm 或 Bun。
3. 首次交互启动会检查并在需要时初始化本机沙箱；Windows 可能显示 UAC，请点击“是”。
   正式初始化完成后才打开 TUI。取消或失败会显示原因并停止，不会反复弹窗。
   后续启动复用安装；新版本首次启动会为新程序目录准备沙箱执行权限。
4. 在 TUI 输入 /model setup，配置这台电脑自己的模型与 API 密钥。
   此包不包含开发电脑的密钥、聊天历史或沙箱账户凭证。
5. 默认工作区为 %USERPROFILE%\CodantWorkspace；也可以将已有工作区文件夹
   拖到 Start-Codant.cmd 上，或执行：Start-Codant.cmd "D:\我的项目"。

后台服务自动启动；沙箱在执行工具命令时创建对应隔离进程。
默认仍需产品审批，工具网络策略保持原设置；不会自动开放全部权限。
用户历史默认保留在 %USERPROFILE%\.codant，设置 CODANT_DATA_DIR 时沿用该绝对路径。
安装版本、工作区和用户数据互相独立；升级不覆盖旧版本或清理历史。

下次可直接运行安装目录的 Start-Codant.cmd。不要仅复制 codant.exe，
native 和 checker-runtime 都是必需附件。
Start-Codant.cmd 需要可交互终端；如果确认终端支持 ANSI，但 TERM 被设置为 dumb，
可在当前 CMD 中执行 set TERM= 后重试。管道和自动化可使用同目录的 Codant.cmd；
该入口不自动安装或初始化沙箱，工具任务仍需先完成沙箱准备并遵守审批。
终端里使用安装目录的 Codant.cmd 可执行命令，例如：
  Codant.cmd --version
  Codant.cmd sandbox status --offline
  Codant.cmd stop
关闭客户端不会丢弃已接受的任务；无客户端且任务完成后后台按产品规则退出。

初始化失败：查看窗口提示与安装目录 startup-*.log；保留目录后排查。
不要删除沙箱凭证或反复覆盖旧安装。不需要关闭防火墙或系统保护。
此构建供实际体验；完整跨平台和原生隔离验收尚未完成，不表示正式发布。
