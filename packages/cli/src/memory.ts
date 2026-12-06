import { parseMemoryUsageArgs, memoryUsageText, memoryUsageHelp } from "./memory-usage.js";
import {
  memoryRecoveryHelp,
  memoryRecoveryText,
  memoryRecoveryVisible,
} from "./memory-recovery.js";
import {
  daemonPaths,
  requestMemory,
  requestMemoryUsage,
  requestOfflineMemoryUsage,
} from "@codant/api/client";
import {
  memoryForgetParamsSchema,
  memoryCatalogParamsSchema,
  memoryCatalogResponseSchema,
  memoryReadParamsSchema,
  memoryReadResponseSchema,
} from "@codant/api/protocol";
import { ensureDaemon, probeDaemonEndpoint } from "./daemon-spawn.js";

/** Diagnostic memory commands consume the same bounded daemon API as human browsing. */
export async function runMemoryCommand(args: readonly string[]): Promise<void> {
  const [action, id] = args;
  if (action === "recovery") {
    try {
      await writeOutput((await memoryRecoveryText(args.slice(1), process.cwd())) + "\n");
    } catch (cause) {
      throw new Error(memoryRecoveryVisible(cause instanceof Error ? cause.message : "未知错误"), {
        cause,
      });
    }
    return;
  }
  if (action === "usage") {
    let mode: "offline" | "online" | undefined;
    const queryArgs: string[] = [];
    for (let i = 1; i < args.length; i++) {
      const arg = args[i];
      if (arg === "--offline" || arg === "--online") {
        if (mode !== undefined) throw new Error("--offline 和 --online 不能重复或同时使用");
        mode = arg.slice(2) as "offline" | "online";
      } else if (arg !== undefined) {
        queryArgs.push(arg);
        const value = args[i + 1];
        if (value !== undefined) {
          queryArgs.push(value);
          i++;
        }
      }
    }
    const params = parseMemoryUsageArgs(queryArgs);
    if (mode === "online") {
      await writeOutput("在线模式可能启动后台并恢复待处理作业。\n");
      if ((await ensureDaemon()) === "failed")
        throw new Error("后台启动尚未确认，可稍后运行 codant ping 查看状态");
    } else if (mode === undefined) {
      const state = await probeDaemonEndpoint(daemonPaths().endpoint);
      if (state === "unavailable")
        throw new Error("无法确认后台服务状态；可用 --offline 只读本地账目");
      if (state === "absent") mode = "offline";
    }
    const result =
      mode === "offline"
        ? await requestOfflineMemoryUsage(params)
        : await requestMemoryUsage(params);
    const notice =
      mode === "offline" ? "离线只读账目；本次未启动后台，已有服务可能继续工作。\n" : "";
    await writeOutput(notice + memoryUsageText(result, params, false, mode) + "\n");
    return;
  }
  const usage =
    "用法：codant memory list [--scope project|user|all] [--cursor <续点>] [--limit 1..20] | show <完整ID> | forget <完整ID> | codant " +
    memoryUsageHelp +
    " [--offline|--online] | codant " +
    memoryRecoveryHelp;
  let method: "memory/catalog" | "memory/read" | "memory/forget";
  let params: Record<string, unknown>;
  if (action === "list") {
    const flags = new Map<string, string>();
    for (let i = 1; i < args.length; i += 2) {
      const key = args[i],
        value = args[i + 1];
      if (
        !key ||
        !["--scope", "--cursor", "--limit"].includes(key) ||
        flags.has(key) ||
        !value ||
        value.startsWith("--")
      )
        throw new Error(usage);
      flags.set(key, value);
    }
    const limit = flags.get("--limit");
    if (limit !== undefined && !/^(?:[1-9]|1\d|20)$/.test(limit)) throw new Error(usage);
    method = "memory/catalog";
    params = memoryCatalogParamsSchema.parse({
      cwd: process.cwd(),
      ...(flags.has("--scope") ? { scope: flags.get("--scope") } : {}),
      ...(flags.has("--cursor") ? { cursor: flags.get("--cursor") } : {}),
      ...(limit === undefined ? {} : { limit: Number(limit) }),
    });
  } else if ((action === "show" || action === "forget") && args.length === 2 && id !== undefined) {
    method = action === "show" ? "memory/read" : "memory/forget";
    params = (action === "show" ? memoryReadParamsSchema : memoryForgetParamsSchema).parse({ id });
  } else throw new Error(usage);
  if ((await ensureDaemon()) === "failed")
    throw new Error("后台启动尚未确认，可稍后运行 codant ping 查看状态");
  if (method === "memory/read") {
    let started = false;
    try {
      let page = memoryReadResponseSchema.parse(await requestMemory(method, params));
      if (page === null) throw new Error(`未找到记忆：${id}`);
      const { version, totalCharacters } = page;
      let cursor = 0;
      for (;;) {
        if (
          page === null ||
          page.id !== id ||
          page.cursor !== cursor ||
          page.version !== version ||
          page.totalCharacters !== totalCharacters
        )
          throw new Error("记忆分段身份、版本或位置不一致，请重新读取");
        const end = cursor + page.content.length;
        if (
          page.nextCursor === undefined
            ? end !== totalCharacters
            : page.nextCursor !== end || end <= cursor || end >= totalCharacters
        )
          throw new Error("记忆续点无效，未继续读取");
        if (!started) {
          if (page.metadata?.id !== id) throw new Error("记忆元数据缺失或身份不一致，请升级daemon");
          started = true;
          await writeOutput(JSON.stringify(page.metadata).slice(0, -1) + ',"content":"');
        }
        await writeOutput(JSON.stringify(page.content).slice(1, -1));
        if (page.nextCursor === undefined) {
          await writeOutput('"}\n');
          return;
        }
        cursor = page.nextCursor;
        page = memoryReadResponseSchema.parse(await requestMemory(method, { id, cursor, version }));
      }
    } catch (cause) {
      if (started)
        throw new Error(
          `记忆输出未完整，请勿作为完整JSON使用：${cause instanceof Error ? cause.message : "未知错误"}`,
          { cause },
        );
      throw cause;
    }
  }
  const result = await requestMemory(method, params);
  if (method === "memory/forget" && (result === null || !("ok" in result) || result.ok !== true))
    throw new Error(`删除结果未确认，请先运行 codant memory show ${id} 核实，再决定是否重试`);
  const output =
    JSON.stringify(method === "memory/forget" ? { ok: true, id } : result, null, 2) + "\n";
  try {
    await writeOutput(output);
  } catch (cause) {
    if (method === "memory/forget")
      throw new Error(
        `删除已确认（${id}），但输出失败：${cause instanceof Error ? cause.message : "未知错误"}`,
        { cause },
      );
    throw cause;
  }
  if (
    method === "memory/catalog" &&
    params.scope === "project" &&
    params.cursor === undefined &&
    process.stdin.isTTY === true &&
    process.stdout.isTTY === true &&
    process.stderr.isTTY === true
  ) {
    const page = memoryCatalogResponseSchema.safeParse(result);
    if (page.success && page.data.currentScope !== "user" && page.data.currentScope !== "all") {
      const exact = page.data.currentScope.startsWith("v2-");
      const empty = page.data.data.length === 0 && page.data.nextCursor === undefined;
      if (empty || (exact && page.data.data.length > 0)) writeOptionalHint(exact, empty);
    }
  }
}

