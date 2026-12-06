type GitClassification = "ordinary" | "dangerous" | "unknown" | undefined;
type Options = { flags: Set<string>; valued: Set<string>; positionals: string[]; unknown: boolean };
const program = (value: string): string => value.split(/[/\\]/u).at(-1)?.toLowerCase() ?? "";
const isGit = (value: string): boolean => ["git", "git.exe"].includes(program(value));
const assignment = (value: string): boolean => /^[A-Za-z_][A-Za-z0-9_]*=/u.test(value);
const containsGit = (argv: readonly string[]): boolean =>
  argv.some((value) => isGit(value) || /^\s*git(?:\.exe)?(?:\s|$)/iu.test(value));

/** Only existing finite wrappers and documented Git global options; never a shell parser. */
function gitArguments(argv: readonly string[]): readonly string[] | "unknown" | undefined {
  if (argv.length > 256 || argv.reduce((sum, value) => sum + value.length, 0) > 65536)
    return containsGit(argv) ? "unknown" : undefined;
  let index = 0,
    wrappers = 0;
  while (index < argv.length) {
    while (assignment(argv[index] ?? "")) index++;
    const wrapper = program(argv[index] ?? "");
    if (!["env", "nohup", "nice"].includes(wrapper)) break;
    if (++wrappers > 8) return containsGit(argv.slice(index)) ? "unknown" : undefined;
    index++;
    while (index < argv.length) {
      const arg = argv[index] ?? "";
      if (arg === "--") {
        index++;
        break;
      }
      if (wrapper === "env" && assignment(arg)) {
        index++;
        continue;
      }
      if (!arg.startsWith("-") || arg === "-") break;
      if (wrapper === "env" && ["-i", "--ignore-environment"].includes(arg)) {
        index++;
        continue;
      }
      if (wrapper === "env" && ["-u", "--unset", "-C", "--chdir"].includes(arg)) {
        if (argv[index + 1] === undefined || argv[index + 1] === "")
          return containsGit(argv.slice(index)) ? "unknown" : undefined;
        index += 2;
        continue;
      }
      if (wrapper === "env" && /^(?:--unset|--chdir)=.+/u.test(arg)) {
        index++;
        continue;
      }
      if (wrapper === "nice" && ["-n", "--adjustment"].includes(arg)) {
        if (!/^-?\d+$/u.test(argv[index + 1] ?? ""))
          return containsGit(argv.slice(index)) ? "unknown" : undefined;
        index += 2;
        continue;
      }
      if (wrapper === "nice" && /^(?:--adjustment=-?\d+|-\d+)$/u.test(arg)) {
        index++;
        continue;
      }
      return containsGit(argv.slice(index)) ? "unknown" : undefined;
    }
  }
  if (!isGit(argv[index] ?? "")) {
    // A privileged or unsupported wrapper is not interpreted as permission for its Git payload.
    return ["sudo", "doas", "pkexec"].includes(program(argv[index] ?? "")) &&
      containsGit(argv.slice(index + 1))
      ? "unknown"
      : undefined;
  }
  index++;
  const globalFlags = new Set([
    "--no-pager",
    "-P",
    "--paginate",
    "-p",
    "--bare",
    "--no-replace-objects",
    "--literal-pathspecs",
    "--glob-pathspecs",
    "--noglob-pathspecs",
    "--icase-pathspecs",
    "--no-optional-locks",
    "--no-lazy-fetch",
    "--no-advice",
  ]);
  const globalValues = new Set([
    "-C",
    "-c",
    "--git-dir",
    "--work-tree",
    "--namespace",
    "--config-env",
  ]);
  while (index < argv.length) {
    const arg = argv[index] ?? "";
    if (arg === "--") {
      index++;
      break;
    }
    if (!arg.startsWith("-")) break;
    if (globalFlags.has(arg)) {
      index++;
      continue;
    }
    if (globalValues.has(arg)) {
      if (argv[index + 1] === undefined || argv[index + 1] === "") return "unknown";
      index += 2;
      continue;
    }
    const equal = arg.indexOf("=");
    if (
      equal > 0 &&
      (globalValues.has(arg.slice(0, equal)) || arg.slice(0, equal) === "--exec-path") &&
      equal < arg.length - 1
    ) {
      index++;
      continue;
    }
    return "unknown"; // Includes unknown abbreviations and unsupported attached -C/-c.
  }
  return argv.slice(index);
}

/** Consume known option values and -- before interpreting any positional refspec/path. */
function options(
  args: readonly string[],
  flags: readonly string[],
  shorts: Readonly<Record<string, string>>,
  values: readonly string[] = [],
  shortValues: Readonly<Record<string, string>> = {},
  optionalValues: readonly string[] = [],
): Options {
  const result: Options = { flags: new Set(), valued: new Set(), positionals: [], unknown: false };
  let paths = false;
  for (let index = 0; index < args.length; index++) {
    const arg = args[index] ?? "";
    if (paths || !arg.startsWith("-") || arg === "-") {
      result.positionals.push(arg);
      continue;
    }
    if (arg === "--") {
      paths = true;
      continue;
    }
    if (arg.startsWith("--")) {
      const equal = arg.indexOf("=");
      const name = arg.slice(2, equal < 0 ? undefined : equal);
      const disabled = name.startsWith("no-");
      const key = disabled ? name.slice(3) : name;
      if (flags.includes(key) || optionalValues.includes(key)) {
        if (equal >= 0 && (disabled || !optionalValues.includes(key))) {
          result.unknown = true;
          break;
        }
        if (disabled) result.flags.delete(key);
        else result.flags.add(key);
        continue;
      }
      if (!disabled && values.includes(name)) {
        const value = equal < 0 ? args[++index] : arg.slice(equal + 1);
        if (value === undefined || value === "") {
          result.unknown = true;
          break;
        }
        result.valued.add(name);
        continue;
      }
      result.unknown = true;
      break;
    }
    for (let offset = 1; offset < arg.length; offset++) {
      const letter = arg[offset] ?? "",
        valueKey = shortValues[letter];
      if (valueKey !== undefined) {
        const value = offset + 1 < arg.length ? arg.slice(offset + 1) : args[++index];
        if (value === undefined || value === "") result.unknown = true;
        else result.valued.add(valueKey);
        break;
      }
      const flag = shorts[letter];
      if (flag === undefined) {
        result.unknown = true;
        break;
      }
      result.flags.add(flag);
    }
    if (result.unknown) break;
  }
  return result;
}

