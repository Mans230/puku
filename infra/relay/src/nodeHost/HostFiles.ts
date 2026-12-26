// oxlint-disable effecttsgo/node-builtin-import -- The data folder's lock and request files are process-level.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeNet from "node:net";
import * as NodePath from "node:path";

import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

// Kept free of the relay's own modules, which take seconds to load: `stop` and `check` only need this.

export class RelayHostError extends Schema.TaggedError<RelayHostError>()("RelayHostError", {
  reason: Schema.Literals(["already-running", "not-running", "listen-failed", "backup-failed"]),
  detail: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {
  override get message(): string {
    return this.detail;
  }
}

const LOCK_PROBE_TIMEOUT = Duration.seconds(2);

export const dataPaths = (dataDir: string) => ({
  database: NodePath.join(dataDir, "db"),
  keys: NodePath.join(dataDir, "keys", "relay-keys.json"),
  hookInbox: NodePath.join(dataDir, "hook-inbox"),
  logs: NodePath.join(dataDir, "logs"),
  backups: NodePath.join(dataDir, "backups"),
  pid: NodePath.join(dataDir, "relay.pid"),
  lockSocket: NodePath.join(dataDir, "relay.lock.sock"),
  stopRequest: NodePath.join(dataDir, "relay.stop"),
  backupRequest: NodePath.join(dataDir, "relay.backup-request"),
});

// A named pipe (a socket file off Windows) is the lock: the system frees it when the process
// ends, however it ends. A PID file would outlive a power cut and then match an unrelated process.
const lockAddress = (dataDir: string, platform: NodeJS.Platform) => {
  if (platform !== "win32") return dataPaths(dataDir).lockSocket;
  const digest = NodeCrypto.createHash("sha256")
    .update(NodePath.resolve(dataDir).toLowerCase())
    .digest("hex");
  return `\\\\.\\pipe\\upcomputer-relay-${digest.slice(0, 32)}`;
};

const probeLock = (address: string) =>
  Effect.callback<boolean>((resume) => {
    const socket = NodeNet.connect(address);
    socket.once("connect", () => {
      socket.destroy();
      resume(Effect.succeed(true));
    });
    socket.once("error", () => resume(Effect.succeed(false)));
    return Effect.sync(() => socket.destroy());
  }).pipe(
    // A holder too busy to answer still holds the database.
    Effect.timeoutOrElse({ duration: LOCK_PROBE_TIMEOUT, orElse: () => Effect.succeed(true) }),
  );

/** Whether a relay process holds `dataDir` right now. */
export const isRunning = Effect.fn("relay.node.is_running")(function* (dataDir: string) {
  return yield* probeLock(lockAddress(dataDir, yield* HostProcess.Platform));
});

/** The PID the running relay wrote at start. Only meaningful while `isRunning` is true. */
export const recordedPid = (dataDir: string): number | null => {
  try {
    const pid = Number(NodeFS.readFileSync(dataPaths(dataDir).pid, "utf8").trim());
    return Number.isInteger(pid) && pid > 0 ? pid : null;
  } catch {
    return null;
  }
};

const listenOnLock = (address: string) =>
  Effect.callback<NodeNet.Server, NodeJS.ErrnoException>((resume) => {
    const server = NodeNet.createServer((socket) => socket.destroy());
    server.once("error", (cause: NodeJS.ErrnoException) => resume(Effect.fail(cause)));
    server.listen(address, () => resume(Effect.succeed(server)));
  });

/**
 * The embedded database allows one process per data folder, and a second one would corrupt it.
 * Every command that opens the database holds this lock for as long as it is open.
 */
export const acquireInstanceLock = (dataDir: string) =>
  Effect.acquireRelease(
    Effect.gen(function* () {
      const platform = yield* HostProcess.Platform;
      const address = lockAddress(dataDir, platform);
      NodeFS.mkdirSync(dataDir, { recursive: true });
      const alreadyRunning = new RelayHostError({
        reason: "already-running",
        detail: `Another relay process is using '${dataDir}'.`,
      });
      const server = yield* listenOnLock(address).pipe(
        Effect.catch((cause) =>
          Effect.gen(function* () {
            if (cause.code !== "EADDRINUSE" || platform === "win32") return yield* alreadyRunning;
            // Off Windows a socket file survives its process: take it over when nobody answers.
            if (yield* probeLock(address)) return yield* alreadyRunning;
            NodeFS.rmSync(address, { force: true });
            return yield* listenOnLock(address).pipe(Effect.mapError(() => alreadyRunning));
          }),
        ),
      );
      NodeFS.writeFileSync(dataPaths(dataDir).pid, `${process.pid}\n`);
      return server;
    }),
    (server) =>
      Effect.callback<void>((resume) => {
        NodeFS.rmSync(dataPaths(dataDir).pid, { force: true });
        server.close(() => resume(Effect.void));
      }),
  );