/** A supplemental hint must not turn a completed JSON query into an output failure. */
function writeOptionalHint(exact: boolean, empty: boolean): void {
  const stream = process.stderr;
  if (stream.destroyed || stream.writableEnded) return;
  const cleanup = (): void => {
    stream.off("error", onError);
    stream.off("close", onClose);
  };
  const onError = (): void => cleanup();
  const onClose = (): void => cleanup();
  try {
    stream.once("error", onError);
    stream.once("close", onClose);
    stream.write(
      (exact ? "目录身份未确认，当前按路径原拼写查找。\n" : "") +
        (empty
          ? "当前项目没有显示记忆。可运行 codant memory list --scope all，\n再用 codant memory show <完整ID> 查看并核对所属项目。\n"
          : ""),
      (error) => {
        // Node emits the stream error after its write callback; retain the listener until then.
        if (error == null) cleanup();
      },
    );
  } catch {
    cleanup();
  }
}

async function writeOutput(output: string): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    let settled = false;
    const finish = (error?: Error, awaitingError = false): void => {
      if (!awaitingError) {
        process.stdout.off("error", onError);
        process.stdout.off("close", onClose);
      }
      if (settled) return;
      settled = true;
      if (error) reject(error);
      else resolve();
    };
    const onError = (error: Error): void => finish(error);
    const onClose = (): void => finish(new Error("stdout在输出完成前关闭"));
    process.stdout.once("error", onError);
    process.stdout.once("close", onClose);
    try {
      process.stdout.write(output, (error) => finish(error ?? undefined, error != null));
    } catch (error) {
      finish(error instanceof Error ? error : new Error("stdout输出失败"));
    }
  });
}
