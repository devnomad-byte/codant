import { z } from "zod";

import {
  assertKeyringProvider,
  decodeKeyringSecret,
  encodeKeyringSecret,
  KeyringOperationError,
} from "./keyring-common.js";
import type { KeyringOperation } from "./keyring-common.js";
import type { KeyringBackend } from "./keyring.js";
import { keyringCommandEnv } from "./keyring-process.js";
import type { KeyringProcessOwner } from "./keyring-process.js";
import { resolveVaultPowerShell } from "./keyring-executable.js";

// This script is constant. Neither provider nor secret is interpolated into script/argv.
const VAULT_SCRIPT = String.raw`
$ErrorActionPreference='Stop'
[Console]::InputEncoding=[System.Text.UTF8Encoding]::new($false,$true)
[Console]::OutputEncoding=[System.Text.UTF8Encoding]::new($false,$true)
try {
  $raw=[Console]::In.ReadToEnd()
  if ($raw.Length -gt 65536) { throw [System.ArgumentException]::new() }
  $request=ConvertFrom-Json -InputObject $raw -ErrorAction Stop
  if ($request.version -ne 1 -or $request.operation -notin @('save','load','delete') -or
      $request.provider -isnot [string] -or $request.provider.Length -eq 0 -or
      $request.provider.Contains([char]0)) { throw [System.ArgumentException]::new() }
  $vault=[Windows.Security.Credentials.PasswordVault,Windows.Security.Credentials,ContentType=WindowsRuntime]::new()
  $resource='codant-'+$request.provider
  if ($request.operation -eq 'save') {
    if ($request.secret -isnot [string] -or $request.secret.Length -eq 0) { throw [System.ArgumentException]::new() }
    $credential=[Windows.Security.Credentials.PasswordCredential,Windows.Security.Credentials,ContentType=WindowsRuntime]::new($resource,'codant',$request.secret)
    $vault.Add($credential)
    $reply=@{version=1;state='saved'}
  } else {
    try { $credential=$vault.Retrieve($resource,'codant') }
    catch {
      $cause=$_.Exception
      for ($depth=0; $depth -lt 4 -and $null -ne $cause.InnerException; $depth++) { $cause=$cause.InnerException }
      if ($cause.HResult -eq -2147023728) {
        [Console]::Out.Write((@{version=1;state='missing'} | ConvertTo-Json -Compress)); exit 0
      }
      throw
    }
    if ($request.operation -eq 'load') {
      $credential.RetrievePassword()
      $reply=@{version=1;state='found';payload=$credential.Password}
    } else { $vault.Remove($credential); $reply=@{version=1;state='deleted'} }
  }
  [Console]::Out.Write(($reply | ConvertTo-Json -Compress))
} catch {
  $cause=$_.Exception
  for ($depth=0; $depth -lt 4 -and $null -ne $cause.InnerException; $depth++) { $cause=$cause.InnerException }
  $state='unknown'
  if ($cause.HResult -eq -2147024891) { $state='denied' }
  [Console]::Out.Write((@{version=1;state=$state} | ConvertTo-Json -Compress))
}
`;
const replySchema = z.discriminatedUnion("state", [
  z.strictObject({
    version: z.literal(1),
    state: z.literal("found"),
    payload: z
      .string()
      .min(1)
      .max(24 * 1024),
  }),
  z.strictObject({
    version: z.literal(1),
    state: z.enum(["saved", "missing", "deleted", "denied", "unknown"]),
  }),
]);

/** Original Windows Credential Locker service/account and Base64 payload are retained. */
export function createWindowsKeyringBackend(owner: KeyringProcessOwner): KeyringBackend {
  const call = async (operation: KeyringOperation, provider: string, secret?: string) => {
    assertKeyringProvider(provider, operation);
    const input = Buffer.from(
      JSON.stringify({
        version: 1,
        operation,
        provider,
        ...(operation === "save" ? { secret: encodeKeyringSecret(secret ?? "") } : {}),
      }),
      "utf8",
    );
    const reply = await (async () => {
      try {
        const program = await resolveVaultPowerShell(operation);
        return await owner.run({
          executable: program.executable,
          args: ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", VAULT_SCRIPT],
          env: {
            ...keyringCommandEnv(),
            SystemRoot: program.systemRoot,
            WINDIR: program.systemRoot,
          },
          provider,
          operation,
          stdin: input,
        });
      } finally {
        input.fill(0);
      }
    })();
    try {
      if (reply.code !== 0 || reply.stderrBytes !== 0)
        throw new KeyringOperationError("unknown", operation);
      let raw: unknown;
      try {
        raw = JSON.parse(
          new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(reply.stdout),
        );
      } catch {
        throw new KeyringOperationError("invalid", operation);
      }
      const parsed = replySchema.safeParse(raw);
      if (!parsed.success) throw new KeyringOperationError("invalid", operation);
      if (parsed.data.state === "denied" || parsed.data.state === "unknown")
        throw new KeyringOperationError(parsed.data.state, operation);
      return parsed.data;
    } finally {
      reply.stdout.fill(0);
    }
  };
  return {
    status: "available",
    async save(provider, secret) {
      if ((await call("save", provider, secret)).state !== "saved")
        throw new KeyringOperationError("invalid", "save");
    },
    async load(provider) {
      const reply = await call("load", provider);
      if (reply.state === "missing") return undefined;
      if (reply.state !== "found") throw new KeyringOperationError("invalid", "load");
      return decodeKeyringSecret(reply.payload);
    },
    async delete(provider) {
      const reply = await call("delete", provider);
      if (reply.state === "missing") return false;
      if (reply.state !== "deleted") throw new KeyringOperationError("invalid", "delete");
      return true;
    },
  };
}
