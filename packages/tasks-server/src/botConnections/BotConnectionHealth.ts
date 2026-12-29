import {
  BotConnectionOperationSchema,
  type BotConnectionId,
  type BotConnectionSummary,
  type BotConnectionTestResult,
  TaskError,
} from "@t3tools/tasks-contracts/v1";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import { BotSafeHttpClient } from "./BotConnectionNetwork.ts";
import {
  BotConnectionConflictError,
  BotConnectionNotFoundError,
  type BotConnectionRecord,
  BotConnectionRepository,
} from "./BotConnectionRepository.ts";
import { BotConnectionSecrets, summarizeCredentialSlots } from "./BotConnectionSecrets.ts";
import { getConnectorCatalogEntry } from "./drivers/catalog.ts";
import { BotDriverRegistry } from "./drivers/registry.ts";
import {
  BotDriverError,
  type DriverCredentialHandle,
  type DriverHttpClient,
} from "./drivers/types.ts";

export function summarizeConnection({
  secrets,
  ...connection
}: BotConnectionRecord): BotConnectionSummary {
  const slots = getConnectorCatalogEntry(connection.driver)?.credentialSlots ?? [];
  return {
    ...connection,
    credentials: summarizeCredentialSlots([...slots, ...secrets], secrets),
  };
}

function credentialHandle(values: Readonly<Record<string, string>>): DriverCredentialHandle {
  const get = (slot: string) => (Object.hasOwn(values, slot) ? (values[slot] ?? null) : null);
  return {
    get: (slot) => Effect.succeed(get(slot)),
    require: (slot) => {
      const value = get(slot);
      return value === null
        ? Effect.fail(
            new BotDriverError({
              code: "CREDENTIAL_MISSING",
              message: "A required credential is missing.",
              retryable: false,
            }),
          )
        : Effect.succeed(value);
    },
    secretValues: () => Effect.succeed(Object.values(values)),
    listConfiguredSlots: () => Object.keys(values),
  };
}

// A provider can put arbitrary text in its error code as well as in its message.
const authCodes = new Set([
  "SLK_AUTH_MISSING",
  "SLK_AUTH_FAILED",
  "HTTP_AUTH_MISSING",
  "HTTP_AUTH_FAILED",
  "MCP_CREDENTIAL_MISSING",
  "MCP_UNAUTHORIZED",
  "CREDENTIAL_MISSING",
  "CREDENTIAL_ERROR",
  "unauthorized",
]);
const knownCodes = new Set([
  ...authCodes,
  "DRIVER_NOT_FOUND",
  "CONNECTION_DISABLED",
  "INVALID_CONFIG",
  "HTTP_INVALID_CONFIG",
  "MCP_INVALID_CONFIG",
  "STDIO_COMMAND_NOT_APPROVED",
  "HTTP_PROBE_FAILED",
  "SLK_API_ERROR",
  "SLK_RATELIMITED",
  "NETWORK_ERROR",
  "DESTINATION_DENIED",
  "invalid_config",
  "invalid_response",
  "rate_limited",
  "http_error",
]);
const safeCode = (code?: string) => (code && knownCodes.has(code) ? code : "DRIVER_ERROR");
const isOperation = Schema.is(BotConnectionOperationSchema);

