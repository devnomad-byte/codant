import {
  createSessionImageClient,
  SessionImageClientError,
} from "@codant/api/session-image-client";
import type { InputImage } from "@codant/api/image-input-protocol";
import { DailyToolsUnavailableError, hasDailySubmissionFields } from "@codant/api/daily-protocol";
import { TuiNotSentError } from "./connection-frame.js";
import type { SessionSendV13Params } from "@codant/api/daily-input-protocol";
import type { SessionSendV6Response, SessionTaskAcceptedNotification } from "@codant/api/protocol";

interface SessionClient {
  call<T>(
    method: string,
    params: Record<string, unknown>,
    timeout?: number,
    read?: (value: unknown) => T,
  ): Promise<T>;
  on(event: string, listener: (value: unknown) => void): unknown;
  off(event: string, listener: (value: unknown) => void): unknown;
}
export function sendLegacySession(
  client: Pick<SessionClient, "call">,
  sessionId: string,
  text: string,
  rest: unknown[],
): Promise<{
  reply: string;
  pressure?: { ratio: number; source: "usage" | "estimate" };
}> {
  if (hasDailySubmissionFields(rest[0]))
    throw new TuiNotSentError(new DailyToolsUnavailableError().message);
  const images = (rest[0] as { images?: readonly InputImage[] } | undefined)?.images;
  return client.call(
    "session/send",
    {
      sessionId,
      text,
      ...(images === undefined
        ? {}
        : {
            images: images.map((img) => ({
              mime: img.mime,
              dataB64: img.dataB64,
              ...(img.detail === undefined ? {} : { detail: img.detail }),
            })),
          }),
    },
    600_000,
  );
}
export async function sendSessionSubmission(
  client: SessionClient,
  params: SessionSendV13Params,
  isCurrent: () => boolean,
  onAccepted?: (receipt: SessionTaskAcceptedNotification) => void,
  supportsImageInput = false,
  supportsFileInput = false,
  supportsInit = false,
): Promise<SessionSendV6Response> {
  try {
    return await createSessionImageClient({
      call: (method, value, timeout) => client.call(method, value, timeout),
      supported: true,
      supportsImageInput,
      supportsFileInput,
      supportsInit,
      isCurrent,
      isNotSent: (error) => error instanceof TuiNotSentError,
      observeAccepted: (listener) => {
        client.on("taskAccepted", listener);
        return () => {
          client.off("taskAccepted", listener);
        };
      },
    }).send(params, onAccepted);
  } catch (error) {
    if (error instanceof SessionImageClientError && error.kind === "not_sent")
      throw new TuiNotSentError(error.message, { cause: error });
    throw error;
  }
}
