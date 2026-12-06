import { sanitize } from "./screen-text.js";

export const LOCAL_COMMANDS = new Set([
  "/help",
  "/status",
  "/quit",
  "/exit",
  "/resume",
  "/sessions",
  "/new",
  "/ants",
]);

const SINGLE_LINE_COMMANDS = new Set([
  ...LOCAL_COMMANDS,
  "/computer",
  "/copy",
  "/queue",
  "/model",
  "/rules",
  "/skills",
  "/mcp",
  "/network",
  "/sandbox",
  "/init",
  "/mode",
  "/diff",
  "/usage",
  "/capacity",
  "/compact",
  "/context",
  "/refresh",
  "/remember",
  "/image",
  "/screen",
  "/ant",
  "/memory",
  "/forget",
]);

const EARLY_MULTILINE_COMMANDS = new Set(["/computer", "/sandbox"]);
const QUEUE_ACTION =
  /^\/queue\s+(?:mode(?=\s|$)|saved$|(?:drafts|show|check|restore|copy|restore-here|copy-edit|restore-edit|edit-original|discard|discard-refused)(?:\s+\S+)?$)/u;

export function startsLocalCommand(text: string): boolean {
  const command = text.trimStart().split(/\s+/u, 1)[0] ?? "";
  return SINGLE_LINE_COMMANDS.has(command) || command === "/task" || command === "/skill";
}

export function ambiguousLocalCommand(text: string): boolean {
  if (!/[\r\n\v\f\u2028\u2029]/u.test(text)) return false;
  const trimmed = text.trim();
  const name = trimmed.split(/\s+/u, 1)[0] ?? "";
  if (!SINGLE_LINE_COMMANDS.has(name)) return false;
  if (/[\r\v\f\u2028\u2029]/u.test(text)) return true;
  return (
    !trimmed.includes("\n") || EARLY_MULTILINE_COMMANDS.has(name) || QUEUE_ACTION.test(trimmed)
  );
}

export function sanitizeCommandName(text: string): string {
  return sanitize((text.split(/\s+/)[0] ?? text).slice(0, 20));
}