type Check = {
  readonly errorCode: string | null;
  readonly operations: ReadonlyArray<BotConnectionOperationSchema>;
};

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const repository = yield* BotConnectionRepository;
  const registry = yield* BotDriverRegistry;
  const secrets = yield* BotConnectionSecrets;
  const network = yield* BotSafeHttpClient;

  const probe = Effect.fn("BotConnectionHealth.probe")(function* (
    connection: BotConnectionRecord,
    discover: boolean,
  ): Effect.fn.Return<Check, BotDriverError> {
    const driver = yield* registry.require(connection.driver);
    if (driver.kind !== connection.kind) return { errorCode: "INVALID_CONFIG", operations: [] };
    const values = yield* secrets.resolveAll(connection.secrets).pipe(
      Effect.mapError(
        (cause) =>
          new BotDriverError({
            cause,
            code: "CREDENTIAL_ERROR",
            message: "Couldn't read the connection credentials.",
            retryable: false,
          }),
      ),
    );
    const http: DriverHttpClient = {
      request: (request) => {
        const allowPrivateNetwork =
          connection.config.allowPrivateNetwork === true && request.allowPrivateNetwork === true;
        return network
          .request({
            ...request,
            allowAuthorization: true,
            allowPrivateNetwork,
            allowHttpOnPrivate: allowPrivateNetwork && request.allowHttpOnPrivate === true,
          })
          .pipe(
            Effect.mapError(
              (cause) =>
                new BotDriverError({
                  cause,
                  code: "NETWORK_ERROR",
                  message: "Couldn't reach the connection.",
                  retryable: false,
                }),
            ),
          );
      },
    };
    // These are also the broker's pool keys. A health check and the next invocation
    // must share the same MCP session, including after a credential change.
    const context = {
      agentId: connection.agentId,
      connectionId: connection.id,
      revision: connection.revision,
      secretRevision: connection.secretRevision,
      allowedDestinations: connection.permissions.allowedDestinations,
      config: connection.config,
      credentials: credentialHandle(values),
      http,
    };
    if (discover) {
      const operations = yield* driver.listOperations({ ...context, forceRefresh: true });
      if (!operations.every(isOperation)) return { errorCode: "DRIVER_ERROR", operations: [] };
      return { errorCode: null, operations };
    }
    const result = yield* driver.test(context);
    return { errorCode: result.ok ? null : safeCode(result.errorCode), operations: [] };
  });

  const persist = Effect.fn("BotConnectionHealth.persist")(function* (
    connection: BotConnectionRecord,
    errorCode: string | null,
  ) {
    const current = yield* repository.getConnectionForAgent(connection.agentId, connection.id);
    // Never let a slow check restore "connected" after a disable or rotation.
    if (
      !current ||
      current.revision !== connection.revision ||
      current.secretRevision !== connection.secretRevision
    ) {
      return yield* new BotConnectionConflictError({ reason: "revision" });
    }
    return yield* repository.updateConnectionStatus(connection.id, {
      status: errorCode === null ? "connected" : authCodes.has(errorCode) ? "needs-auth" : "error",
      lastCheckedAt: DateTime.formatIso(yield* DateTime.now),
      lastErrorCode: errorCode,
    });
  }, sql.withTransaction);

  const check = Effect.fn("BotConnectionHealth.check")(function* (
    id: BotConnectionId,
    discover: boolean,
  ) {
    const connection = yield* repository.getConnection(id);
    if (!connection) return yield* new BotConnectionNotFoundError({ entity: "connection" });
    if (!connection.enabled) {
      return {
        connection: summarizeConnection(connection),
        ok: false,
        errorCode: "CONNECTION_DISABLED",
        operations: [],
      };
    }
    const result = yield* probe(connection, discover).pipe(
      Effect.catch((error) => Effect.succeed({ errorCode: safeCode(error.code), operations: [] })),
      Effect.catchDefect(() => Effect.succeed({ errorCode: "DRIVER_ERROR", operations: [] })),
    );
    // Static descriptors are local metadata and do not prove an account is connected.
    const updated =
      discover && connection.kind !== "mcp" && result.errorCode === null
        ? connection
        : yield* persist(connection, result.errorCode);
    return { ...result, connection: summarizeConnection(updated), ok: result.errorCode === null };
  });

  return {
    testConnection: Effect.fn("BotConnectionHealth.testConnection")(function* (
      id: BotConnectionId,
    ) {
      const { connection, ok, errorCode } = yield* check(id, false);
      return { connection, ok, errorCode } satisfies BotConnectionTestResult;
    }),
    discoverTools: Effect.fn("BotConnectionHealth.discoverTools")(function* (id: BotConnectionId) {
      const result = yield* check(id, true);
      if (result.errorCode) {
        return yield* new TaskError({
          code: result.errorCode,
          message: "Couldn't discover this connection's operations.",
        });
      }
      return result.operations;
    }),
  };
});

export class BotConnectionHealth extends Context.Service<
  BotConnectionHealth,
  Effect.Success<typeof make>
>()("@t3tools/tasks-server/botConnections/BotConnectionHealth") {}

export const layer = Layer.effect(BotConnectionHealth, make);