function push(args: readonly string[]): GitClassification {
  const parsed = options(
    args,
    [
      "force",
      "delete",
      "all",
      "branches",
      "mirror",
      "prune",
      "force-if-includes",
      "dry-run",
      "quiet",
      "verbose",
      "porcelain",
      "set-upstream",
      "tags",
      "follow-tags",
      "atomic",
      "progress",
      "thin",
      "verify",
      "ipv4",
      "ipv6",
    ],
    {
      f: "force",
      d: "delete",
      n: "dry-run",
      q: "quiet",
      v: "verbose",
      u: "set-upstream",
      "4": "ipv4",
      "6": "ipv6",
    },
    ["repo", "receive-pack", "exec", "push-option", "recurse-submodules"],
    { o: "push-option" },
    ["force-with-lease", "signed"],
  );
  if (
    [
      "force",
      "force-with-lease",
      "force-if-includes",
      "delete",
      "all",
      "branches",
      "mirror",
      "prune",
    ].some((flag) => parsed.flags.has(flag))
  )
    return "dangerous";
  if (parsed.unknown) return "unknown";
  const repoOption = parsed.valued.has("repo");
  const refspecs = repoOption ? parsed.positionals : parsed.positionals.slice(1);
  // ':' alone means matching branches; ':name' is deletion. Both require the existing broad-push ban.
  for (let index = 0; index < refspecs.length; index++) {
    const value = refspecs[index] ?? "";
    if (value === "tag") {
      if (refspecs[++index] === undefined) return "unknown";
      continue;
    }
    if (value.startsWith("+") || value.startsWith(":")) return "dangerous";
  }
  return "ordinary";
}

export function classifyGitCommand(argv: readonly string[]): GitClassification {
  const normalized = gitArguments(argv);
  if (normalized === undefined || normalized === "unknown") return normalized;
  const sub = normalized[0],
    args = normalized.slice(1);
  if (sub === undefined) return "unknown";
  if (sub === "push") return push(args);
  if (sub === "clean") {
    const parsed = options(
      args,
      ["force", "dry-run", "quiet", "interactive"],
      {
        f: "force",
        n: "dry-run",
        d: "directories",
        x: "ignored",
        X: "ignored-only",
        q: "quiet",
        i: "interactive",
      },
      ["exclude"],
      { e: "exclude" },
    );
    if (parsed.unknown) return "unknown";
    return parsed.flags.has("force") && !parsed.flags.has("dry-run") ? "dangerous" : "ordinary";
  }
  if (sub === "reset") {
    const parsed = options(args, ["hard", "soft", "mixed", "merge", "keep", "quiet", "refresh"], {
      q: "quiet",
      N: "intent-to-add",
      p: "patch",
    });
    if (parsed.flags.has("hard")) return "dangerous";
    return parsed.unknown ? "unknown" : "ordinary";
  }
  if (sub === "restore") {
    const parsed = options(
      args,
      [
        "staged",
        "worktree",
        "ours",
        "theirs",
        "merge",
        "ignore-unmerged",
        "ignore-skip-worktree-bits",
        "recurse-submodules",
        "patch",
      ],
      { S: "staged", W: "worktree", p: "patch", m: "merge" },
      ["source", "conflict"],
      { s: "source" },
    );
    if (parsed.positionals.some((value) => [".", "*", ":/"].includes(value))) return "dangerous";
    return parsed.unknown ? "unknown" : "ordinary";
  }
  if (sub === "checkout") {
    const delimiter = args.indexOf("--");
    if (
      delimiter >= 0 &&
      args.slice(delimiter + 1).some((value) => [".", "*", ":/"].includes(value))
    )
      return "dangerous";
    const parsed = options(
      args,
      ["quiet", "track", "detach", "merge", "patch", "ours", "theirs"],
      { q: "quiet", t: "track", m: "merge", p: "patch", b: "branch" },
      ["conflict"],
      { b: "branch" },
    );
    return parsed.unknown ? "unknown" : "ordinary";
  }
  if (sub === "filter-branch" || (sub === "reflog" && args[0] === "expire")) return "dangerous";
  if (sub === "update-ref") {
    const parsed = options(args, ["delete", "deref", "create-reflog"], { d: "delete" }, [], {
      m: "message",
    });
    if (parsed.flags.has("delete")) return "dangerous";
    return parsed.unknown ? "unknown" : "ordinary";
  }
  // Unsupported aliases/extension commands keep approval; known non-target built-ins retain original policy.
  return [
    "status",
    "diff",
    "log",
    "blame",
    "show",
    "rev-parse",
    "ls-files",
    "ls-tree",
    "cat-file",
    "branch",
    "tag",
    "fetch",
    "pull",
    "add",
    "commit",
    "switch",
    "merge",
    "rebase",
    "stash",
    "remote",
    "config",
    "init",
    "clone",
    "describe",
    "grep",
    "version",
    "help",
    "check-ignore",
    "check-attr",
    "show-ref",
    "reflog",
  ].includes(sub)
    ? "ordinary"
    : "unknown";
}
