// oxlint-disable effecttsgo/node-builtin-import -- Key generation, file modes and Windows ACLs are Node boundaries.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";

export class RelayKeyFileError extends Schema.TaggedError<RelayKeyFileError>()(
  "RelayKeyFileError",
  {
    reason: Schema.Literals(["unreadable", "invalid", "not-private", "not-secured", "not-written"]),
    path: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    const why = {
      unreadable: "could not be read",
      invalid: "does not hold the relay keys",
      "not-private": "can be read by other accounts; restrict it to its owner",
      "not-secured": "could not be restricted to its owner",
      "not-written": "could not be written",
    }[this.reason];
    return `Relay key file '${this.path}' ${why}.`;
  }
}

const KeyFile = Schema.Struct({
  version: Schema.Literal(1),
  cloudMintPrivateKey: Schema.String,
  cloudMintPublicKey: Schema.String,
  apnsDeliveryJobSigningSecret: Schema.String,
});
const KeyFileJson = Schema.fromJsonString(KeyFile);
const decodeKeyFile = Schema.decodeUnknownSync(KeyFileJson);
const encodeKeyFile = Schema.encodeSync(KeyFileJson);

export interface RelayKeys {
  readonly cloudMintPrivateKey: Redacted.Redacted<string>;
  readonly cloudMintPublicKey: string;
  readonly apnsDeliveryJobSigningSecret: Redacted.Redacted<string>;
}

const currentWindowsAccount = () => {
  const { username } = NodeOS.userInfo();
  const domain = process.env.USERDOMAIN?.trim();
  return domain ? `${domain}\\${username}` : username;
};

// Windows ignores POSIX modes: drop inherited entries and leave one for the account that runs
// the relay. Applied on every start, so a key file copied back from a backup is tightened again.
const restrictToOwner = (path: string, platform: NodeJS.Platform) => {
  if (platform !== "win32") {
    NodeFS.chmodSync(path, 0o600);
    return;
  }
  NodeChildProcess.execFileSync(
    "icacls",
    [path, "/inheritance:r", "/grant:r", `${currentWindowsAccount()}:F`],
    { stdio: "ignore", windowsHide: true },
  );
};

const generate = () => {
  const pair = NodeCrypto.generateKeyPairSync("ed25519");
  return encodeKeyFile({
    version: 1 as const,
    cloudMintPrivateKey: pair.privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
    cloudMintPublicKey: pair.publicKey.export({ type: "spki", format: "pem" }).toString(),
    apnsDeliveryJobSigningSecret: NodeCrypto.randomBytes(32).toString("base64url"),
  });
};

/**
 * Loads the relay's own keys, creating them on first start. Every environment pins the cloud
 * mint public key when it links, so a relay that loses this file can no longer mint credentials
 * for any linked environment: each one has to be unlinked and linked again.
 */
export const loadOrCreate = Effect.fn("relay.node.keys.load_or_create")(function* (
  path: string,
): Effect.fn.Return<RelayKeys, RelayKeyFileError> {
  const platform = yield* HostProcess.Platform;
  const created = yield* Effect.try({
    try: () => {
      NodeFS.mkdirSync(NodePath.dirname(path), { recursive: true, mode: 0o700 });
      if (NodeFS.existsSync(path)) return false;
      // Exclusive create: a second relay started on the same folder cannot replace the keys.
      const file = NodeFS.openSync(path, "wx", 0o600);
      try {
        NodeFS.writeSync(file, `${generate()}\n`);
        NodeFS.fsyncSync(file);
      } finally {
        NodeFS.closeSync(file);
      }
      return true;
    },
    catch: (cause) => new RelayKeyFileError({ reason: "not-written", path, cause }),
  });
  yield* Effect.try({
    try: () => restrictToOwner(path, platform),
    catch: (cause) => new RelayKeyFileError({ reason: "not-secured", path, cause }),
  });
  if (platform !== "win32") {
    const mode = yield* Effect.try({
      try: () => NodeFS.statSync(path).mode,
      catch: (cause) => new RelayKeyFileError({ reason: "unreadable", path, cause }),
    });
    if ((mode & 0o077) !== 0) return yield* new RelayKeyFileError({ reason: "not-private", path });
  }
  const text = yield* Effect.try({
    try: () => NodeFS.readFileSync(path, "utf8"),
    catch: (cause) => new RelayKeyFileError({ reason: "unreadable", path, cause }),
  });
  const keys = yield* Effect.try({
    try: () => decodeKeyFile(text),
    // The decode error would quote the file, which holds the private key.
    catch: () => new RelayKeyFileError({ reason: "invalid", path }),
  });
  if (created) {
    yield* Effect.logWarning(
      "Created the relay key file. Back it up: without it every linked environment must be linked again.",
      { path },
    );
  }
  return {
    cloudMintPrivateKey: Redacted.make(keys.cloudMintPrivateKey),
    cloudMintPublicKey: keys.cloudMintPublicKey,
    apnsDeliveryJobSigningSecret: Redacted.make(keys.apnsDeliveryJobSigningSecret),
  };
});
