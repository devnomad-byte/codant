import { stdin as input } from "node:process";
import { relative } from "node:path";

import {
  discoverModels,
  listModelsLocal,
  listModelProviders,
  getModelSuggestions,
  modelConfigPaths,
  testModel,
  useModel,
} from "@codant/api/model";
import { loginCommand, logoutCommand } from "./model-credentials.js";
import { describeModelStatus } from "./model-status.js";
import { runCapacityCommand } from "./model-capacity.js";
import { runModelCapabilitiesCommand } from "./model-vision.js";
const PROVIDER_HINTS = ["deepseek", "bigmodel", "zai", "moonshot", "minimax"];
const DISCOVERY_NOTICE =
  "模型发现由已运行的 daemon 使用其配置、环境变量与凭证执行；不会继承当前 CLI 新增的环境变量。请先运行 codant serve。\n";

/** test/discover统一经daemon；本地配置操作仍由当前CLI管理。 */
export async function runModelCommand(
  args: readonly string[],
  host?: { readonly version: string; readonly interactive: boolean },
): Promise<number> {
  const sub = args[0];
  const rest = args.slice(1);
  if (sub === "list") return listCommand();
  if (sub === "test") return testCommand(rest);
  if (sub === "login") return loginCommand(rest);
  if (sub === "logout") return logoutCommand(rest);
  if (sub === "discover") return discoverCommand(rest);
  if (sub === "use") return useCommand(rest);
  if (sub === "setup") {
    if (rest.length > 0) {
      process.stderr.write("用法: codant model setup\n");
      return 1;
    }
    return setupCommand(host);
  }
  if (sub === "providers") return providersCommand();
  if (sub === "capacity") return runCapacityCommand(rest);
  if (sub === "capabilities") return runModelCapabilitiesCommand(rest);
  process.stderr.write(
    "用法: codant model <list|test|login|logout|discover|use|setup|providers|capacity|capabilities>；运行 codant --help 查看说明。\n",
  );
  return 1;
}

async function listCommand(): Promise<number> {
  const { models } = await listModelsLocal();
  if (models.length === 0) {
    const paths = modelConfigPaths();
    process.stdout.write(
      `尚未配置任何模型。请先运行 codant serve；本地服务可再运行 codant model discover ollama 或 lmstudio（默认无需密钥，不会自动启动或下载服务）。\n其他厂商：\n  1) codant model login <厂商> [--keyring]   （${PROVIDER_HINTS.join(" / ")}）\n  2) codant model discover <厂商>\n  3) codant model use <别名>\n配置文件：${paths.config}；密钥文件：${paths.auth}\n`,
    );
    return 0;
  }
  for (const model of models) {
    process.stdout.write(
      `${model.isDefault ? "*" : " "} ${model.alias}  ${model.provider}/${model.model}  [${model.wire}]  ${describeModelStatus(model)}${model.credential === "missing" ? `  （设置密钥：${model.envNames.join("/")} 或 codant model login ${model.provider}）` : ""}\n`,
    );
  }
  return 0;
}

async function testCommand(rest: readonly string[]): Promise<number> {
  let alias: string | undefined;
  let vision = false;
  for (const arg of rest) {
    if (arg === "--vision" && !vision) vision = true;
    else if (
      arg.length > 0 &&
      !arg.startsWith("-") &&
      !/[\u0000-\u001f\u007f]/u.test(arg) &&
      alias === undefined
    )
      alias = arg;
    else {
      process.stderr.write(
        "用法: codant model test [别名] [--vision]；图片专项仅发送固定自有图片。\n",
      );
      return 1;
    }
  }
  process.stdout.write("正在准备模型检测；服务刚启动时可能等待启动保护结束，再开始单项检查。\n");
  const report = await testModel({
    ...(alias === undefined ? {} : { model: alias }),
    ...(vision ? { check: "vision" as const } : {}),
  });
  let allPass = true;
  for (const check of report.checks) {
    const mark = check.status === "pass" ? "✔" : check.status === "timeout" ? "⏱" : "✘";
    if (check.status !== "pass") allPass = false;
    process.stdout.write(
      `${mark} ${check.check}  ${check.status}  ${check.latencyMs}ms${check.model !== undefined ? `  (${check.model})` : ""}${check.detail !== undefined ? `  ${check.detail}` : ""}\n`,
    );
  }
  process.stdout.write(`model ${report.model} ${allPass ? "全部通过" : "存在失败项"}\n`);
  if (vision)
    process.stdout.write(
      "图片专项仅检测固定无用户内容图片；结果仅适用于本次配置/账户，不自动授予能力。\n",
    );
  return allPass ? 0 : 1;
}

async function discoverCommand(rest: readonly string[]): Promise<number> {
  const provider = rest[0];
  if (
    rest.length > 1 ||
    (provider !== undefined &&
      (provider.length === 0 ||
        provider.startsWith("--") ||
        Buffer.byteLength(provider, "utf8") > 512 ||
        /[\u0000-\u001f\u007f]/u.test(provider)))
  ) {
    process.stderr.write("用法: codant model discover [厂商]；已有模型也会刷新所选服务目录。\n");
    return 1;
  }
  process.stdout.write(DISCOVERY_NOTICE);
  return reportDiscovery(await discoverModels(provider === undefined ? {} : { provider }));
}

