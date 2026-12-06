import { GitReadError, openGitRead } from "./git-read.js";
import type { GitReadContext, GitReadOperation } from "./git-read.js";
import { windowsNativeFailureSuffix } from "../sandbox/windows-native-failure.js";

/** Every ordinary consumer closes the same prepared source, including failures before spawn. */
export async function withGitRead<T>(
  context: GitReadContext,
  consume: (operation: GitReadOperation) => Promise<T>,
): Promise<T> {
  const operation = openGitRead(context);
  let failed = false,
    cause: unknown;
  try {
    return await consume(operation);
  } catch (error) {
    failed = true;
    cause = error;
    throw error;
  } finally {
    try {
      await operation.finish();
    } catch (closeError) {
      const diagnostic = windowsNativeFailureSuffix(cause, closeError);
      throw new GitReadError("close", {
        kind: "unconfirmed",
        cause: failed
          ? new AggregateError([cause, closeError], "Git原读取及同来源关闭未确认" + diagnostic, {
              cause,
            })
          : diagnostic
            ? new Error("Git原关闭未确认" + diagnostic, { cause: closeError })
            : closeError,
        confirmClose: () => operation.finish(),
      });
    }
  }
}
