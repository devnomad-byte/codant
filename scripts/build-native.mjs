/** Build host clipboard/desktop and platform sandbox helpers; never run any helper. */
import { checkHostWindowsNativeOutput } from "./check-windows-native-output.mjs";

await checkHostWindowsNativeOutput();
await import("./build-clipboard.mjs");
await import("./build-desktop.mjs");
if (process.platform === "win32") {
  await import("./build-windows-native.mjs");
  await import("./build-windows-git.mjs");
} else if (process.platform === "linux") await import("./build-linux-native.mjs");
else if (process.platform === "darwin") await import("./build-macos-git.mjs");
else throw new Error("Unsupported native packaging platform");
