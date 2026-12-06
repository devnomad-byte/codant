import { open } from "node:fs/promises";
import { resolve } from "node:path";
import { LocalImageInputs } from "@codant/api/local-image-input";
import { sanitize } from "./tui/screen-text.js";

const help =
  "codant screen targets window|region|display\ncodant screen capture window|region|display --output <新建.png>\n在运行本命令的宿主上选择；仅保存新文件，不覆盖、不发送模型。Ctrl+C 取消。TUI 用 /screen capture 将截图加入草稿。\n";

/** Explicit user command, no daemon or model permission is created by local capture. */
export async function runScreenCommand(args: readonly string[]): Promise<number> {
  if (args.length === 0 || (args.length === 1 && ["help", "--help"].includes(args[0] ?? ""))) {
    process.stdout.write(help);
    return 0;
  }
  const kind = args[1];
  if (kind !== "window" && kind !== "region" && kind !== "display") throw new Error(help);
  const list = args[0] === "targets" && args.length === 2;
  const capture = args[0] === "capture" && args.length === 4 && args[2] === "--output";
  if (!list && !capture) throw new Error(help);
  const output = capture ? resolve(args[3] ?? "") : undefined;
  if (output !== undefined && !output.toLowerCase().endsWith(".png"))
    throw new Error("截图输出必须是明确的新建 .png 文件。");
  const local = new LocalImageInputs();
  const controller = new AbortController();
  const cancel = () => controller.abort(new Error("用户取消截图命令。"));
  process.on("SIGINT", cancel);
  process.on("SIGTERM", cancel);
  try {
    if (output === undefined) {
      const result = await local.screenTargets(kind, controller.signal);
      process.stdout.write(JSON.stringify(result) + "\n");
    } else {
      const captured = await local.readScreen(kind, controller.signal);
      controller.signal.throwIfAborted();
      const file = await open(output, "wx", 0o600);
      try {
        controller.signal.throwIfAborted();
        await file.writeFile(Buffer.from(captured.image.dataB64, "base64"));
        await file.sync();
      } finally {
        await file.close();
      }
      process.stdout.write(
        `已保存截图：${sanitize(output)}（${captured.sizeBytes} 字节；未发送模型）\n`,
      );
    }
    return 0;
  } finally {
    process.removeListener("SIGINT", cancel);
    process.removeListener("SIGTERM", cancel);
    const failures = await local.drain();
    if (failures.length > 0 || local.hasActiveWork)
      throw new AggregateError(failures, "原屏幕资源关闭未确认。");
  }
}
