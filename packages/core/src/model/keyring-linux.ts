import {
  assertKeyringProvider,
  decodeKeyringSecret,
  encodeKeyringSecret,
  KeyringOperationError,
} from "./keyring-common.js";
import type { KeyringBackend } from "./keyring.js";
import type { KeyringOperation } from "./keyring-common.js";
import { keyringCommandEnv } from "./keyring-process.js";
import type { KeyringProcessOwner } from "./keyring-process.js";
import { resolveSecretTool } from "./keyring-executable.js";

/** Keep the original codant/provider attribute pair and Base64 stored value. */
export function createLinuxKeyringBackend(owner: KeyringProcessOwner): KeyringBackend {
  const call = async (operation: KeyringOperation, provider: string, secret?: string) => {
    assertKeyringProvider(provider, operation);
    const args =
      operation === "save"
        ? ["store", "--label=codant", "codant", provider]
        : [operation === "load" ? "lookup" : "clear", "codant", provider];
    const input = Buffer.from(
      operation === "save" ? encodeKeyringSecret(secret ?? "") : "",
      "utf8",
    );
    // secret-tool has an 8192-byte stdin allocation; never accept its truncated-save path.
    if (input.length >= 8192) {
      input.fill(0);
      throw new KeyringOperationError("invalid", operation);
    }
    try {
      return await owner.run({
        executable: await resolveSecretTool(operation),
        args,
        env: keyringCommandEnv(),
        provider,
        operation,
        stdin: input,
      });
    } finally {
      input.fill(0);
    }
  };
  return {
    status: "available",
    async save(provider, secret) {
      const reply = await call("save", provider, secret);
      try {
        if (reply.code !== 0 || reply.stderrBytes !== 0 || reply.stdout.length !== 0)
          throw new KeyringOperationError("unknown", "save");
      } finally {
        reply.stdout.fill(0);
      }
    },
    async load(provider) {
      const reply = await call("load", provider);
      try {
        // libsecret prints every GError on stderr; exit 1 alone is not no-entry.
        if (reply.code === 1 && reply.stdout.length === 0 && reply.stderrBytes === 0)
          return undefined;
        if (reply.code !== 0 || reply.stderrBytes !== 0)
          throw new KeyringOperationError("unknown", "load");
        let text: string;
        try {
          text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(reply.stdout);
        } catch {
          throw new KeyringOperationError("invalid", "load");
        }
        return decodeKeyringSecret(text);
      } finally {
        reply.stdout.fill(0);
      }
    },
    async delete(provider) {
      const reply = await call("delete", provider);
      try {
        if (reply.code === 1 && reply.stdout.length === 0 && reply.stderrBytes === 0) return false;
        if (reply.code !== 0 || reply.stderrBytes !== 0 || reply.stdout.length !== 0)
          throw new KeyringOperationError("unknown", "delete");
        return true;
      } finally {
        reply.stdout.fill(0);
      }
    },
  };
}
