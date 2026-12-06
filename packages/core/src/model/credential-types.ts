export type CredentialSource = "env" | "auth-file" | "keyring" | "none" | "missing";
export interface CredentialMetadata {
  readonly source: CredentialSource;
  readonly verification: "configured-unverified";
  readonly envNames: readonly string[];
}
export interface CredentialResolution {
  readonly apiKey?: string;
  readonly source?: "env" | "auth-file" | "keyring";
  readonly envNames: readonly string[];
}
export interface CredentialMutationOptions {
  readonly authFile?: string;
  readonly apiKeyEnv?: string;
  readonly requireMissing?: boolean;
}
export interface CredentialMutationResult {
  readonly provider: string;
  readonly operation: "login" | "logout";
  readonly storage: "auth-file" | "keyring" | "none";
  readonly status: "completed" | "failed" | "partial" | "unknown";
  readonly phase: "backend-save" | "backend-delete" | "reference-commit" | "complete";
  readonly backendOutcome: "saved" | "deleted" | "absent" | "unmodified" | "unknown";
  readonly referenceCommitted: boolean;
  readonly envOverrides: boolean;
  readonly error?: { readonly code: string; readonly message: string };
}
