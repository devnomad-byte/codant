/** MCP process creation is an IO owner, never sandbox authority. */
import { spawn as nativeSpawn } from "node:child_process";
import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { closeSync, openSync, readSync } from "node:fs";
import { win32 } from "node:path";
import shebangCommand from "shebang-command";
import which from "which";
import { windowsMcpCommandLine } from "./windows-argv.js";

export interface McpProcessInput {
  readonly command: string;
  readonly args: readonly string[];
  readonly env?: Readonly<Record<string, string>>;
  readonly cwd?: string;
}

function readPrefix(file: string): string {
  let descriptor: number | undefined;
  let primary: unknown;
  let failed = false;
  try {
    descriptor = openSync(file, "r");
    const buffer = Buffer.alloc(150);
    const count = readSync(descriptor, buffer, 0, buffer.length, 0);
    const prefix = buffer.toString("utf8", 0, count);
    if (prefix.startsWith("#!") && count === 150 && !/[\r\n]/.test(prefix))
      throw new Error(
        "MCP shebang exceeds the supported prefix; configure an explicit interpreter and argv",
      );
    return prefix;
  } catch (error) {
    failed = true;
    primary = error;
    throw error;
  } finally {
    if (descriptor !== undefined) {
      try {
        closeSync(descriptor);
      } catch (error) {
        if (failed)
          throw new AggregateError([primary, error], "MCP program read and file close failed", {
            cause: primary,
          });
        throw error;
      }
    }
  }
}

function windowsEnvironment(input: McpProcessInput): Record<string, string> {
  const env: Record<string, string> = Object.create(null) as Record<string, string>;
  for (const source of [process.env, input.env ?? {}]) {
    for (const [key, value] of Object.entries(source)) {
      if (value === undefined && source === process.env) continue;
      if (
        !key ||
        key.length > 256 ||
        /[\0=]/.test(key) ||
        typeof value !== "string" ||
        /\0/.test(value) ||
        Buffer.byteLength(value) > 128 * 1024
      )
        throw new Error("MCP environment contains an invalid key or value");
      env[key.toUpperCase()] = value;
    }
  }
  const entries = Object.entries(env);
  if (
    entries.length > 1024 ||
    entries.reduce(
      (sum, [key, value]) => sum + Buffer.byteLength(key) + Buffer.byteLength(value) + 2,
      0,
    ) >
      256 * 1024
  )
    throw new Error("MCP environment exceeds its size limit");
  return env;
}

