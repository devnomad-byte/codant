/** A deliberately small complete-command exemption, never a shell parser or sandbox. */
export function isSafeCommand(command: string): boolean {
  // Reject expansion, quoting, control syntax and platform-specific escape forms in full.
  if (!/^[A-Za-z0-9_./:@=+, -]+$/.test(command)) return false;
  const [program, ...args] = command.trim().split(/ +/);
  const operand = (arg: string): boolean => arg.length > 0 && !arg.startsWith("-");
  switch (program) {
    case "node":
    case "npm":
    case "pnpm":
      return args.length === 1 && args[0] === "--version";
    case "pwd":
      return args.length === 0 || (args.length === 1 && /^(?:-L|-P)$/.test(args[0] ?? ""));
    case "echo":
      return true;
    case "ls":
      return args.every((arg) => operand(arg) || /^-[alh1]+$/.test(arg));
    case "cat":
      return args.every((arg) => operand(arg) || /^-[nbsETvA]+$/.test(arg));
    case "wc":
      return args.every((arg) => operand(arg) || /^-[cwlmL]+$/.test(arg));
    case "which":
      return args.length > 0 && args.every((arg) => operand(arg) || arg === "-a");
    case "head":
    case "tail":
      for (let index = 0; index < args.length; index++) {
        const arg = args[index] ?? "";
        if (operand(arg)) continue;
        if ((arg !== "-n" && arg !== "-c") || !/^\d+$/.test(args[++index] ?? "")) return false;
      }
      return true;
    default:
      // git may invoke configured helpers; date/find differ by platform or accept mutation flags.
      return false;
  }
}
