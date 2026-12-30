import {
  BotConnectionBinding,
  BotConnectionBindingId,
  BotConnectionCredentialSource,
  BotConnectionDeliverySummary,
  BotConnectionId,
  BotConnectionOutboxSummary,
  BotConnectionPermissions,
  BotConnectionSummary,
  BotMcpLink,
  BotMcpLinkId,
  type BotConnectionAuditEntry,
  type BotConnectionBindingWriteInput,
  type BotConnectionDeliveryId,
  type BotConnectionOutboxId,
  type BotConnectionPolicy,
  type BotConnectionWriteInput,
  type BotMcpLinkWriteInput,
  type TaskAgentId,
} from "@t3tools/tasks-contracts/v1";
import * as Arr from "effect/Array";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import type * as SqlError from "effect/sql/SqlError";
import * as Struct from "effect/Struct";

import { TaskPersistenceDecodeError } from "../persistence/Errors.ts";

export class BotConnectionConflictError extends Schema.TaggedError<BotConnectionConflictError>()(
  "BotConnectionConflictError",
  { reason: Schema.Literals(["revision", "duplicate", "lease", "status"]) },
) {
  override get message() {
    return this.reason === "duplicate"
      ? "This bot connection record already exists."
      : "This bot connection record has changed.";
  }
}

export class BotConnectionNotFoundError extends Schema.TaggedError<BotConnectionNotFoundError>()(
  "BotConnectionNotFoundError",
  { entity: Schema.Literals(["connection", "link", "binding", "delivery", "outbox"]) },
) {
  override get message() {
    return `The requested ${this.entity} record was not found.`;
  }
}

const JsonObject = Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown));
const Permissions = Schema.fromJsonString(BotConnectionPermissions);

const SecretRow = Schema.Struct({
  slot: Schema.String,
  storeKey: Schema.String,
  sourceKind: BotConnectionCredentialSource,
  revision: Schema.Int,
  updatedAt: Schema.String,
});
export type BotConnectionSecretRow = typeof SecretRow.Type;

// Store keys are server-only. The service builds credential summaries for the wire.
const ConnectionRow = Schema.Struct({
  ...Struct.omit(BotConnectionSummary.fields, ["credentials"]),
  enabled: Schema.BooleanFromBit,
  config: JsonObject,
  permissions: Permissions,
  secrets: Schema.fromJsonString(Schema.Array(SecretRow)),
});
export type BotConnectionRecord = typeof ConnectionRow.Type;

const McpLinkRow = Schema.Struct({
  ...BotMcpLink.fields,
  enabled: Schema.BooleanFromBit,
  permissions: Permissions,
});

const BindingRow = Schema.Struct({
  ...BotConnectionBinding.fields,
  enabled: Schema.BooleanFromBit,
  eventFilter: JsonObject,
});

const DeliveryRow = Schema.Struct({
  ...BotConnectionDeliverySummary.fields,
  payload: Schema.fromJsonString(Schema.Unknown),
  leaseUntil: Schema.NullOr(Schema.String),
});
export type BotConnectionDeliveryRecord = typeof DeliveryRow.Type;

const OutboxRow = Schema.Struct({
  ...BotConnectionOutboxSummary.fields,
  requestArgs: JsonObject,
  createdAt: Schema.String,
  updatedAt: Schema.String,
});
export type BotConnectionOutboxRecord = typeof OutboxRow.Type;

const ClaimedOutboxRow = Schema.Struct({
  ...OutboxRow.fields,
  claimedFrom: Schema.Literals(["pending", "approved"]),
});

export interface BotConnectionSecretGcRow {
  readonly storeKey: string;
  readonly createdAt: string;
  readonly attempts: number;
}

export interface CommitSecretRevisionInput {
  readonly connectionId: BotConnectionId;
  readonly expectedSecretRevision: number;
  readonly nextSecretRevision: number;
  readonly slots: ReadonlyArray<
    Pick<BotConnectionSecretRow, "slot" | "storeKey" | "sourceKind"> & {
      readonly updatedAt: string | null;
    }
  >;
  readonly obsoleteStoreKeys: ReadonlyArray<string>;
  readonly now: string;
}

type ConnectionInput = Omit<BotConnectionWriteInput, "credentials"> & { readonly now: string };
type LinkInput = BotMcpLinkWriteInput & { readonly id?: BotMcpLinkId; readonly now: string };
type BindingInput = BotConnectionBindingWriteInput & { readonly now: string };

type DeliveryInput = Pick<
  BotConnectionDeliveryRecord,
  "id" | "bindingId" | "connectionId" | "externalEventId" | "receivedAt" | "payload"
> &
  Partial<Pick<BotConnectionDeliveryRecord, "state" | "nextAttemptAt">>;

type DeliveryPatch = Pick<BotConnectionDeliveryRecord, "state"> &
  Partial<
    Pick<
      BotConnectionDeliveryRecord,
      "messageId" | "runId" | "attempts" | "leaseUntil" | "nextAttemptAt" | "errorCode"
    >
  > & {
    readonly expectedLeaseUntil?: string | null;
  };

