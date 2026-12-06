import { readOfflineQueueHistory } from "@codant/api/session-queue-offline";

export async function runQueueHistory(args: readonly string[]): Promise<void> {
  let sessionId: string | undefined;
  let after: number | undefined;
  for (let index = 0; index < args.length; index += 2) {
    const name = args[index];
    const value = args[index + 1];
    if (name === "--session" && sessionId === undefined && value && !value.startsWith("--")) {
      sessionId = value;
    } else if (
      name === "--after" &&
      after === undefined &&
      value &&
      /^(0|[1-9]\d{0,15})$/u.test(value)
    ) {
      after = Number(value);
    } else {
      throw new Error("Usage: codant history --queue [--session ID] [--after SEQ]");
    }
  }

  const page = await readOfflineQueueHistory(process.cwd(), {
    ...(sessionId === undefined ? {} : { sessionId }),
    ...(after === undefined ? {} : { after }),
  }).catch((cause: unknown) => {
    throw new Error(
      "Saved queue unavailable. If Codant's background service is running, stop it normally, then retry from the original workspace.",
      { cause },
    );
  });
  const quote = (value: string): string =>
    JSON.stringify(value).replace(
      /[\u007f-\u009f\u2028\u2029\p{Cf}]/gu,
      (char) => `\\u{${char.codePointAt(0)?.toString(16)}}`,
    );
  process.stdout.write("Saved queue for this workspace (read-only)\n");
  if (page.entries.length === 0) process.stdout.write("No confirmed items on this page.\n");
  for (const item of page.entries) {
    process.stdout.write(
      `${quote(item.sessionId)} ${item.inputId} r${item.revision} | ${item.delivery} | task ${item.taskOutcome} | physical ${item.physicalState} | adoption ${item.adoption} | ${quote(item.preview)}\n`,
    );
  }
  if (page.nextAfter !== undefined)
    process.stdout.write(
      `Continue scanning with the same filters and --after ${page.nextAfter}.\n`,
    );
}
