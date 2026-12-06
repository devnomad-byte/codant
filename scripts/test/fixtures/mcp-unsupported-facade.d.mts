import type { DaemonMcp } from "../../../packages/cli/src/tui/daemon-mcp.js";
/** The callback must use the caller's original forbidden-call/failure registry. */
export declare function createUnsupportedMcpFacade(deny: (label: string) => never): DaemonMcp;
