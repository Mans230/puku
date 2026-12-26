// oxlint-disable effecttsgo/node-builtin-import -- File modes and Windows access lists are Node boundaries.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { dataPaths } from "./HostFiles.ts";

export class DataAccessError extends Schema.TaggedError<DataAccessError>()("DataAccessError", {
  path: Schema.String,
  detail: Schema.String,
}) {
  override get message(): string {
    return `Could not restrict '${this.path}' to the relay's account: ${this.detail}`;
  }
}

export interface DataAccessSettings {
  /** The Windows account the relay runs as, by name or SID. Null: the account running this command. */
  readonly windowsAccount: string | null;
}

interface AccessTarget {
  readonly path: string;
  readonly kind: "folder" | "file";
}

// One call replaces the whole access list, so there is no moment with a wider one. A folder's
// entries are inherited by everything created in it later, whoever creates it.
const WINDOWS_SCRIPT = `
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
try {
  $current = [System.Security.Principal.WindowsIdentity]::GetCurrent().User
  $account = $env:RELAY_ACCESS_ACCOUNT
  if ($account -match '^S-1-') {
    $sid = New-Object System.Security.Principal.SecurityIdentifier($account)
  } elseif ($account) {
    $sid = (New-Object System.Security.Principal.NTAccount($account)).Translate([System.Security.Principal.SecurityIdentifier])
  } else {
    $sid = $current
  }
  foreach ($line in ($env:RELAY_ACCESS_TARGETS -split [char]10)) {
    if ($line.Length -lt 3) { continue }
    $path = $line.Substring(2)
    if ($line.StartsWith('D')) {
      $acl = New-Object System.Security.AccessControl.DirectorySecurity
      $acl.SetSecurityDescriptorSddlForm("D:PAI(A;OICI;FA;;;$($sid.Value))(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)", 'Access')
      [System.IO.Directory]::SetAccessControl($path, $acl)
    } else {
      $acl = New-Object System.Security.AccessControl.FileSecurity
      $acl.SetSecurityDescriptorSddlForm("D:PAI(A;;FA;;;$($sid.Value))(A;;FA;;;SY)(A;;FA;;;BA)", 'Access')
      [System.IO.File]::SetAccessControl($path, $acl)
    }
  }
  [Console]::Out.WriteLine("granted=$($sid.Value) current=$($current.Value)")
} catch {
  [Console]::Error.WriteLine($_.Exception.Message)
  exit 1
}
`;

const WINDOWS_HINT =
  "Set RELAY_WINDOWS_ACCOUNT to the account the relay runs as, then run the 'secure' command from an elevated terminal.";

const restrictOnWindows = (targets: ReadonlyArray<AccessTarget>, settings: DataAccessSettings) => {
  // The full path, so a `powershell` planted earlier on PATH is never the one that runs.
  const powershell = NodePath.join(
    process.env.SystemRoot ?? "C:\\Windows",
    "System32",
    "WindowsPowerShell",
    "v1.0",
    "powershell.exe",
  );
  const output = NodeChildProcess.execFileSync(
    powershell,
    [
      "-NoProfile",
      "-NonInteractive",
      "-EncodedCommand",
      Buffer.from(WINDOWS_SCRIPT, "utf16le").toString("base64"),
    ],
    {
      env: {
        ...process.env,
        RELAY_ACCESS_ACCOUNT: settings.windowsAccount ?? "",
        RELAY_ACCESS_TARGETS: targets
          .map((target) => `${target.kind === "folder" ? "D" : "F"} ${target.path}`)
          .join("\n"),
      },
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    },
  );
  const [, granted, current] = /granted=(\S+) current=(\S+)/u.exec(output) ?? [];
  return { runsAsGrantedAccount: granted !== undefined && granted === current };
};

/**
 * Leaves each target open to the relay's account, SYSTEM and Administrators only. Off Windows
 * that is the owner alone. Safe to repeat: a file copied back from a backup is tightened again.
 */
export const restrict = Effect.fn("relay.node.data_access.restrict")(function* (
  targets: ReadonlyArray<AccessTarget>,
  settings: DataAccessSettings,
) {
  const platform = yield* HostProcess.Platform;
  return yield* Effect.try({
    try: () => {
      if (platform === "win32") return restrictOnWindows(targets, settings);
      for (const target of targets) {
        NodeFS.chmodSync(target.path, target.kind === "folder" ? 0o700 : 0o600);
      }
      return { runsAsGrantedAccount: true };
    },
    catch: (cause) => {
      const stderr = (cause as { readonly stderr?: unknown }).stderr;
      const reason =
        typeof stderr === "string" && stderr.trim().length > 0
          ? stderr.trim()
          : cause instanceof Error
            ? cause.message
            : "the access could not be changed.";
      return new DataAccessError({
        path: targets.map((target) => target.path).join("', '"),
        detail: platform === "win32" ? `${reason} ${WINDOWS_HINT}` : reason,
      });
    },
  });
});

/** Every folder that holds secrets or personal data: keys, database, backups, held webhooks, logs. */
export const privateFolders = (dataDir: string): ReadonlyArray<string> => {
  const paths = dataPaths(dataDir);
  return [NodePath.dirname(paths.keys), paths.database, paths.backups, paths.hookInbox, paths.logs];
};

/**
 * Creates the private folders and restricts them before anything is written into them. Every
 * command that writes relay data calls this first, so a database restored by an administrator
 * is still usable by the relay's account.
 */
export const secureDataFolders = Effect.fn("relay.node.data_access.secure")(function* (
  dataDir: string,
  settings: DataAccessSettings,
) {
  const folders = privateFolders(dataDir);
  yield* Effect.try({
    try: () => {
      for (const folder of folders) NodeFS.mkdirSync(folder, { recursive: true, mode: 0o700 });
    },
    catch: (cause) =>
      new DataAccessError({
        path: dataDir,
        detail: cause instanceof Error ? cause.message : "a folder could not be created.",
      }),
  });
  const keyFile = dataPaths(dataDir).keys;
  return yield* restrict(
    [
      ...folders.map((path) => ({ path, kind: "folder" as const })),
      ...(NodeFS.existsSync(keyFile) ? [{ path: keyFile, kind: "file" as const }] : []),
    ],
    settings,
  ).pipe(Effect.mapError((error) => new DataAccessError({ path: dataDir, detail: error.detail })));
});
