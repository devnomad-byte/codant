/** Consume the original write callback and its error event without closing host stdio. */
export async function writeCliMessage(
  stream: NodeJS.WriteStream,
  text: string,
  controller?: AbortController,
): Promise<void> {
  let failure: Error | undefined;
  let callbackDone = false;
  let errorObserved = stream.destroyed;
  let resolve!: () => void, reject!: (error: Error) => void;
  const completed = new Promise<void>((done, failed) => {
    resolve = done;
    reject = failed;
  });
  const finish = (): void => {
    if (!callbackDone || (failure !== undefined && !errorObserved)) return;
    if (failure === undefined) resolve();
    else reject(failure);
  };
  const onError = (error: Error): void => {
    failure ??= error;
    controller?.abort();
    errorObserved = true;
    finish();
  };
  const onClose = (): void => {
    errorObserved = true;
    finish();
  };
  stream.on("error", onError);
  stream.once("close", onClose);
  try {
    try {
      stream.write(text, (error) => {
        callbackDone = true;
        if (error != null) {
          failure ??= error;
          controller?.abort();
        }
        finish();
      });
    } catch (error) {
      failure ??=
        error instanceof Error ? error : new Error("IDE bridge output failed", { cause: error });
      controller?.abort();
      callbackDone = true;
      errorObserved = true;
      finish();
    }
    await completed;
  } finally {
    stream.removeListener("error", onError);
    stream.removeListener("close", onClose);
  }
}
