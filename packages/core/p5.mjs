import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
const child = fileURLToPath(new URL("./p5-child.mjs", import.meta.url));
// 方案：shell 模式下自己拼整条命令行字符串（引号安全），args=[]。
const cmdline = `"${process.execPath}" "${child}"`;
const p = spawn(cmdline, { shell: true, stdio: ["pipe", "pipe", "pipe"] });
p.stdout.on("data", (d) => console.log("OUT:", String(d).trim()));
p.stderr.on("data", (d) => console.log("ERR:", String(d).slice(0, 120)));
p.on("exit", (c) => console.log("exit", c));
p.stdin.write("ping\n");
