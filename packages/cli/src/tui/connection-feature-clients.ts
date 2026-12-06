import { createSessionModelClient } from "@codant/api/session-model-client";
import { createModelSetupClient } from "@codant/api/model-setup-client";
import { createSkillClient } from "@codant/api/skill-client";
import { createMcpClient } from "@codant/api/mcp-client";
import { createNetworkClient } from "@codant/api/network-client";
import { createSandboxClient } from "@codant/api/sandbox";
import { createFileSuggestionClient } from "@codant/api/file-suggestion-client";
import { createPlanClient } from "@codant/api/plan-client";
import { createWorkspaceDiffClient } from "@codant/api/workspace-diff-client";
import { createModelStatusClient } from "@codant/api/model-status-client";
import { createUsageClient } from "@codant/api/usage-client";
import { ModelCapacityClient } from "@codant/api/model-capacity-client";
import { createTaskHistoryClient } from "@codant/api/task-history-client";
import { createTaskChangeClient } from "@codant/api/task-change-client";
import type { negotiateDaemonProtocol } from "./daemon-handshake.js";

interface FeatureConnection {
  call(method: string, params: Record<string, unknown>, timeoutMs?: number): Promise<unknown>;
  isCurrent(): boolean;
  isNotSent(error: unknown): boolean;
  rpcCode(error: unknown): number | undefined;
  rpcMessage?(error: unknown): unknown;
  readonly ready: boolean;
  readonly instanceId: string | undefined;
  readonly capabilities: Awaited<ReturnType<typeof negotiateDaemonProtocol>> | undefined;
}

/** Original feature factories share one captured socket owner and preserve their independent gates. */
export function createTuiFeatureClients(connection: FeatureConnection) {
  const supported = (feature: keyof NonNullable<FeatureConnection["capabilities"]>): boolean =>
    connection.ready && connection.capabilities?.[feature] === true;
  const port = { call: connection.call, isCurrent: connection.isCurrent };
  const classified = {
    ...port,
    isNotSent: connection.isNotSent,
    rpcCode: connection.rpcCode,
  };
  return {
    get modelSetup() {
      return createModelSetupClient({
        ...classified,
        supported: () => supported("supportsModelSetup"),
      });
    },
    get modelSelection() {
      return createSessionModelClient({
        ...classified,
        supported: () => supported("supportsSessionModel"),
      });
    },
    get taskChanges() {
      return createTaskChangeClient({ ...port, supported: supported("supportsTaskChanges") });
    },
    get taskHistory() {
      return createTaskHistoryClient({ ...port, supported: supported("supportsTaskHistory") });
    },
    get capacity() {
      return new ModelCapacityClient({
        ...port,
        supported: supported("supportsModelCapacity"),
        instanceId: connection.instanceId ?? "",
      });
    },
    get models() {
      return createModelStatusClient(classified);
    },
    get fileSuggestions() {
      return createFileSuggestionClient({
        ...port,
        supported: supported("supportsFileSuggestions"),
      });
    },
    get skills() {
      return createSkillClient({ ...port, supported: supported("supportsSkills") });
    },
    get network() {
      return createNetworkClient({ ...classified, supported: supported("supportsNetworkStatus") });
    },
    get sandbox() {
      return createSandboxClient(port);
    },
    get mcp() {
      return createMcpClient({
        ...classified,
        supported: supported("supportsMcp"),
        ...(connection.rpcMessage === undefined ? {} : { rpcMessage: connection.rpcMessage }),
      });
    },
    get workspaceDiff() {
      return createWorkspaceDiffClient({ ...port, supported: supported("supportsWorkspaceDiff") });
    },
    get usage() {
      return createUsageClient({ ...port, supported: supported("supportsUsage") });
    },
    get plans() {
      return createPlanClient({
        ...port,
        supportsTaskPlan: supported("supportsTaskPlan"),
        supportsSessionPlan: supported("supportsSessionPlan"),
        supportsTaskObservation: supported("supportsTaskObservation"),
      });
    },
  };
}
