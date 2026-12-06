import { requestSandboxQuery, setupSandbox } from "@codant/api/sandbox";
import { parseSandboxArgs, sandboxHelp } from "./sandbox-args.js";
import {
  sandboxResourcesNext,
  sandboxErrorText,
  sandboxResourcesText,
  sandboxSetupText,
  sandboxStatusText,
} from "./sandbox-status-view.js";

export async function runSandboxCommand(args: readonly string[]): Promise<number> {
  try {
    const command = parseSandboxArgs(args);
    if (command.kind === "help") {
      process.stdout.write(sandboxHelp + "\n");
      return 0;
    }
    if (command.kind === "setup") {
      if (!command.json)
        process.stderr.write(
          "正在显式初始化本机沙箱；Windows 可能显示 UAC。取消或失败不会自动重试。\n",
        );
      const registration = new AbortController();
      const cancel = () => registration.abort();
      let preparing = false;
      process.on("SIGINT", cancel);
      const result = await setupSandbox({
        signal: registration.signal,
        onCodeRegistration() {
          preparing = true;
          if (command.json) process.stderr.write("[codant-setup-registering]\n");
          else process.stderr.write("正在核验当前版本的隔离运行时，首次可能需要等待。\n");
        },
      }).finally(() => {
        process.off("SIGINT", cancel);
      });
      if (preparing && result.state === "unknown")
        process.stderr.write("[codant-setup-unconfirmed] 运行时准备未确认关闭，请勿重复启动。\n");
      process.stdout.write(
        (command.json ? JSON.stringify(result, null, 2) : sandboxSetupText(result)) + "\n",
      );
      return result.state === "completed" || result.state === "not_required" ? 0 : 1;
    }
    if (command.kind === "status") {
      const result = await requestSandboxQuery("sandbox/status", command.params, {
        offline: command.offline,
      });
      process.stdout.write(
        (command.json ? JSON.stringify(result, null, 2) : sandboxStatusText(result)) + "\n",
      );
    } else {
      const result = await requestSandboxQuery("sandbox/resources", command.params, {
        offline: command.offline,
      });
      process.stdout.write(
        (command.json
          ? JSON.stringify(result, null, 2)
          : [
              sandboxResourcesText(result),
              sandboxResourcesNext(result, command.params, { offline: command.offline }),
            ]
              .filter(Boolean)
              .join("\n")) + "\n",
      );
    }
    return 0;
  } catch (error: unknown) {
    process.stderr.write("沙箱操作未确认：" + sandboxErrorText(error) + "\n");
    return 1;
  }
}