/** Only successfully committed IDs are presented as new configuration. */
function reportDiscovery(result: Awaited<ReturnType<typeof discoverModels>>): number {
  const { reports, totals } = result;
  process.stdout.write("Daemon配置：" + JSON.stringify(result.configSource) + "\n");
  if (totals.providers === 0) {
    process.stdout.write(
      "尚无已配置厂商可刷新；可显式运行 codant model discover ollama 或 lmstudio。\n",
    );
    return 0;
  }
  const reasons = {
    unavailable: "服务暂不可用",
    timeout: "服务响应超时",
    auth: "鉴权未通过",
    protocol: "模型目录格式不兼容",
    invalid: "端点或配置无效/已改变",
    unknown: "原操作尚未确认",
  } as const;
  let failed = totals.failed > 0;
  for (const report of reports) {
    if (report.status === "failed" || report.reason === "unknown") failed = true;
    const state =
      report.status === "discovered"
        ? "新目录已提交"
        : report.status === "unchanged"
          ? "服务目录已读取，已有别名保留"
          : report.status === "empty"
            ? "服务目录已读取，暂无可见模型"
            : report.status === "skipped"
              ? "本次未提交新模型"
              : "发现未完成";
    const reason = report.reason === undefined ? "" : "（" + reasons[report.reason] + "）";
    process.stdout.write(report.provider + "：" + state + reason + "\n");
    for (const added of report.added) {
      const source =
        added.contextBudget.source === "configured"
          ? "配置预算"
          : added.contextBudget.source === "conservative-local"
            ? "本地保守预算"
            : "产品默认预算";
      process.stdout.write(
        "+ " +
          added.alias +
          "  服务可见，未确认加载或兼容；" +
          source +
          " " +
          added.contextWindow +
          " tokens，服务窗口未验证。\n",
      );
    }
    if (report.status === "empty" || report.status === "failed" || report.status === "skipped") {
      const suggestions = getModelSuggestions(report.provider);
      process.stdout.write(
        suggestions.length > 0
          ? "  目录建议（未确认安装、加载、能力或实际窗口，不自动配置）：" +
              suggestions.join(", ") +
              "\n"
          : '  暂无目录建议；可按服务实际 ID 在 config.toml 手填模型（origin="manual"）。\n',
      );
    }
    if (report.skippedNonChat.length > 0)
      process.stdout.write("  跳过非对话模型：" + report.skippedNonChat.join(", ") + "\n");
  }
  process.stdout.write(
    `统计：${totals.providers}个厂商，已新增${totals.added}个模型，跳过${totals.skippedNonChat}个非对话模型，${totals.failed}个厂商失败。\n`,
  );
  if (result.truncated)
    process.stdout.write(
      "成功提交的模型条目已完整保存在上述 daemon 配置；此处只截断展示。配置路径相同时可用 codant model list 查看。\n",
    );
  process.stdout.write(
    relative(modelConfigPaths().config, result.configSource) === ""
      ? "现有别名和默认配置保留；可用 model use 选择，model test 验证所选连接。\n"
      : "当前CLI使用不同配置；请在上述daemon配置中查阅完整结果并设置默认模型。\n",
  );
  return failed ? 1 : 0;
}

async function useCommand(rest: readonly string[]): Promise<number> {
  const alias = rest[0];
  if (alias === undefined) {
    process.stderr.write("用法: codant model use <别名>（可用别名见 codant model list）\n");
    return 1;
  }
  await useModel(alias);
  process.stdout.write(`默认模型已设为 ${alias}。\n`);
  return 0;
}

async function setupCommand(
  host: { readonly version: string; readonly interactive: boolean } | undefined,
): Promise<number> {
  if (!input.isTTY || !process.stdout.isTTY || host?.interactive !== true) {
    process.stderr.write(
      "首配需要可交互终端；不会将密钥降级为回显输入。请在支持的终端运行 codant model setup。\n",
    );
    return 1;
  }
  const { runTui } = await import("./tui/session.js");
  return runTui({ animation: true, ascii: false, setup: true }, host.version);
}

async function providersCommand(): Promise<number> {
  const providers = await listModelProviders();
  if (providers.length === 0) {
    process.stdout.write("没有可用厂商。在 config.toml 添加 [providers.<id>] 或使用内置预设。\n");
    return 0;
  }
  for (const provider of providers) {
    const tag = provider.builtin ? "内置" : "自定义";
    const env = provider.apiKeyEnv !== undefined ? `  密钥env: ${provider.apiKeyEnv}` : "";
    process.stdout.write(`${tag}  ${provider.id}  [${provider.type}]  ${provider.baseUrl}${env}\n`);
  }
  process.stdout.write(
    `\n增加厂商：在 ${modelConfigPaths().config} 追加——\n[providers.my-vendor]\ntype = "openai-chat-completions"\nbase_url = "https://your-endpoint/v1"\napi_key_env = "MY_VENDOR_KEY"\n然后 codant model login my-vendor && codant model discover my-vendor\n`,
  );
  return 0;
}
