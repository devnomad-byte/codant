/**
 * Escaping adapted unchanged from cross-spawn 7.0.6 lib/util/escape.js (MIT).
 * Copyright (c) 2018 Made With MOXY Lda <hello@moxy.studio>
 * Source SHA256: 5d61b2829e0e7912874e1e664146554d0cd02fd5524abf4ea59a879f0fc30675
 * https://github.com/moxystudio/node-cross-spawn/blob/v7.0.6/lib/util/escape.js
 * Full original license is retained in THIRD_PARTY_NOTICES.md.
 * Preserve the patched expressions; they avoid the backtracking flaw in older versions.
 */
const metaCharsRegExp = /([()\][%!^"`<>&|;, *?])/g;

function escapeCommand(arg: string): string {
  return arg.replace(metaCharsRegExp, "^$1");
}

function escapeArgument(value: string, doubleEscapeMetaChars: boolean): string {
  let arg = `${value}`;
  arg = arg.replace(/(?=(\\+?)?)\1"/g, '$1$1\\"');
  arg = arg.replace(/(?=(\\+?)?)\1$/, "$1$1");
  arg = `"${arg}"`;
  arg = arg.replace(metaCharsRegExp, "^$1");
  if (doubleEscapeMetaChars) arg = arg.replace(metaCharsRegExp, "^$1");
  return arg;
}

export function windowsMcpCommandLine(command: string, args: readonly string[]): string {
  if (/[\0\r\n%!]/.test(command) || args.some((arg) => /[\0\r\n%!]/.test(arg)))
    throw new Error("MCP batch argv expansion is unsupported; use an explicit executable");
  const doubleEscape = /node_modules[\\/].bin[\\/][^\\/]+\.cmd$/i.test(command);
  const shellCommand = [
    escapeCommand(command),
    ...args.map((arg) => escapeArgument(arg, doubleEscape)),
  ].join(" ");
  return `"${shellCommand}"`;
}
