Codant / 码蚁 Windows 安装版

双击 Codant-Windows-x64.msi，按同一个安装向导完成安装。
安装和修复使用同一原名安装包；发布版本由所在目录区分，不在安装后修改 MSI 文件名。
安装完成后，重新打开 CMD，进入你的项目目录并输入：

  codant

如果 CMD 当前位于用户主目录，交互启动会明确显示并使用 %USERPROFILE%\CodantWorkspace。
在已有项目目录启动时保持该项目目录；不允许将程序安装目录或其父目录作为工作区。
英文 Windows 的可见传统 CMD 中，裸命令会自动使用英文 ASCII 界面。其他终端和中文 Windows 保留原显示方式。
如需保留原 Unicode 显示，可先在当前 CMD 运行 set "CODANT_CONSOLE_MODE=unicode"；显式 --ascii 始终有效。

首次使用时按提示完成本机沙箱初始化；需要时 Windows 会要求管理员授权。
普通用户安装程序本身与沙箱的系统初始化是两件事。完成后正常启动不会反复初始化。
模型未配置时，在 Codant 中输入 /model setup。

配置、会话、记忆、日志和沙箱状态默认在 %USERPROFILE%\.codant。
程序文件在 %USERPROFILE%\.codant-programs\app，由 Windows Installer 管理。
命令入口在 app\bin，并自动加入当前用户 PATH，不修改其他 PATH 项。
升级、修复和卸载程序不会删除 .codant 用户历史与配置。
旧 ZIP 版 windows-x64-* 目录不会阻止 MSI 安装，也不会被本安装包擅自删除。

如果程序文件丢失或安装被中断，重新运行 MSI，选择“修复”。
安装器默认生成诊断日志；失败页会显示日志位置，未显示时可在 %TEMP% 查找最新 MSI*.LOG。
卸载可在 Windows“应用和功能”中选择 Codant，只移除本安装包的程序和命令入口。
安装包不携带开发电脑的模型密钥、聊天记录或沙箱账户凭证。

Windows 10 x64（1809 或更新版本）和 Windows 11 x64 为兼容目标；目标机的组织策略可能限制账户/网络规则初始化。
启动时沙箱初始化失败，请记录窗口中的错误和可用的阶段信息。可运行 codant sandbox status --offline 查看本机沙箱状态。
交互启动会尝试在已有且安全的 .codant\logs 中记录固定阶段与耗时（startup-日期-ID.jsonl）；日志目录尚不存在且原准备已结束时，会尝试已有的安全数据根。日志不含原始错误、路径或凭据。记录是尽力而为，目录不可用或写入较慢时可能缺失或不完整；启动失败且日志可用时会显示实际路径。
此包供实际体验，完整跨平台/原生隔离验收仍未完成，不表示正式发布。