function windowsResolver(
  env: Readonly<Record<string, string>>,
  cwd: string,
): (command: string) => string {
  const pathValue = env.PATH ?? "";
  const extensions = env.PATHEXT ?? ".EXE;.CMD;.BAT;.COM";
  const directories = pathValue.split(";");
  const suffixes = extensions.split(";");
  if (
    Buffer.byteLength(pathValue) > 32 * 1024 ||
    directories.length > 128 ||
    extensions.length > 1024 ||
    suffixes.length > 32 ||
    suffixes.some((part) => part !== "" && !/^\.[A-Za-z0-9_]{1,16}$/.test(part))
  )
    throw new Error("MCP Windows PATH or PATHEXT exceeds its supported bounds");
  const search = [
    cwd,
    ...directories.map((directory) => {
      const unquoted = /^".*"$/.test(directory) ? directory.slice(1, -1) : directory;
      if (/[\0\r\n"]/.test(unquoted)) throw new Error("MCP Windows PATH entry is invalid");
      return win32.resolve(cwd, unquoted);
    }),
  ];
  return (command: string): string => {
    if (!command || command.length > 4096 || /[\0\r\n]/.test(command))
      throw new Error("MCP Windows program is invalid");
    const candidates = /[\\/]/.test(command)
      ? [win32.resolve(cwd, command)]
      : search.map((directory) => win32.resolve(directory, command));
    const explicit = win32.extname(command) !== "";
    for (const candidate of candidates) {
      // Absolute candidates avoid which's implicit daemon cwd. ';' is an explicit empty extension list.
      const found = which.sync(candidate, {
        pathExt: explicit ? ";" : extensions || ";",
        nothrow: true,
      });
      if (found !== null) return found;
      if (!explicit) {
        const bare = which.sync(candidate, { pathExt: ";", nothrow: true });
        if (bare !== null) return bare;
      }
    }
    throw new Error("MCP program or interpreter was not found in the trusted cwd/PATH/PATHEXT");
  };
}

function systemCommandInterpreter(): string {
  const systemRoot = Object.entries(process.env).find(
    ([key]) => key.toUpperCase() === "SYSTEMROOT",
  )?.[1];
  if (
    !systemRoot ||
    !win32.isAbsolute(systemRoot) ||
    systemRoot.length > 4096 ||
    /[\0\r\n]/.test(systemRoot)
  )
    throw new Error("MCP Windows system command interpreter is unavailable");
  return win32.join(systemRoot, "System32", "cmd.exe");
}

export function spawnMcpProcess(input: McpProcessInput): ChildProcessWithoutNullStreams {
  if (
    typeof input.command !== "string" ||
    !input.command ||
    input.command.length > 4096 ||
    /[\0\r\n]/.test(input.command) ||
    !Array.isArray(input.args) ||
    input.args.length > 256
  )
    throw new Error("MCP program or argv is invalid");
  let bytes = Buffer.byteLength(input.command);
  for (const arg of input.args) {
    if (typeof arg !== "string" || /\0/.test(arg)) throw new Error("MCP argv is invalid");
    bytes += Buffer.byteLength(arg) + 1;
  }
  if (bytes > 32 * 1024) throw new Error("MCP program and argv exceed 32 KiB");
  if (
    input.cwd !== undefined &&
    (typeof input.cwd !== "string" || input.cwd.length > 4096 || /[\0\r\n]/.test(input.cwd))
  )
    throw new Error("MCP working directory is invalid");
  const options = {
    ...(input.cwd === undefined ? {} : { cwd: input.cwd }),
    env: { ...process.env, ...(input.env ?? {}) },
    stdio: ["pipe", "pipe", "pipe"] as ["pipe", "pipe", "pipe"],
    shell: false,
    windowsHide: true,
  };
  if (process.platform !== "win32") return nativeSpawn(input.command, [...input.args], options);
  const env = windowsEnvironment(input);
  const cwd = win32.resolve(input.cwd ?? process.cwd());
  const resolveProgram = windowsResolver(env, cwd);
  let program = resolveProgram(input.command);
  const args = [...input.args];
  const seen = new Set<string>();
  for (let depth = 0; depth < 4; depth++) {
    const identity = win32.normalize(program).toLowerCase();
    if (seen.has(identity)) throw new Error("MCP interpreter chain contains a cycle");
    seen.add(identity);
    if (/\.(?:exe|com)$/i.test(program)) {
      if (
        Buffer.byteLength(program) +
          args.reduce((sum, value) => sum + Buffer.byteLength(value) + 1, 0) >
        32 * 1024
      )
        throw new Error("MCP resolved program and argv exceed 32 KiB");
      return nativeSpawn(program, args, { ...options, cwd, env });
    }
    const prefix = readPrefix(program);
    if (prefix.startsWith("#!")) {
      const line = prefix
        .split(/[\r\n]/, 1)[0]!
        .slice(2)
        .trim();
      const words = line.split(/[ \t]+/);
      const interpreter: unknown = shebangCommand(prefix);
      const envForm = words[0]?.split("/").at(-1) === "env";
      if (
        typeof interpreter !== "string" ||
        !interpreter ||
        /\s/.test(interpreter) ||
        (envForm ? words.length !== 2 || words[1]!.startsWith("-") : words.length !== 1)
      )
        throw new Error(
          "MCP shebang requires an explicit interpreter command and argv; parameters cannot be dropped",
        );
      args.unshift(program);
      program = resolveProgram(interpreter);
      continue;
    }
    if (!/\.(?:cmd|bat)$/i.test(program))
      throw new Error("MCP Windows file requires an explicit interpreter command and argv");
    const interpreter = systemCommandInterpreter();
    const commandLine = windowsMcpCommandLine(program, args);
    if (interpreter.length + commandLine.length + 16 > 8191)
      throw new Error(
        "MCP batch command exceeds the Windows command-line limit; use an explicit executable",
      );
    return nativeSpawn(interpreter, ["/d", "/s", "/c", commandLine], {
      ...options,
      cwd,
      env,
      windowsVerbatimArguments: true,
    });
  }
  throw new Error("MCP interpreter chain exceeds four layers; configure its executable directly");
}
