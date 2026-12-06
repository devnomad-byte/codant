import type { ExecMode } from "@codant/api/exec";

export interface ParsedExecArgs {
  readonly command: "run" | "resume";
  readonly help?: true;
  readonly prompt?: string;
  /** Only an explicit '-' marker; the entry owns implicit pipe detection. */
  readonly stdin: boolean;
  readonly json: boolean;
  readonly progress?: true;
  readonly outputFile?: string;
  readonly mode: ExecMode;
  readonly model?: string;
  readonly ephemeral: boolean;
  readonly skipGitRepoCheck: boolean;
  readonly images: readonly string[];
  readonly checkIds?: readonly string[];
}

// Syntax validation only. A parsed mode does not authorize any operation.
const MODES: readonly ExecMode[] = ["plan", "confirm", "auto", "full"];
const MAX_IMAGES = 4;

function isExecMode(value: string): value is ExecMode {
  return MODES.some((mode) => mode === value);
}

/** Parse the original tokens after 'exec', without reading input or invoking API code. */
export function parseExecArgs(argv: readonly string[]): ParsedExecArgs {
  const command = argv[0] === "resume" ? "resume" : "run";
  const options = new Set<string>();
  const prompt: string[] = [];
  const images: string[] = [];
  const checkIds = new Set<string>();
  let literal = false;
  let stdin = false;
  let json = false;
  let help = false;
  let progress = false;
  let outputFile: string | undefined;
  let mode: ExecMode = "confirm";
  let model: string | undefined;
  let ephemeral = false;
  let skipGitRepoCheck = false;
  let last = false;

  const once = (option: string): void => {
    if (options.has(option)) throw new Error(`codant exec：选项 ${option} 不能重复。`);
    options.add(option);
  };
  const valueAfter = (option: string, index: number): string => {
    const value = argv[index + 1];
    if (value === undefined || value.trim().length === 0 || value.startsWith("-")) {
      throw new Error(`codant exec：选项 ${option} 缺少值（值不能以 '-' 开头）。`);
    }
    return value;
  };

  for (let index = command === "resume" ? 1 : 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === undefined) throw new Error("codant exec：参数列表不完整。");
    if (literal) {
      prompt.push(arg);
      continue;
    }
    if (arg === "--") {
      literal = true;
      continue;
    }
    if (arg === "-") {
      if (stdin) throw new Error("codant exec：stdin 标记 '-' 不能重复。");
      stdin = true;
      continue;
    }
    switch (arg) {
      case "--help":
      case "-h":
        once("--help");
        help = true;
        break;
      case "--json":
        once(arg);
        json = true;
        break;
      case "--progress":
        once(arg);
        progress = true;
        break;
      case "--ephemeral":
        once(arg);
        ephemeral = true;
        break;
      case "--skip-git-repo-check":
        once(arg);
        skipGitRepoCheck = true;
        break;
      case "-o":
      case "--output-last-message":
        once("--output-last-message");
        outputFile = valueAfter(arg, index);
        index += 1;
        break;
      case "--mode": {
        once(arg);
        const value = valueAfter(arg, index);
        if (!isExecMode(value)) {
          throw new Error("codant exec：未知 --mode（plan|confirm|auto|full）。");
        }
        mode = value;
        index += 1;
        break;
      }
      case "--model":
        once(arg);
        model = valueAfter(arg, index);
        index += 1;
        break;
      case "--image":
        if (images.length === MAX_IMAGES) {
          throw new Error(`codant exec：--image 最多 ${MAX_IMAGES} 张。`);
        }
        images.push(valueAfter(arg, index));
        index += 1;
        break;
      case "--check": {
        const id = valueAfter(arg, index);
        if (!/^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/u.test(id))
          throw new Error("codant exec：--check 需要合法的可信检查 ID。");
        if (checkIds.has(id) || checkIds.size >= 32)
          throw new Error("codant exec：--check 最多 32 项，ID 不能重复。");
        checkIds.add(id);
        index += 1;
        break;
      }
      case "--last":
        if (command !== "resume") {
          throw new Error("codant exec：--last 仅用于 exec resume --last。");
        }
        once(arg);
        last = true;
        break;
      default:
        if (arg.startsWith("-")) {
          throw new Error(
            `codant exec：第 ${index + 1} 个参数是未知选项；选项形正文请放在 '--' 之后。`,
          );
        }
        prompt.push(arg);
    }
  }

  if (command === "resume" && !last && !help) {
    throw new Error("codant exec resume：需要 --last；指定会话 ID 尚不支持。");
  }
  return Object.freeze({
    command,
    ...(help ? { help: true as const } : {}),
    ...(prompt.length > 0 ? { prompt: prompt.join(" ") } : {}),
    stdin,
    json,
    ...(progress ? { progress: true as const } : {}),
    ...(outputFile === undefined ? {} : { outputFile }),
    mode,
    ...(model === undefined ? {} : { model }),
    ephemeral,
    skipGitRepoCheck,
    images: Object.freeze(images),
    ...(checkIds.size === 0 ? {} : { checkIds: Object.freeze([...checkIds]) }),
  });
}