type OutboxInput = Pick<
  BotConnectionOutboxRecord,
  "id" | "connectionId" | "operation" | "idempotencyKey" | "requestArgs"
> &
  Partial<
    Pick<BotConnectionOutboxRecord, "deliveryId" | "originRunId" | "status" | "nextAttemptAt">
  > & {
    readonly now: string;
  };

type OutboxPatch = Pick<BotConnectionOutboxRecord, "status"> &
  Partial<Pick<BotConnectionOutboxRecord, "attempts" | "nextAttemptAt" | "externalResultId">> & {
    readonly expectedStatus?: BotConnectionOutboxRecord["status"];
    readonly now: string;
  };

const invalidData = (cause: Schema.SchemaError) =>
  new TaskPersistenceDecodeError({
    operation: "BotConnectionRepository",
    issue: "Invalid stored bot connection data.",
    cause,
  });

const decodeRows = <S extends Schema.ConstraintDecoder<unknown>>(schema: S) => {
  const decode = Schema.decodeUnknownEffect(Schema.Array(schema));
  return Effect.flatMap((rows: unknown) => decode(rows).pipe(Effect.mapError(invalidData)));
};

const connections = decodeRows(ConnectionRow);
const links = decodeRows(McpLinkRow);
const bindings = decodeRows(BindingRow);
const deliveries = decodeRows(DeliveryRow);
const outbox = decodeRows(OutboxRow);
const claimedOutbox = decodeRows(ClaimedOutboxRow);
const encodeObject = Schema.encodeEffect(JsonObject);
const encodePermissions = Schema.encodeEffect(Permissions);
const encodePayload = Schema.encodeEffect(DeliveryRow.fields.payload);

const uniqueConflict = (error: SqlError.SqlError) =>
  error.reason._tag === "UniqueViolation"
    ? new BotConnectionConflictError({ reason: "duplicate" })
    : error;

const checkRevision = (actual: number | undefined, expected: number | undefined) =>
  expected === undefined || (actual ?? 0) === expected
    ? Effect.void
    : Effect.fail(new BotConnectionConflictError({ reason: "revision" }));

