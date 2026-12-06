import { negotiateSessionProtocol } from "@codant/api/session-handshake";
import type { TuiDaemonClient } from "./connection.js";

export async function negotiateDaemonProtocol(
  client: Pick<TuiDaemonClient, "call">,
  isCurrent: () => boolean,
  isUnsupportedVersion: (error: unknown) => boolean,
  isInvalidInitializeParams: (error: unknown) => boolean = () => false,
): Promise<{
  instanceId: string;
  protocolVersion: string;
  supportsAttachment: boolean;
  supportsResumeCwd: boolean;
  supportsHistory: boolean;
  supportsMemory: boolean;
  supportsMemoryUsage: boolean;
  supportsDesktop: boolean;
  supportsCommandRules: boolean;
  supportsSessionModel: boolean;
  supportsModelSetup: boolean;
  supportsSearchStatusEvents: boolean;
  supportsTaskQueries: boolean;
  supportsTaskHistory: boolean;
  supportsTaskChanges: boolean;
  supportsSubmissions: boolean;
  supportsSkills: boolean;
  supportsMcp: boolean;
  supportsImageInput: boolean;
  supportsFileSuggestions: boolean;
  supportsFileInput: boolean;
  supportsInit: boolean;
  supportsTaskPlan: boolean;
  supportsSessionPlan: boolean;
  supportsTaskObservation: boolean;
  supportsNetworkStatus: boolean;
  supportsUsage: boolean;
  supportsModelCapacity: boolean;
  supportsWorkspaceDiff: boolean;
  supportsDailyTools: boolean;
  supportsInputQueue: boolean;
}> {
  const result = await negotiateSessionProtocol(client, isCurrent, isUnsupportedVersion, {
    nonInteractive: false,
    requestDesktop: true,
    requestCommandRules: true,
    requestSessionModel: true,
    requestModelSetup: true,
    requestSearchStatusEvents: true,
    isInvalidInitializeParams,
  });
  if (!isCurrent()) throw new Error("initialization owner changed");
  if (!result.capabilities.includes("bus/subscribe")) throw new Error("missing bus capability");
  return {
    ...result,
    supportsHistory: result.capabilities.includes("session/history"),
    supportsMemory:
      result.capabilities.includes("memory/catalog") && result.capabilities.includes("memory/read"),
    supportsTaskQueries: ["scheduler/status", "task/inspect", "task/evidence"].every((capability) =>
      result.capabilities.includes(capability),
    ),
    supportsSubmissions: ["session/send-submission", "session/taskAccepted"].every((capability) =>
      result.capabilities.includes(capability),
    ),
  };
}
