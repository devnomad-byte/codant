import { ConfigError } from "../model/types.js";

/** Rejection before a cold restore creates or selects a session. */
export class SessionResumeWorkspaceError extends ConfigError {}