export const makeBotConnectionRepository = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  const policyColumns = sql`agent_id AS "agentId", mode, revision, updated_at AS "updatedAt"`;
  const getPolicy = Effect.fn("BotConnectionRepository.getPolicy")(function* (
    agentId: TaskAgentId,
  ) {
    const [policy] = yield* sql<BotConnectionPolicy>`SELECT ${policyColumns}
      FROM bot_connection_policies WHERE agent_id = ${agentId}`;
    return policy ?? null;
  });

  const setPolicy = Effect.fn("BotConnectionRepository.setPolicy")(function* (
    input: Pick<BotConnectionPolicy, "agentId" | "mode"> & {
      readonly expectedRevision?: number;
      readonly now: string;
    },
  ) {
    if (input.expectedRevision !== undefined) {
      const current = yield* getPolicy(input.agentId);
      yield* checkRevision(current?.revision, input.expectedRevision);
    }
    const [policy] = yield* sql<BotConnectionPolicy>`INSERT INTO bot_connection_policies
        (agent_id, mode, updated_at) VALUES (${input.agentId}, ${input.mode}, ${input.now})
        ON CONFLICT(agent_id) DO UPDATE SET mode = excluded.mode,
          revision = revision + 1, updated_at = excluded.updated_at
        RETURNING ${policyColumns}`;
    return policy!;
  }, sql.withTransaction);

  const connectionColumns = sql`
    c.id, c.agent_id AS "agentId", c.project_id AS "projectId", c.kind, c.driver, c.name,
    c.enabled, c.config_json AS config, c.permissions_json AS permissions,
    c.secret_revision AS "secretRevision", c.revision, c.status,
    c.last_checked_at AS "lastCheckedAt", c.last_error_code AS "lastErrorCode",
    c.created_at AS "createdAt", c.updated_at AS "updatedAt",
    (SELECT json_group_array(json_object(
      'slot', s.slot, 'sourceKind', s.source_kind, 'updatedAt', s.updated_at,
      'storeKey', s.store_key, 'revision', s.revision
    ) ORDER BY s.slot) FROM bot_connection_secrets s
      WHERE s.connection_id = c.id AND s.revision = c.secret_revision) AS secrets`;

  const listConnections = Effect.fn("BotConnectionRepository.listConnections")(function* (
    agentId: TaskAgentId,
  ) {
    return yield* sql`SELECT ${connectionColumns} FROM bot_connections c
      WHERE c.agent_id = ${agentId} ORDER BY c.name COLLATE NOCASE, c.id`.pipe(connections);
  });

  const getConnection = Effect.fn("BotConnectionRepository.getConnection")(function* (
    id: BotConnectionId,
  ) {
    const [row] =
      yield* sql`SELECT ${connectionColumns} FROM bot_connections c WHERE c.id = ${id}`.pipe(
        connections,
      );
    return row ?? null;
  });

  const getConnectionForAgent = Effect.fn("BotConnectionRepository.getConnectionForAgent")(
    function* (agentId: TaskAgentId, id: BotConnectionId) {
      const [row] = yield* sql`SELECT ${connectionColumns} FROM bot_connections c
        WHERE c.id = ${id} AND c.agent_id = ${agentId}`.pipe(connections);
      return row ?? null;
    },
  );

  // Read back mutations in the same transaction, including their active slots.
  const requireConnection = Effect.fnUntraced(function* (id: BotConnectionId) {
    const row = yield* getConnection(id);
    if (!row) return yield* new BotConnectionNotFoundError({ entity: "connection" });
    return row;
  });

  const upsertConnection = Effect.fn("BotConnectionRepository.upsertConnection")(function* (
    input: ConnectionInput,
  ) {
    const id = input.id ?? BotConnectionId.make(SecureRandom.uuidV4Unsafe());
    const [current] = yield* sql<
      Pick<BotConnectionRecord, "agentId" | "projectId" | "revision"> & { enabled: number }
    >`
      SELECT agent_id AS "agentId", project_id AS "projectId", revision, enabled
      FROM bot_connections WHERE id = ${id}`;
    if (current && current.agentId !== input.agentId) {
      return yield* new BotConnectionNotFoundError({ entity: "connection" });
    }
    yield* checkRevision(current?.revision, input.expectedRevision);
    const enabled = input.enabled ?? (current ? current.enabled === 1 : true);
    const fields = {
      project_id: input.projectId === undefined ? (current?.projectId ?? null) : input.projectId,
      name: input.name,
      kind: input.kind,
      driver: input.driver,
      config_json: yield* encodeObject(input.config).pipe(Effect.mapError(invalidData)),
      permissions_json: yield* encodePermissions(input.permissions).pipe(
        Effect.mapError(invalidData),
      ),
      enabled: Number(enabled),
      status: enabled ? "unchecked" : "disabled",
      updated_at: input.now,
    };
    if (current) {
      yield* sql`UPDATE bot_connections SET ${sql.update(fields)}, revision = revision + 1,
          last_checked_at = NULL, last_error_code = NULL
          WHERE id = ${id} AND agent_id = ${input.agentId}`.pipe(Effect.mapError(uniqueConflict));
    } else {
      yield* sql`INSERT INTO bot_connections ${sql.insert({
        id,
        agent_id: input.agentId,
        created_at: input.now,
        ...fields,
      })}`.pipe(Effect.mapError(uniqueConflict));
    }
    return yield* requireConnection(id);
  }, sql.withTransaction);

  const setConnectionEnabled = Effect.fn("BotConnectionRepository.setConnectionEnabled")(function* (
    id: BotConnectionId,
    enabled: boolean,
    ...args: [now: string] | [expectedRevision: number | undefined, now: string]
  ) {
    const [expectedRevision, now] = args.length === 2 ? args : [undefined, args[0]];
    return yield* sql.withTransaction(
      Effect.gen(function* () {
        const guard =
          expectedRevision === undefined ? sql`` : sql`AND revision = ${expectedRevision}`;
        const [updated] = yield* sql`UPDATE bot_connections SET enabled = ${Number(enabled)},
          status = ${enabled ? "unchecked" : "disabled"}, revision = revision + 1,
          updated_at = ${now}, last_checked_at = NULL, last_error_code = NULL
          WHERE id = ${id} ${guard} RETURNING id`;
        const row = yield* requireConnection(id);
        if (!updated) return yield* new BotConnectionConflictError({ reason: "revision" });
        return row;
      }),
    );
  });

  const updateConnectionStatus = Effect.fn("BotConnectionRepository.updateConnectionStatus")(
    function* (
      id: BotConnectionId,
      patch: Pick<BotConnectionRecord, "status" | "lastCheckedAt" | "lastErrorCode">,
    ) {
      yield* sql`UPDATE bot_connections SET status = ${patch.status},
        last_checked_at = ${patch.lastCheckedAt}, last_error_code = ${patch.lastErrorCode}
        WHERE id = ${id}`;
      return yield* requireConnection(id);
    },
    sql.withTransaction,
  );

  const removeConnection = Effect.fn("BotConnectionRepository.removeConnection")(function* (
    id: BotConnectionId,
  ) {
    const [deleted] = yield* sql`DELETE FROM bot_connections WHERE id = ${id} RETURNING id`;
    if (!deleted) return yield* new BotConnectionNotFoundError({ entity: "connection" });
  });

  const enqueueSecretGc = Effect.fn("BotConnectionRepository.enqueueSecretGc")(function* (
    storeKeys: ReadonlyArray<string>,
    now: string,
  ) {
    const rows = storeKeys.map((store_key) => ({ store_key, created_at: now }));
    if (Arr.isArrayNonEmpty(rows)) {
      yield* sql`INSERT OR IGNORE INTO bot_connection_secret_gc ${sql.insert(rows)}`;
    }
  });

  const commitSecretRevision = Effect.fn("BotConnectionRepository.commitSecretRevision")(function* (
    input: CommitSecretRevisionInput,
  ) {
    const { connectionId, expectedSecretRevision, nextSecretRevision, now } = input;
    if (!Number.isSafeInteger(nextSecretRevision) || nextSecretRevision <= expectedSecretRevision) {
      return yield* new BotConnectionConflictError({ reason: "revision" });
    }
    const [updated] = yield* sql`UPDATE bot_connections SET secret_revision = ${nextSecretRevision},
        revision = revision + 1, updated_at = ${now}
        WHERE id = ${connectionId} AND secret_revision = ${expectedSecretRevision} RETURNING id`;
    if (!updated) {
      yield* requireConnection(connectionId);
      return yield* new BotConnectionConflictError({ reason: "revision" });
    }

    yield* enqueueSecretGc(input.obsoleteStoreKeys, now);
    yield* sql`DELETE FROM bot_connection_secrets WHERE connection_id = ${connectionId}`;
    const rows = input.slots.map((slot) => ({
      connection_id: connectionId,
      slot: slot.slot,
      revision: nextSecretRevision,
      store_key: slot.storeKey,
      source_kind: slot.sourceKind,
      updated_at: slot.updatedAt ?? now,
    }));
    if (Arr.isArrayNonEmpty(rows)) {
      yield* sql`INSERT INTO bot_connection_secrets ${sql.insert(rows)}`;
      // The delete trigger also queued unchanged keys carried into the new revision.
      yield* sql`DELETE FROM bot_connection_secret_gc WHERE store_key IN (
          SELECT store_key FROM bot_connection_secrets WHERE connection_id = ${connectionId}
        )`;
    }
    return yield* requireConnection(connectionId);
  }, sql.withTransaction);

  const listPendingSecretGc = Effect.fn("BotConnectionRepository.listPendingSecretGc")(function* (
    limit: number,
  ) {
    return yield* sql<BotConnectionSecretGcRow>`SELECT store_key AS "storeKey", created_at AS "createdAt", attempts
      FROM bot_connection_secret_gc
      WHERE store_key NOT IN (SELECT store_key FROM bot_connection_secrets)
      ORDER BY attempts, created_at, store_key LIMIT ${Math.max(0, limit)}`;
  });

  const markSecretGcAttempt = Effect.fn("BotConnectionRepository.markSecretGcAttempt")(function* (
    storeKey: string,
  ) {
    yield* sql`UPDATE bot_connection_secret_gc SET attempts = attempts + 1 WHERE store_key = ${storeKey}`;
  });

  const completeSecretGc = Effect.fn("BotConnectionRepository.completeSecretGc")(function* (
    storeKey: string,
  ) {
    yield* sql`DELETE FROM bot_connection_secret_gc WHERE store_key = ${storeKey}`;
  });

  const linkColumns = sql`id, agent_id AS "agentId", source_scope AS "sourceScope",
    source_project_id AS "sourceProjectId", server_name AS "serverName",
    approved_config_digest AS "approvedConfigDigest", permissions_json AS permissions,
    enabled, revision`;

  const listMcpLinks = Effect.fn("BotConnectionRepository.listMcpLinks")(function* (
    agentId: TaskAgentId,
  ) {
    return yield* sql`SELECT ${linkColumns} FROM bot_mcp_links
      WHERE agent_id = ${agentId} ORDER BY server_name COLLATE NOCASE, id`.pipe(links);
  });

  const upsertMcpLink = Effect.fn("BotConnectionRepository.upsertMcpLink")(function* (
    input: LinkInput,
  ) {
    // The public link request identifies a server by scope, project and name.
    const [current] = yield* sql`SELECT ${linkColumns} FROM bot_mcp_links
        WHERE id = ${input.id ?? null} OR (
          agent_id = ${input.agentId} AND source_scope = ${input.sourceScope}
          AND COALESCE(source_project_id, '') = ${input.sourceProjectId ?? ""}
          AND server_name = ${input.serverName} COLLATE NOCASE
        ) ORDER BY (id = ${input.id ?? null}) DESC LIMIT 1`.pipe(links);
    if (current && current.agentId !== input.agentId) {
      return yield* new BotConnectionNotFoundError({ entity: "link" });
    }
    yield* checkRevision(current?.revision, input.expectedRevision);
    const fields = {
      source_scope: input.sourceScope,
      source_project_id: input.sourceProjectId ?? null,
      server_name: input.serverName,
      approved_config_digest: input.approvedConfigDigest,
      permissions_json: yield* encodePermissions(input.permissions).pipe(
        Effect.mapError(invalidData),
      ),
      enabled: Number(input.enabled ?? current?.enabled ?? true),
      updated_at: input.now,
    };
    const statement = current
      ? sql`UPDATE bot_mcp_links SET ${sql.update(fields)}, revision = revision + 1
            WHERE agent_id = ${input.agentId} AND id = ${current.id} RETURNING ${linkColumns}`
      : sql`INSERT INTO bot_mcp_links ${sql.insert({
          id: input.id ?? BotMcpLinkId.make(SecureRandom.uuidV4Unsafe()),
          agent_id: input.agentId,
          created_at: input.now,
          ...fields,
        })} RETURNING ${linkColumns}`;
    const [link] = yield* statement.pipe(Effect.mapError(uniqueConflict), links);
    return link!;
  }, sql.withTransaction);

  const removeMcpLink = Effect.fn("BotConnectionRepository.removeMcpLink")(function* (
    agentId: TaskAgentId,
    id: BotMcpLinkId,
  ) {
    const [deleted] = yield* sql`DELETE FROM bot_mcp_links
      WHERE agent_id = ${agentId} AND id = ${id} RETURNING id`;
    if (!deleted) return yield* new BotConnectionNotFoundError({ entity: "link" });
  });

  const bindingColumns = sql`id, connection_id AS "connectionId", public_hook_id AS "publicHookId",
    external_account_id AS "externalAccountId", external_channel_id AS "externalChannelId",
    event_filter_json AS "eventFilter", reply_policy AS "replyPolicy", enabled, revision`;

  const listBindingsForConnection = Effect.fn("BotConnectionRepository.listBindingsForConnection")(
    function* (connectionId: BotConnectionId) {
      return yield* sql`SELECT ${bindingColumns} FROM bot_connection_bindings
        WHERE connection_id = ${connectionId} ORDER BY created_at, id`.pipe(bindings);
    },
  );

  const listBindingsForAgent = Effect.fn("BotConnectionRepository.listBindingsForAgent")(function* (
    agentId: TaskAgentId,
  ) {
    return yield* sql`SELECT ${bindingColumns} FROM bot_connection_bindings
        WHERE connection_id IN (SELECT id FROM bot_connections WHERE agent_id = ${agentId})
        ORDER BY created_at, id`.pipe(bindings);
  });

  const getBindingByHookId = Effect.fn("BotConnectionRepository.getBindingByHookId")(function* (
    publicHookId: string,
  ) {
    const [binding] = yield* sql`SELECT ${bindingColumns} FROM bot_connection_bindings
        WHERE public_hook_id = ${publicHookId}`.pipe(bindings);
    if (!binding) return null;
    const connection = yield* getConnection(binding.connectionId);
    return connection ? { binding, connection } : null;
  }, sql.withTransaction);

  const upsertBinding = Effect.fn("BotConnectionRepository.upsertBinding")(function* (
    input: BindingInput,
  ) {
    const id = input.id ?? BotConnectionBindingId.make(SecureRandom.uuidV4Unsafe());
    const [current] = yield* sql`SELECT ${bindingColumns} FROM bot_connection_bindings
        WHERE id = ${id}`.pipe(bindings);
    if (current && current.connectionId !== input.connectionId) {
      return yield* new BotConnectionNotFoundError({ entity: "binding" });
    }
    yield* checkRevision(current?.revision, input.expectedRevision);
    const fields = {
      public_hook_id: input.publicHookId ?? current?.publicHookId ?? SecureRandom.uuidV4Unsafe(),
      external_account_id:
        input.externalAccountId === undefined
          ? (current?.externalAccountId ?? null)
          : input.externalAccountId,
      external_channel_id:
        input.externalChannelId === undefined
          ? (current?.externalChannelId ?? null)
          : input.externalChannelId,
      event_filter_json: yield* encodeObject(input.eventFilter ?? current?.eventFilter ?? {}).pipe(
        Effect.mapError(invalidData),
      ),
      reply_policy: input.replyPolicy ?? current?.replyPolicy ?? "inbox",
      enabled: Number(input.enabled ?? current?.enabled ?? true),
      updated_at: input.now,
    };
    const statement = current
      ? sql`UPDATE bot_connection_bindings SET ${sql.update(fields)}, revision = revision + 1
            WHERE connection_id = ${input.connectionId} AND id = ${id} RETURNING ${bindingColumns}`
      : sql`INSERT INTO bot_connection_bindings ${sql.insert({
          id,
          connection_id: input.connectionId,
          created_at: input.now,
          ...fields,
        })} RETURNING ${bindingColumns}`;
    const [binding] = yield* statement.pipe(Effect.mapError(uniqueConflict), bindings);
    return binding!;
  }, sql.withTransaction);

  const removeBinding = Effect.fn("BotConnectionRepository.removeBinding")(function* (
    connectionId: BotConnectionId,
    bindingId: BotConnectionBindingId,
  ) {
    const [deleted] = yield* sql`DELETE FROM bot_connection_bindings
      WHERE connection_id = ${connectionId} AND id = ${bindingId} RETURNING id`;
    if (!deleted) return yield* new BotConnectionNotFoundError({ entity: "binding" });
  });

  const deliverySummary = sql`id, binding_id AS "bindingId", connection_id AS "connectionId",
    external_event_id AS "externalEventId", received_at AS "receivedAt", state,
    message_id AS "messageId", run_id AS "runId", attempts, next_attempt_at AS "nextAttemptAt",
    error_code AS "errorCode"`;
  const deliveryColumns = sql`${deliverySummary}, payload_json AS payload, lease_until AS "leaseUntil"`;

  const insertDeliveryIfNew = Effect.fn("BotConnectionRepository.insertDeliveryIfNew")(function* (
    input: DeliveryInput,
  ) {
    const payload = yield* encodePayload(input.payload).pipe(Effect.mapError(invalidData));
    const [inserted] = yield* sql`INSERT OR IGNORE INTO bot_connection_deliveries
        (id, binding_id, connection_id, external_event_id, received_at, state, payload_json, next_attempt_at)
        SELECT ${input.id}, id, connection_id, ${input.externalEventId}, ${input.receivedAt},
          ${input.state ?? "received"}, ${payload}, ${input.nextAttemptAt ?? null}
        FROM bot_connection_bindings WHERE id = ${input.bindingId} AND connection_id = ${input.connectionId}
        RETURNING ${deliveryColumns}`.pipe(deliveries);
    if (inserted) return { inserted: true, delivery: inserted };

    const [delivery] = yield* sql`SELECT ${deliveryColumns} FROM bot_connection_deliveries
        WHERE binding_id = ${input.bindingId} AND connection_id = ${input.connectionId}
          AND external_event_id = ${input.externalEventId}`.pipe(deliveries);
    if (!delivery) {
      const [binding] = yield* sql`SELECT id FROM bot_connection_bindings
          WHERE id = ${input.bindingId} AND connection_id = ${input.connectionId}`;
      if (!binding) return yield* new BotConnectionNotFoundError({ entity: "binding" });
      return yield* new BotConnectionConflictError({ reason: "duplicate" });
    }
    return { inserted: false, delivery };
  }, sql.withTransaction);

  const listDeliveriesForAgent = Effect.fn("BotConnectionRepository.listDeliveriesForAgent")(
    function* (agentId: TaskAgentId, limit: number) {
      return yield* sql<BotConnectionDeliverySummary>`SELECT ${deliverySummary} FROM bot_connection_deliveries
        WHERE connection_id IN (SELECT id FROM bot_connections WHERE agent_id = ${agentId})
        ORDER BY received_at DESC, id DESC LIMIT ${Math.max(0, limit)}`;
    },
  );

  const getDelivery = Effect.fn("BotConnectionRepository.getDelivery")(function* (
    id: BotConnectionDeliveryId,
  ) {
    const [row] =
      yield* sql`SELECT ${deliveryColumns} FROM bot_connection_deliveries WHERE id = ${id}`.pipe(
        deliveries,
      );
    return row ?? null;
  });

  const claimDueDeliveries = Effect.fn("BotConnectionRepository.claimDueDeliveries")(function* (
    now: string,
    leaseUntil: string,
    limit: number,
  ) {
    return yield* sql`UPDATE bot_connection_deliveries
        SET state = 'running', lease_until = ${leaseUntil}, attempts = attempts + 1, next_attempt_at = NULL
        WHERE id IN (
          SELECT id FROM bot_connection_deliveries
          WHERE state IN ('received', 'queued', 'failed')
            AND (next_attempt_at IS NULL OR next_attempt_at <= ${now})
            AND (lease_until IS NULL OR lease_until <= ${now})
          ORDER BY received_at, id LIMIT ${Math.max(0, limit)}
        ) RETURNING ${deliveryColumns}`.pipe(deliveries);
  }, sql.withTransaction);

  const updateDeliveryState = Effect.fn("BotConnectionRepository.updateDeliveryState")(function* (
    id: BotConnectionDeliveryId,
    patch: DeliveryPatch,
  ) {
    const fields = {
      state: patch.state,
      ...(patch.messageId !== undefined && { message_id: patch.messageId }),
      ...(patch.runId !== undefined && { run_id: patch.runId }),
      ...(patch.attempts !== undefined && { attempts: patch.attempts }),
      ...(patch.leaseUntil !== undefined && { lease_until: patch.leaseUntil }),
      ...(patch.nextAttemptAt !== undefined && { next_attempt_at: patch.nextAttemptAt }),
      ...(patch.errorCode !== undefined && { error_code: patch.errorCode }),
    };
    const lease =
      patch.expectedLeaseUntil === undefined
        ? sql``
        : sql`AND lease_until IS ${patch.expectedLeaseUntil}`;
    const [row] = yield* sql`UPDATE bot_connection_deliveries SET ${sql.update(fields)}
        WHERE id = ${id} ${lease} RETURNING ${deliveryColumns}`.pipe(deliveries);
    if (row) return row;
    if (patch.expectedLeaseUntil !== undefined)
      return yield* new BotConnectionConflictError({ reason: "lease" });
    return yield* new BotConnectionNotFoundError({ entity: "delivery" });
  }, sql.withTransaction);

  const outboxSummary = sql`id, connection_id AS "connectionId", delivery_id AS "deliveryId",
    origin_run_id AS "originRunId", operation, idempotency_key AS "idempotencyKey", status,
    attempts, next_attempt_at AS "nextAttemptAt", external_result_id AS "externalResultId"`;
  const outboxColumns = sql`${outboxSummary}, request_json AS "requestArgs",
    created_at AS "createdAt", updated_at AS "updatedAt"`;

  const insertOutboxIfNew = Effect.fn("BotConnectionRepository.insertOutboxIfNew")(function* (
    input: OutboxInput,
  ) {
    const request = yield* encodeObject(input.requestArgs).pipe(Effect.mapError(invalidData));
    const deliveryId = input.deliveryId ?? null;
    const [inserted] = yield* sql`INSERT INTO bot_connection_outbox
        (id, connection_id, delivery_id, origin_run_id, operation, idempotency_key, request_json,
          status, next_attempt_at, created_at, updated_at)
        SELECT ${input.id}, ${input.connectionId}, ${deliveryId}, ${input.originRunId ?? null},
          ${input.operation}, ${input.idempotencyKey}, ${request}, ${input.status ?? "pending"},
          ${input.nextAttemptAt ?? null}, ${input.now}, ${input.now}
        WHERE ${deliveryId} IS NULL OR EXISTS (SELECT 1 FROM bot_connection_deliveries
          WHERE id = ${deliveryId} AND connection_id = ${input.connectionId})
        ON CONFLICT(connection_id, idempotency_key) DO NOTHING RETURNING ${outboxColumns}`.pipe(
      outbox,
    );
    if (inserted) return { inserted: true, outbox: inserted };
    const [existing] = yield* sql`SELECT ${outboxColumns} FROM bot_connection_outbox
        WHERE connection_id = ${input.connectionId} AND idempotency_key = ${input.idempotencyKey}`.pipe(
      outbox,
    );
    if (!existing) return yield* new BotConnectionNotFoundError({ entity: "delivery" });
    return { inserted: false, outbox: existing };
  }, sql.withTransaction);

  const outboxScope = (
    agentId: TaskAgentId | undefined,
    connectionId: BotConnectionId | undefined,
  ) =>
    sql`${agentId ? sql`AND connection_id IN (SELECT id FROM bot_connections WHERE agent_id = ${agentId})` : sql``}
        ${connectionId ? sql`AND connection_id = ${connectionId}` : sql``}`;

  const listPendingApprovalsForAgent = Effect.fn(
    "BotConnectionRepository.listPendingApprovalsForAgent",
  )(function* (agentId: TaskAgentId | undefined, limit?: number, connectionId?: BotConnectionId) {
    return yield* sql<BotConnectionOutboxSummary>`SELECT ${outboxSummary} FROM bot_connection_outbox
        WHERE status = 'awaiting-approval' ${outboxScope(agentId, connectionId)}
        ORDER BY created_at ASC, id ASC ${limit === undefined ? sql`` : sql`LIMIT ${Math.max(0, limit)}`}`;
  });

  const listOutboxForAgent = Effect.fn("BotConnectionRepository.listOutboxForAgent")(function* (
    agentId: TaskAgentId | undefined,
    limit: number,
    options?: {
      readonly connectionId?: BotConnectionId | undefined;
      readonly excludePendingApprovals?: boolean;
    },
  ) {
    return yield* sql<BotConnectionOutboxSummary>`SELECT ${outboxSummary} FROM bot_connection_outbox o
        WHERE 1 ${outboxScope(agentId, options?.connectionId)}
        ${options?.excludePendingApprovals ? sql`AND o.status <> 'awaiting-approval'` : sql``}
        ORDER BY o.updated_at DESC, o.created_at DESC, o.id DESC LIMIT ${Math.max(0, limit)}`;
  });

  const getOutbox = Effect.fn("BotConnectionRepository.getOutbox")(function* (
    id: BotConnectionOutboxId,
  ) {
    const [row] =
      yield* sql`SELECT ${outboxColumns} FROM bot_connection_outbox WHERE id = ${id}`.pipe(outbox);
    return row ?? null;
  });

  const claimDueOutbox = Effect.fn("BotConnectionRepository.claimDueOutbox")(function* (
    now: string,
    limit: number,
  ) {
    // Materialize the previous status before UPDATE so a safe retry preserves approval.
    return yield* sql`WITH due AS MATERIALIZED (
          SELECT id, status FROM bot_connection_outbox
          WHERE status IN ('pending', 'approved') AND (next_attempt_at IS NULL OR next_attempt_at <= ${now})
          ORDER BY created_at, id LIMIT ${Math.max(0, limit)}
        )
        UPDATE bot_connection_outbox SET status = 'sending', attempts = attempts + 1,
          next_attempt_at = NULL, updated_at = ${now}
        WHERE id IN (SELECT id FROM due)
        RETURNING ${outboxColumns},
          (SELECT status FROM due WHERE due.id = bot_connection_outbox.id) AS "claimedFrom"`.pipe(
      claimedOutbox,
    );
  }, sql.withTransaction);

  const transitionOutbox = Effect.fn("BotConnectionRepository.transitionOutbox")(function* (
    input: Omit<OutboxPatch, "attempts"> & {
      readonly connectionId: BotConnectionId;
      readonly outboxId: BotConnectionOutboxId;
      readonly expectedStatus: BotConnectionOutboxRecord["status"];
    },
  ) {
    const [row] = yield* sql`UPDATE bot_connection_outbox
      SET status = ${input.status}, updated_at = ${input.now},
        attempts = attempts + ${input.status === "sending" ? 1 : 0},
        next_attempt_at = ${input.nextAttemptAt ?? null}, external_result_id = ${input.externalResultId ?? null}
      WHERE id = ${input.outboxId} AND connection_id = ${input.connectionId} AND status = ${input.expectedStatus}
      RETURNING ${outboxColumns}`.pipe(outbox);
    return row ?? null;
  }, sql.withTransaction);

  const updateOutboxStatus = Effect.fn("BotConnectionRepository.updateOutboxStatus")(function* (
    id: BotConnectionOutboxId,
    patch: OutboxPatch,
  ) {
    const fields = {
      status: patch.status,
      updated_at: patch.now,
      ...(patch.attempts !== undefined && { attempts: patch.attempts }),
      ...(patch.nextAttemptAt !== undefined && { next_attempt_at: patch.nextAttemptAt }),
      ...(patch.externalResultId !== undefined && { external_result_id: patch.externalResultId }),
    };
    const expected =
      patch.expectedStatus === undefined ? sql`` : sql`AND status = ${patch.expectedStatus}`;
    const [row] = yield* sql`UPDATE bot_connection_outbox SET ${sql.update(fields)}
        WHERE id = ${id} ${expected} RETURNING ${outboxColumns}`.pipe(outbox);
    if (row) return row;
    if (patch.expectedStatus !== undefined)
      return yield* new BotConnectionConflictError({ reason: "status" });
    return yield* new BotConnectionNotFoundError({ entity: "outbox" });
  }, sql.withTransaction);

  const appendAudit = Effect.fn("BotConnectionRepository.appendAudit")(function* (
    entry: BotConnectionAuditEntry,
  ) {
    yield* sql`INSERT INTO bot_connection_audit
      (id, agent_id, connection_id, thread_id, run_id, action, outcome, error_code, created_at)
      VALUES (${entry.id}, ${entry.agentId}, ${entry.connectionId}, ${entry.threadId}, ${entry.runId},
        ${entry.action}, ${entry.outcome}, ${entry.errorCode}, ${entry.createdAt})`;
  });

  const listAuditForAgent = Effect.fn("BotConnectionRepository.listAuditForAgent")(function* (
    agentId: TaskAgentId,
    limit: number,
  ) {
    return yield* sql<BotConnectionAuditEntry>`SELECT id, agent_id AS "agentId", connection_id AS "connectionId",
        thread_id AS "threadId", run_id AS "runId", action, outcome, error_code AS "errorCode",
        created_at AS "createdAt" FROM bot_connection_audit
        WHERE agent_id = ${agentId} ORDER BY created_at DESC, id DESC LIMIT ${Math.max(0, limit)}`;
  });

  return {
    withTransaction: sql.withTransaction,
    getPolicy,
    setPolicy,
    listConnections,
    getConnection,
    getConnectionForAgent,
    upsertConnection,
    setConnectionEnabled,
    updateConnectionStatus,
    removeConnection,
    commitSecretRevision,
    listMcpLinks,
    upsertMcpLink,
    removeMcpLink,
    listBindingsForConnection,
    listBindingsForAgent,
    getBindingByHookId,
    upsertBinding,
    removeBinding,
    insertDeliveryIfNew,
    listDeliveriesForAgent,
    getDelivery,
    claimDueDeliveries,
    updateDeliveryState,
    insertOutboxIfNew,
    listPendingApprovalsForAgent,
    listOutboxForAgent,
    getOutbox,
    claimDueOutbox,
    transitionOutbox,
    updateOutboxStatus,
    appendAudit,
    listAuditForAgent,
    enqueueSecretGc,
    listPendingSecretGc,
    markSecretGcAttempt,
    completeSecretGc,
  } as const;
});

export class BotConnectionRepository extends Context.Service<
  BotConnectionRepository,
  Effect.Success<typeof makeBotConnectionRepository>
>()("@t3tools/tasks-server/botConnections/BotConnectionRepository") {}

export const BotConnectionRepositoryLive = Layer.effect(
  BotConnectionRepository,
  makeBotConnectionRepository,
);
