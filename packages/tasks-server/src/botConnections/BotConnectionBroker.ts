// oxlint-disable-next-line effecttsgo/node-builtin-import -- Synchronously fingerprint the canonical write before reserving its outbox row.
import * as NodeCrypto from "node:crypto";
import { ProviderInstanceId, RunId, ThreadId } from "@t3tools/contracts";
import { stableStringify } from "@t3tools/shared/relaySigning";
import {
  BotConnectionId,
  BotConnectionOperationSchema,
  TaskAgentId,
  type BotConnectionAuditEntry,
  type BotConnectionOutboxId,
  type BotConnectionOutboxSummary,
  type BotConnectionReplyPolicy,
  type BotConnectionScope,
  type BotConnectionSummary,
} from "@t3tools/tasks-contracts/v1";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import * as Approvals from "./BotConnectionApprovals.ts";
import * as Audit from "./BotConnectionAudit.ts";
import {
  classifyPostDispatchWriteError,
  nextWriteAttemptAt,
  type WriteError,
} from "./BotConnectionOutbox.ts";
import type { BotConnectionOwnerInput } from "./BotConnectionOwner.ts";
import type { ConnectionAccessDecision, ConnectionAccessInput } from "./BotConnectionPolicy.ts";
import {
  redactSecretValues,
  redactUnknownRecord,
  type BotConnectionSecretRecordInput,
  type BotConnectionSecrets,
} from "./BotConnectionSecrets.ts";
import {
  BotDriverError,
  type BotConnectorDriver,
  type DriverCredentialHandle,
  type DriverHttpClient,
  type DriverHttpRequest,
  type DriverHttpResponse,
  type DriverInvokeContext,
  type DriverInvokeResult,
  type DriverOperationDescriptor,
} from "./drivers/types.ts";

type BrokerCode = typeof Audit.AuditCode.Type;

export class BotConnectionBrokerError extends Schema.TaggedError<BotConnectionBrokerError>()(
  "BotConnectionBrokerError",
  { code: Audit.AuditCode, cause: Schema.optionalKey(Schema.Literal("[REDACTED]")) },
) {
  override get message() {
    return `Bot connection request failed (${this.code}).${this.cause ? " [REDACTED]" : ""}`;
  }
}

const Caller = Schema.Struct({
  threadId: ThreadId,
  runId: Schema.optionalKey(Schema.NullOr(RunId)),
  providerInstanceId: Schema.optionalKey(Schema.NullOr(ProviderInstanceId)),
  clientKind: Schema.optionalKey(Schema.Literal("thread")),
  subagent: Schema.optionalKey(Schema.Boolean),
  isReadOnlyTurn: Schema.optionalKey(Schema.Boolean),
});
export type BotConnectionCaller = typeof Caller.Type;

type Connection = Pick<
  BotConnectionSummary,
  | "id"
  | "agentId"
  | "projectId"
  | "name"
  | "enabled"
  | "kind"
  | "driver"
  | "config"
  | "status"
  | "permissions"
  | "revision"
  | "secretRevision"
> & { readonly secrets: ReadonlyArray<BotConnectionSecretRecordInput> };

export interface BrokerOutboxRow extends BotConnectionOutboxSummary {
  readonly requestArgs: Readonly<Record<string, unknown>>;
}

type Store<A> = Effect.Effect<A, Error>;
export interface BrokerRepository {
  readonly listConnections: (agentId: TaskAgentId) => Store<ReadonlyArray<Connection>>;
  readonly getConnectionForAgent: (
    agentId: TaskAgentId,
    id: BotConnectionId,
  ) => Store<Connection | null>;
  readonly appendAudit: (entry: BotConnectionAuditEntry) => Store<unknown>;
  readonly getOutbox: (id: BotConnectionOutboxId) => Store<BrokerOutboxRow | null>;
  readonly insertOutboxIfNew: (
    input: Pick<
      BrokerOutboxRow,
      | "id"
      | "connectionId"
      | "deliveryId"
      | "originRunId"
      | "operation"
      | "idempotencyKey"
      | "requestArgs"
    > & {
      readonly status: "pending" | "awaiting-approval";
      readonly nextAttemptAt?: string | null;
      readonly now: string;
    },
  ) => Store<{ readonly inserted: boolean; readonly outbox: BrokerOutboxRow }>;
  /** Atomic compare-and-set shared with the outbox worker. A lost claim returns null. */
  readonly transitionOutbox: (input: {
    readonly outboxId: BotConnectionOutboxId;
    readonly connectionId: BotConnectionId;
    readonly expectedStatus: "pending" | "awaiting-approval" | "approved" | "sending";
    readonly status:
      | "pending"
      | "approved"
      | "rejected"
      | "sending"
      | "sent"
      | "failed"
      | "ambiguous";
    readonly externalResultId?: string | null;
    readonly nextAttemptAt?: string | null;
    readonly now: string;
  }) => Store<BrokerOutboxRow | null>;
}

export interface BotConnectionBrokerDeps {
  readonly repository: BrokerRepository;
  readonly resolveOwner: (caller: BotConnectionOwnerInput) => Store<ConnectionAccessInput["owner"]>;
  readonly authorizeConnectionAccess: (input: ConnectionAccessInput) => ConnectionAccessDecision;
  readonly drivers: { readonly get: (id: string) => BotConnectorDriver | undefined };
  readonly secrets: Pick<BotConnectionSecrets["Service"], "resolveAll">;
  readonly http: {
    readonly request: (
      input: DriverHttpRequest & { readonly allowAuthorization: boolean },
    ) => Effect.Effect<DriverHttpResponse, WriteError>;
  };
}

type Owner = Extract<ConnectionAccessInput["owner"], { readonly archived: boolean }>;
type Inbound = Extract<Owner, { readonly kind: "bot-inbound" }>;
type Args = Readonly<Record<string, unknown>>;
type BrokerEffect<A> = Effect.Effect<A, BotConnectionBrokerError>;
type ConnectionView = Pick<Connection, "id" | "name" | "kind" | "driver" | "status"> &
  Pick<Connection["permissions"], "writes">;
type OperationView = Omit<DriverOperationDescriptor, "inputSchema"> & {
  readonly connectionId: BotConnectionId;
};
type OperationInput = { readonly connectionId: string; readonly operation: string };
type InvocationInput = OperationInput & { readonly arguments: Args; readonly requestId?: string };
type ReplyInput = { readonly text: string; readonly requestId?: string };
type SearchInput = {
  readonly query?: string;
  readonly connectionId?: string;
  readonly limit?: number;
};
type InvocationResult =
  | DriverInvokeResult
  | {
      readonly status: "awaiting-approval";
      readonly outboxId: BotConnectionOutboxId;
      readonly message: string;
    };
type Action =
  | { readonly kind: "invokeOperation"; readonly input: InvocationInput }
  | { readonly kind: "replyInbound"; readonly input: ReplyInput };
type Access = {
  readonly scope: BotConnectionScope;
  readonly hasEligibleConnections: boolean;
  readonly replyPolicy?: BotConnectionReplyPolicy;
};

export interface PreparedOutboxWrite {
  readonly driver: Pick<BotConnectorDriver, "invoke">;
  readonly context: Omit<DriverInvokeContext, "connectionId" | "operation" | "idempotencyKey">;
}

export class BotConnectionBroker extends Context.Service<
  BotConnectionBroker,
  {
    readonly authorize: (caller: BotConnectionCaller) => BrokerEffect<Access | null>;
    readonly listConnections: (
      caller: BotConnectionCaller,
    ) => BrokerEffect<ReadonlyArray<ConnectionView>>;
    readonly searchOperations: (
      caller: BotConnectionCaller,
      input: SearchInput,
    ) => BrokerEffect<ReadonlyArray<OperationView>>;
    readonly describeOperation: (
      caller: BotConnectionCaller,
      input: OperationInput,
    ) => BrokerEffect<DriverOperationDescriptor>;
    readonly invokeOperation: (
      caller: BotConnectionCaller,
      input: InvocationInput,
    ) => BrokerEffect<InvocationResult>;
    readonly replyInbound: (
      caller: BotConnectionCaller,
      input: ReplyInput,
    ) => BrokerEffect<InvocationResult>;
    readonly revokeConnectionLeases: (
      connectionId: BotConnectionId,
      previousRevision?: number | null,
    ) => Effect.Effect<void>;
    readonly prepareOutbox: (
      write: BrokerOutboxRow,
    ) => Effect.Effect<PreparedOutboxWrite | null, BotDriverError>;
    readonly approveAction: (
      input: Approvals.ApprovalDecision,
    ) => BrokerEffect<BotConnectionOutboxSummary>;
    readonly rejectAction: (
      input: Approvals.ApprovalDecision,
    ) => BrokerEffect<BotConnectionOutboxSummary>;
  }
>()("@t3tools/tasks-server/botConnections/BotConnectionBroker") {}

const StoredRequest = Schema.Struct({
  caller: Caller,
  revision: Schema.Int,
  secretRevision: Schema.Int,
  reply: Schema.Boolean,
  arguments: Schema.Record(Schema.String, Schema.Unknown),
});

const decodeCaller = Schema.decodeUnknownOption(Caller);
const decodeRequest = Schema.decodeUnknownOption(StoredRequest);

// Causes from drivers, storage and secret providers can carry tokens or raw request bodies.
const boundaryError = (code: BrokerCode) =>
  new BotConnectionBrokerError({ code, cause: "[REDACTED]" });
const fromStore = <A>(effect: Store<A>) =>
  Effect.mapError(effect, () => boundaryError("STORE_ERROR"));

const fromApproval = (error: Approvals.BotConnectionApprovalError) =>
  new BotConnectionBrokerError({ code: error.code });

const outcomeFor = (code: BrokerCode) =>
  code.endsWith("_ERROR") ||
  code === "WRITE_AMBIGUOUS" ||
  code === "WRITE_FAILED" ||
  code === "LEASE_EXPIRED"
    ? "error"
    : "denied";

const isConnectionId = Schema.is(BotConnectionId);
const isDescriptor = Schema.is(BotConnectionOperationSchema);
const LEASE_MS = 60_000;

function makeLeases() {
  type Group = {
    readonly leases: Set<Deferred.Deferred<void>>;
    revision: number | null;
    revoked: boolean;
    until: number;
  };
  const groups = new Map<BotConnectionId, Group>();
  let nextPrune = 0;
  const groupFor = (id: BotConnectionId, now: number) => {
    if (now >= nextPrune) {
      for (const [key, state] of groups) {
        if (state.leases.size === 0 && state.until <= now) groups.delete(key);
      }
      nextPrune = now + LEASE_MS;
    }
    const group = groups.get(id) ?? {
      leases: new Set<Deferred.Deferred<void>>(),
      revision: null,
      revoked: false,
      until: 0,
    };
    groups.set(id, group);
    return group;
  };
  const invalidate = (group: Group) => {
    for (const lease of group.leases) Deferred.doneUnsafe(lease, Effect.void);
    group.leases.clear();
  };
  const revokeConnectionLeases = Effect.fn("BotConnectionBroker.revokeConnectionLeases")(function* (
    connectionId: BotConnectionId,
    previousRevision?: number | null,
  ) {
    const now = yield* Clock.currentTimeMillis;
    const group = groupFor(connectionId, now);
    if (previousRevision === null) {
      // Policy/link change without a connection revision bump: interrupt only active leases.
      invalidate(group);
      return;
    }
    if (typeof previousRevision === "number") {
      if (group.revision !== null && group.revision > previousRevision) {
        return;
      }
      if (group.revision === null || group.revision < previousRevision) {
        group.revision = previousRevision;
      }
      group.revoked = true;
      group.until = now + LEASE_MS;
      invalidate(group);
      return;
    }
    group.revoked = true;
    group.until = now + LEASE_MS;
    invalidate(group);
  });
  // Rotation increments the durable revision. A fresh lookup can use the new
  // revision immediately while all handles for the old one stay invalid forever.
  const isRevoked = (connection: Connection, now: number) => {
    const group = groupFor(connection.id, now);
    if (group.revision !== null && group.revision > connection.revision) return true;
    if (group.revision !== null && group.revision < connection.revision) {
      invalidate(group);
      group.revoked = false;
    }
    group.revision = connection.revision;
    if (group.revoked && group.until > now) return true;
    group.revoked = false;
    group.until = now + LEASE_MS;
    return false;
  };
  const withLease = <A>(connection: Connection, use: (valid: () => boolean) => BrokerEffect<A>) =>
    Effect.acquireUseRelease(
      Effect.gen(function* () {
        const now = yield* Clock.currentTimeMillis;
        if (isRevoked(connection, now))
          return yield* new BotConnectionBrokerError({ code: "LEASE_REVOKED" });
        const lease = Deferred.makeUnsafe<void>();
        const { leases } = groupFor(connection.id, now);
        leases.add(lease);
        return { lease, leases };
      }),
      ({ lease, leases }) => {
        const valid = () => leases.has(lease) && !Deferred.isDoneUnsafe(lease);
        const denied = new BotConnectionBrokerError({ code: "LEASE_REVOKED" });
        return use(valid).pipe(
          Effect.raceFirst(Deferred.await(lease).pipe(Effect.andThen(Effect.fail(denied)))),
          Effect.timeoutOrElse({
            duration: LEASE_MS,
            orElse: () => Effect.fail(new BotConnectionBrokerError({ code: "LEASE_EXPIRED" })),
          }),
          Effect.filterOrFail(
            () => valid(),
            () => denied,
          ),
        );
      },
      ({ lease, leases }) =>
        Effect.sync(() => {
          leases.delete(lease);
        }),
    );
  return { revokeConnectionLeases, withLease, isRevoked };
}

function automaticWriteKey(
  origin: string,
  connectionId: BotConnectionId,
  operation: string,
  args: Args,
) {
  const request = stableStringify({ connectionId, operation, arguments: args });
  return `auto:${origin}:${NodeCrypto.hash("sha256", request, "hex")}`;
}

function configuredEndpoint(connection: Connection) {
  const { config, driver } = connection;
  const url =
    driver === "custom-http" ? config.baseUrl : driver === "custom-mcp" ? config.url : null;
  return typeof url === "string" ? URL.parse(url) : null;
}

function configuredDestination(connection: Connection) {
  const url = configuredEndpoint(connection);
  if (!url) return null;
  const allowed = connection.permissions.allowedDestinations;
  return [url.href, url.origin, url.host].find((entry) => allowed.includes(entry)) ?? url.hostname;
}

function safeHttp(
  deps: BotConnectionBrokerDeps,
  connection: Connection,
  valid: () => boolean,
  values: Set<string>,
): DriverHttpClient {
  const request: DriverHttpClient["request"] = Effect.fn("BotConnectionBroker.request")(
    function* (input) {
      if (!valid())
        return yield* new BotDriverError({
          code: "LEASE_REVOKED",
          message: "Access revoked.",
          retryable: false,
        });
      if (connection.driver === "custom-http" || connection.driver === "custom-mcp") {
        const base = configuredEndpoint(connection);
        if (!base || URL.parse(input.url)?.origin !== base.origin) {
          return yield* new BotDriverError({
            code: "DESTINATION_DENIED",
            message: "The request is outside the configured destination.",
            retryable: false,
          });
        }
      }
      // Basic authentication combines credentials before encoding them. Mask the
      // derived value too, even if a remote endpoint echoes it under an unrelated key.
      for (const [name, value] of Object.entries(input.headers ?? {})) {
        if (name.toLowerCase() === "authorization") {
          values.add(value);
          values.add(value.replace(/^\S+\s+/, ""));
        }
      }
      const allowPrivateNetwork =
        connection.config.allowPrivateNetwork === true && input.allowPrivateNetwork === true;
      const response = yield* deps.http
        .request({
          method: input.method,
          url: input.url,
          ...(input.headers === undefined ? {} : { headers: input.headers }),
          ...(input.body === undefined ? {} : { body: input.body }),
          ...(input.timeoutMs === undefined ? {} : { timeoutMs: input.timeoutMs }),
          allowAuthorization: true,
          allowPrivateNetwork,
          allowHttpOnPrivate: allowPrivateNetwork && input.allowHttpOnPrivate === true,
        })
        .pipe(
          Effect.mapError(
            (error) =>
              new BotDriverError({
                code: error.code,
                message: "The connector request failed.",
                retryable: error.retryable ?? false,
                statusCode: error.statusCode,
              }),
          ),
        );
      return { status: response.status, headers: response.headers, bodyText: response.bodyText };
    },
  );
  return { request };
}

function redactor(values: readonly string[]) {
  const short = values.filter((value) => value.length > 0 && value.length < 4);
  const keys = new Map<string, string>();
  const text = (value: string) =>
    short.reduce(
      (result, secret) => result.replaceAll(secret, "[REDACTED]"),
      redactSecretValues(value, values),
    );
  // The shared helper handles sensitive property values. Also guard property names,
  // short credentials and non-JSON objects that could expose a custom serializer.
  const walk = (value: unknown, schema: boolean): unknown => {
    if (typeof value === "string") return schema || short.length ? text(value) : value;
    if (value === null || typeof value === "boolean" || typeof value === "number") return value;
    if (Array.isArray(value)) return value.map((v) => walk(v, schema));
    if (
      typeof value !== "object" ||
      (Object.getPrototypeOf(value) !== Object.prototype && Object.getPrototypeOf(value) !== null)
    )
      return "[REDACTED]";
    return Object.fromEntries(
      Object.entries(value).map(([key, v]) => {
        if (!keys.has(key)) keys.set(key, text(key));
        return [keys.get(key), walk(v, schema)];
      }),
    );
  };
  return {
    text,
    data: (value: unknown) => walk(redactUnknownRecord(value, values), false),
    descriptor: (op: DriverOperationDescriptor) => {
      const clean = {
        name: text(op.name),
        title: text(op.title),
        description: text(op.description),
        readOnly: op.readOnly,
        destructive: op.destructive,
        inputSchema: walk(op.inputSchema, true),
      };
      return isDescriptor(clean) && clean.name === op.name ? clean : null;
    },
  };
}

const openDriver = Effect.fn("BotConnectionBroker.openDriver")(function* (
  deps: BotConnectionBrokerDeps,
  connection: Connection,
  valid: () => boolean,
  revalidateWrite: BrokerEffect<void>,
) {
  const driver = deps.drivers.get(connection.driver);
  if (!driver || driver.id !== connection.driver || driver.kind !== connection.kind)
    return yield* new BotConnectionBrokerError({ code: "DRIVER_ERROR" });
  const values = new Set<string>();
  const http = safeHttp(deps, connection, valid, values);
  const resolve = yield* Effect.cached(
    deps.secrets.resolveAll(connection.secrets).pipe(
      Effect.mapError(() => boundaryError("CREDENTIAL_ERROR")),
      Effect.tap((slots) =>
        Effect.sync(() => {
          for (const value of Object.values(slots)) values.add(value);
        }),
      ),
    ),
  );
  const credentials: DriverCredentialHandle = {
    get: (slot) =>
      Effect.suspend(() =>
        valid()
          ? resolve.pipe(
              Effect.map((slots) =>
                valid() && Object.hasOwn(slots, slot) ? (slots[slot] ?? null) : null,
              ),
              Effect.orDie,
            )
          : Effect.succeed(null),
      ),
    require: (slot) =>
      credentials.get(slot).pipe(
        Effect.filterOrFail(
          (value): value is string => value !== null,
          () =>
            new BotDriverError({
              code: "CREDENTIAL_ERROR",
              message: "Credential unavailable.",
              retryable: false,
            }),
        ),
      ),
    listConfiguredSlots: () =>
      valid() ? connection.secrets.flatMap(({ slot }) => (slot ? [slot] : [])) : [],
    secretValues: () =>
      Effect.suspend(() =>
        valid()
          ? resolve.pipe(
              Effect.map(() => (valid() ? [...values] : [])),
              Effect.orDie,
            )
          : Effect.succeed([]),
      ),
  };
  const context = {
    connectionId: connection.id,
    agentId: connection.agentId,
    revision: connection.revision,
    secretRevision: connection.secretRevision,
    allowedDestinations: connection.permissions.allowedDestinations,
    config: connection.config,
    credentials,
    http,
  };
  const operations = yield* Effect.suspend(() => driver.listOperations(context)).pipe(
    Effect.mapError(() => boundaryError("DRIVER_ERROR")),
    Effect.catchDefect(() => Effect.fail(boundaryError("DRIVER_ERROR"))),
  );
  const clean = redactor([...values]);
  const descriptors = operations.flatMap((op) => {
    const safe = clean.descriptor(op);
    return safe ? [safe] : [];
  });
  const invoke = Effect.fn("BotConnectionBroker.driverInvoke")(function* (
    operation: string,
    args: Args,
    idempotencyKey?: string,
  ): Effect.fn.Return<DriverInvokeResult, BotConnectionBrokerError> {
    yield* resolve;
    if (idempotencyKey !== undefined) yield* revalidateWrite;
    if (!valid()) return yield* new BotConnectionBrokerError({ code: "LEASE_REVOKED" });
    const result = yield* Effect.suspend(() =>
      driver.invoke({
        ...context,
        operation,
        arguments: args,
        ...(idempotencyKey === undefined ? {} : { idempotencyKey }),
      }),
    ).pipe(
      Effect.mapError((error) => {
        if (idempotencyKey === undefined) return boundaryError("DRIVER_ERROR");
        switch (classifyPostDispatchWriteError(error)) {
          case "ambiguous":
            return boundaryError("WRITE_AMBIGUOUS");
          case "retry":
            return boundaryError("WRITE_IN_PROGRESS");
          case "failed":
            return boundaryError("DRIVER_ERROR");
        }
      }),
      Effect.catchDefect(() =>
        Effect.fail(
          boundaryError(idempotencyKey === undefined ? "DRIVER_ERROR" : "WRITE_AMBIGUOUS"),
        ),
      ),
    );
    if (!result.ok) return yield* new BotConnectionBrokerError({ code: "DRIVER_ERROR" });
    const scrub = redactor([...values]);
    const externalResultId =
      result.externalResultId && scrub.text(result.externalResultId).trim().slice(0, 256);
    return {
      ok: true,
      data: scrub.data(result.data),
      ...(result.summary === undefined ? {} : { summary: scrub.text(result.summary) }),
      ...(externalResultId ? { externalResultId } : {}),
    };
  });
  return { descriptors, invoke };
});

function destinations(connection: Connection, operation: string, args: Args): readonly string[] {
  const { config, driver } = connection;
  const first = (...values: unknown[]) => {
    for (const value of values) {
      if (typeof value === "number") return [String(value)];
      if (typeof value === "string" && value.trim()) return [value.trim()];
    }
    return [];
  };
  switch (driver) {
    case "custom-http":
    case "custom-mcp": {
      return first(configuredDestination(connection), args.destination);
    }
    case "slack":
      return first(args.channel, args.channelId, args.destination);
    case "discord":
      return first(
        args.channelId,
        args.channel_id,
        args.channel,
        args.destination,
        config.defaultChannelId,
      );
    case "telegram":
      return first(args.chatId, args.chat_id, args.chat, args.destination, config.defaultChatId);
    case "github":
      return first(args.repo, args.repository, args.destination, config.defaultRepository);
    case "linear":
      return first(args.teamId, args.team_id, args.destination);
    case "jira":
      return first(args.projectKey, args.project_key, args.destination);
    case "notion":
      return first(args.databaseId, args.database_id, args.destination);
    case "google": {
      if (operation.includes("gmail")) {
        return [args.to, args.cc, args.bcc].flat().flatMap((address) => first(address));
      }
      return first(args.calendarId, args.folderId, args.destination);
    }
    default:
      return first(args.destination);
  }
}

// Each mapping is derived from the verified inbound event. A driver that cannot
// represent the thread must never silently fall back to a channel-wide post.
function replyPlan(connection: Connection, owner: Inbound, text: string) {
  const { externalChannelId: channel, externalThreadId: thread } = owner;
  if (!channel || !text.trim() || owner.replyPolicy !== "auto-reply") return null;
  const plan = (operation: string, args: Args, alias?: string) => ({
    operation,
    args,
    alias,
    destination: {
      externalAccountId: owner.externalAccountId,
      externalChannelId: channel,
      externalThreadId: thread,
    },
  });
  switch (connection.driver) {
    case "slack":
      return thread === null
        ? plan("slack.send_message", { channel, text })
        : plan("slack.reply_thread", { channel, thread_ts: thread, text });
    case "discord":
      return thread === null || thread === channel
        ? plan("discord.send_message", { channelId: channel, content: text }, "messages.send")
        : plan(
            "discord.reply_message",
            { channelId: channel, messageId: thread, content: text },
            "messages.reply",
          );
    case "telegram":
      return thread === null
        ? plan("telegram.send_message", { chatId: channel, text }, "messages.send")
        : null;
    case "github":
      return thread && /^[1-9]\d*$/.test(thread) && Number.isSafeInteger(Number(thread))
        ? plan(
            "github.comment_issue",
            { repo: channel, issueNumber: Number(thread), body: text },
            "issues.write",
          )
        : null;
    case "linear":
      return thread
        ? plan("linear.comment_issue", { issueId: thread, body: text }, "comments.create")
        : null;
    case "jira":
      return thread?.startsWith(`${channel}-`)
        ? plan("jira.comment_issue", { issueKey: thread, body: text }, "comments.create")
        : null;
    default:
      return null;
  }
}

const nowIso = Effect.map(DateTime.now, DateTime.formatIso);

function makeSender(repository: BrokerRepository) {
  return Effect.fn("BotConnectionBroker.send")(function* (
    connectionId: BotConnectionId,
    outboxId: BotConnectionOutboxId,
    expectedStatus: "pending" | "approved",
    send: BrokerEffect<DriverInvokeResult>,
  ) {
    return yield* Effect.uninterruptibleMask((restore) =>
      Effect.gen(function* () {
        const claimed = yield* fromStore(
          repository.transitionOutbox({
            outboxId,
            connectionId,
            expectedStatus,
            status: "sending",
            now: yield* nowIso,
          }),
        );
        if (!claimed) return yield* new BotConnectionBrokerError({ code: "WRITE_IN_PROGRESS" });
        const result = yield* Effect.exit(restore(send));
        const failure = Exit.isFailure(result)
          ? Option.getOrUndefined(Cause.findErrorOption(result.cause))
          : undefined;
        // On interruption or an unexpected defect the request may already have reached the provider.
        const retry = failure?.code === "WRITE_IN_PROGRESS";
        const status = Exit.isSuccess(result)
          ? "sent"
          : retry
            ? expectedStatus
            : !failure || failure.code === "WRITE_AMBIGUOUS"
              ? "ambiguous"
              : "failed";
        const now = yield* DateTime.now;
        const updated = yield* fromStore(
          repository.transitionOutbox({
            outboxId,
            connectionId,
            expectedStatus: "sending",
            status,
            externalResultId: Exit.isSuccess(result)
              ? (result.value.externalResultId ?? null)
              : null,
            nextAttemptAt: retry ? nextWriteAttemptAt(now, claimed.attempts) : null,
            now: DateTime.formatIso(now),
          }),
        );
        if (!updated) return yield* new BotConnectionBrokerError({ code: "WRITE_AMBIGUOUS" });
        return yield* result;
      }),
    );
  });
}

type Activity = {
  connectionId: BotConnectionId | null;
  queued: boolean;
};

const unknownAgent = TaskAgentId.make("system:unattributed");

export function makeBotConnectionBroker(
  deps: BotConnectionBrokerDeps,
): BotConnectionBroker["Service"] {
  const { repository, authorizeConnectionAccess: policy } = deps;
  const audit = Audit.makeBotConnectionAudit(repository);
  const { withLease, revokeConnectionLeases, isRevoked } = makeLeases();
  const send = makeSender(repository);

  const resolveOwner = Effect.fn("BotConnectionBroker.resolveOwner")(function* (
    caller: BotConnectionCaller,
    replay?: BrokerOutboxRow,
  ) {
    if (replay && (!replay.originRunId || replay.originRunId !== caller.runId))
      return yield* new BotConnectionBrokerError({ code: "CALLER_DENIED" });
    const owner = yield* deps
      .resolveOwner(replay ? { ...caller, approvalReplay: true } : caller)
      .pipe(Effect.mapError(() => boundaryError("CALLER_DENIED")));
    if (!("archived" in owner))
      return yield* new BotConnectionBrokerError({ code: "CALLER_DENIED" });
    return owner;
  });

  const run = Effect.fn("BotConnectionBroker.authorizeAndAudit")(function* <A>(
    caller: BotConnectionCaller,
    action:
      | "listConnections"
      | "searchOperations"
      | "describeOperation"
      | "invokeOperation"
      | "replyInbound",
    use: (owner: Owner, activity: Activity, context: BotConnectionCaller) => BrokerEffect<A>,
    replay?: BrokerOutboxRow,
  ) {
    const activity: Activity = { connectionId: null, queued: false };
    let agentId = unknownAgent;
    let verifiedCaller: BotConnectionCaller | undefined;
    return yield* Effect.gen(function* () {
      // Discard undeclared properties before ownership resolution and outbox persistence.
      const context = Option.getOrUndefined(decodeCaller(caller));
      if (!context) return yield* new BotConnectionBrokerError({ code: "CALLER_DENIED" });
      const owner = yield* resolveOwner(context, replay);
      agentId = owner.agentId;
      verifiedCaller = context;
      if (owner.archived) return yield* new BotConnectionBrokerError({ code: "BOT_ARCHIVED" });
      if (
        context.subagent ||
        context.isReadOnlyTurn ||
        owner.isReadOnlyTurn ||
        owner.runtimeMode === "read-only" ||
        (owner.kind === "bot-chat" && owner.isWelcomeTurn)
      ) {
        return yield* new BotConnectionBrokerError({ code: "CALLER_DENIED" });
      }
      return yield* use(owner, activity, context);
    }).pipe(
      Effect.catchDefect(() =>
        Effect.fail(new BotConnectionBrokerError({ code: "UNEXPECTED_ERROR" })),
      ),
      Effect.onExit((exit) => {
        const code = Exit.isFailure(exit)
          ? (Option.getOrUndefined(Cause.findErrorOption(exit.cause))?.code ?? "UNEXPECTED_ERROR")
          : null;
        return audit
          .record({
            agentId,
            connectionId: activity.connectionId,
            threadId: verifiedCaller?.threadId ?? null,
            runId: verifiedCaller?.runId ?? null,
            action,
            errorCode: code,
            outcome: code ? outcomeFor(code) : activity.queued ? "queued" : "allowed",
          })
          .pipe(Effect.mapError(() => boundaryError("AUDIT_ERROR")));
      }),
    );
  });

  const requireConnection = Effect.fn("BotConnectionBroker.requireConnection")(function* (
    owner: Owner,
    id: string,
    activity?: Activity,
  ) {
    if (!isConnectionId(id))
      return yield* new BotConnectionBrokerError({ code: "CONNECTION_DENIED" });
    const connection = yield* fromStore(repository.getConnectionForAgent(owner.agentId, id));
    if (!connection || connection.id !== id || connection.agentId !== owner.agentId)
      return yield* new BotConnectionBrokerError({ code: "CONNECTION_DENIED" });
    if (activity) activity.connectionId = connection.id;
    const decision = policy({ owner, connection, destination: configuredDestination(connection) });
    if (decision.decision === "deny")
      return yield* new BotConnectionBrokerError({ code: decision.code });
    if (!connection.enabled || connection.status === "disabled")
      return yield* new BotConnectionBrokerError({ code: "CONNECTION_DISABLED" });
    return connection;
  });

  const eligible = Effect.fn("BotConnectionBroker.eligible")(function* (owner: Owner) {
    const candidates = yield* fromStore(repository.listConnections(owner.agentId));
    const now = yield* Clock.currentTimeMillis;
    return candidates.filter(
      (connection) =>
        connection.agentId === owner.agentId &&
        connection.enabled &&
        connection.status !== "disabled" &&
        !isRevoked(connection, now) &&
        policy({ owner, connection, destination: configuredDestination(connection) }).decision ===
          "allow",
    );
  });

  // Both discovery and credential lookups can outlive a permission change.
  const revalidate = Effect.fn("BotConnectionBroker.revalidate")(function* (
    context: BotConnectionCaller,
    owner: Owner,
    connection: Connection,
    replay?: BrokerOutboxRow,
  ) {
    const current = yield* resolveOwner(context, replay);
    if (!Equal.equals(current, owner))
      return yield* new BotConnectionBrokerError({ code: "CALLER_DENIED" });
    const live = yield* requireConnection(current, connection.id);
    if (
      live.revision !== connection.revision ||
      live.secretRevision !== connection.secretRevision ||
      isRevoked(connection, yield* Clock.currentTimeMillis)
    ) {
      return yield* new BotConnectionBrokerError({ code: "LEASE_REVOKED" });
    }
  });

  const discover = Effect.fn("BotConnectionBroker.discover")(function* (
    context: BotConnectionCaller,
    owner: Owner,
    connection: Connection,
    valid: () => boolean,
    replay?: BrokerOutboxRow,
  ) {
    const check = revalidate(context, owner, connection, replay);
    const session = yield* openDriver(deps, connection, valid, check);
    yield* check;
    if (!valid()) return yield* new BotConnectionBrokerError({ code: "LEASE_REVOKED" });
    return session;
  });

  const listConnections = (caller: BotConnectionCaller) =>
    run(caller, "listConnections", (owner) =>
      eligible(owner).pipe(
        Effect.map((connections) =>
          connections.map(({ id, name, kind, driver, status, permissions }) => ({
            id,
            name,
            kind,
            driver,
            status,
            writes: permissions.writes,
          })),
        ),
      ),
    );

  const searchOperations = (caller: BotConnectionCaller, input: SearchInput) =>
    run(caller, "searchOperations", (owner, activity, context) =>
      Effect.gen(function* () {
        const connections =
          input.connectionId === undefined
            ? yield* eligible(owner)
            : [yield* requireConnection(owner, input.connectionId, activity)];
        const query = input.query?.trim().toLowerCase();
        const limit = Math.min(50, Math.max(0, Math.floor(input.limit ?? 50) || 0));
        const matches: OperationView[] = [];
        for (const connection of connections) {
          if (matches.length >= limit) break;
          const descriptors = yield* withLease(connection, (valid) =>
            discover(context, owner, connection, valid).pipe(
              Effect.map((session) => session.descriptors),
            ),
          );
          for (const op of descriptors) {
            if (
              policy({ owner, connection, operation: op.name, readOnly: true }).decision !== "allow"
            )
              continue;
            if (
              query &&
              ![op.name, op.title, op.description].some((text) =>
                text.toLowerCase().includes(query),
              )
            )
              continue;
            matches.push({
              connectionId: connection.id,
              name: op.name,
              title: op.title,
              description: op.description,
              readOnly: op.readOnly,
              destructive: op.destructive,
            });
            if (matches.length >= limit) break;
          }
        }
        return matches;
      }),
    );

  const describeOperation = (caller: BotConnectionCaller, input: OperationInput) =>
    run(caller, "describeOperation", (owner, activity, context) =>
      Effect.gen(function* () {
        const connection = yield* requireConnection(owner, input.connectionId, activity);
        const decision = policy({ owner, connection, operation: input.operation, readOnly: true });
        if (decision.decision === "deny")
          return yield* new BotConnectionBrokerError({ code: decision.code });
        return yield* withLease(connection, (valid) =>
          Effect.gen(function* () {
            const session = yield* discover(context, owner, connection, valid);
            const [descriptor, duplicate] = session.descriptors.filter(
              (op) => op.name === input.operation,
            );
            if (!descriptor || duplicate)
              return yield* new BotConnectionBrokerError({ code: "OPERATION_DENIED" });
            return descriptor;
          }),
        );
      }),
    );

  const authorize = Effect.fn("BotConnectionBroker.authorize")(function* (
    caller: BotConnectionCaller,
  ): Effect.fn.Return<Access | null, BotConnectionBrokerError> {
    const context = Option.getOrUndefined(decodeCaller(caller));
    if (!context || context.subagent || context.isReadOnlyTurn) return null;
    const owner = yield* resolveOwner(context).pipe(Effect.orElseSucceed(() => null));
    if (!owner || owner.archived) return null;
    const scope = {
      "bot-chat": "chat",
      "bot-task": "task",
      "bot-routine": "routine",
      "bot-group-chief": "group",
      "bot-inbound": "inbound",
    } as const;
    return {
      scope: scope[owner.kind],
      hasEligibleConnections: (yield* eligible(owner)).length > 0,
      ...(owner.kind === "bot-inbound" ? { replyPolicy: owner.replyPolicy } : {}),
    };
  });

  const execute = (
    caller: BotConnectionCaller,
    action: Action,
    approved?: { readonly row: BrokerOutboxRow; readonly agentId: TaskAgentId },
  ): BrokerEffect<InvocationResult> =>
    run(
      caller,
      action.kind,
      (owner, activity, context) =>
        Effect.gen(function* (): Effect.fn.Return<InvocationResult, BotConnectionBrokerError> {
          if (approved && approved.agentId !== owner.agentId)
            return yield* new BotConnectionBrokerError({ code: "APPROVAL_DENIED" });
          const { requestId } = action.input;
          if (
            requestId !== undefined &&
            (!requestId.trim() || requestId.trim() !== requestId || requestId.length > 256)
          ) {
            return yield* new BotConnectionBrokerError({ code: "INVALID_REQUEST" });
          }
          const id =
            action.kind === "invokeOperation"
              ? action.input.connectionId
              : owner.kind === "bot-inbound" && owner.replyPolicy === "auto-reply"
                ? owner.connectionId
                : null;
          if (id === null) return yield* new BotConnectionBrokerError({ code: "REPLY_DENIED" });
          const connection = yield* requireConnection(owner, id, activity);
          const reply =
            action.kind === "replyInbound" && owner.kind === "bot-inbound"
              ? replyPlan(connection, owner, action.input.text)
              : null;
          if (action.kind === "replyInbound" && !reply)
            return yield* new BotConnectionBrokerError({ code: "REPLY_DENIED" });
          const args =
            action.kind === "invokeOperation"
              ? structuredClone(action.input.arguments)
              : (reply?.args ?? {});
          let operation =
            action.kind === "invokeOperation" ? action.input.operation : (reply?.operation ?? "");
          const targets = reply
            ? [reply.destination.externalChannelId]
            : destinations(connection, operation, args);
          const checkAccess = (readOnly: boolean) => {
            let decision: ConnectionAccessDecision = { decision: "allow" };
            for (const destination of targets.length ? targets : [null]) {
              const result = policy({
                owner,
                connection,
                operation,
                destination,
                readOnly,
                ...(owner.kind === "bot-inbound" ? { bindingId: owner.bindingId } : {}),
                ...(reply ? { replyDestination: reply.destination } : {}),
              });
              if (result.decision === "deny") return result;
              if (result.decision === "ask-approval") decision = result;
            }
            return decision;
          };
          let access = checkAccess(!reply && !approved);
          if (access.decision === "deny" && access.code === "OPERATION_DENIED" && reply?.alias) {
            operation = reply.alias;
            access = checkAccess(false);
          }
          if (access.decision === "deny")
            return yield* new BotConnectionBrokerError({ code: access.code });
          // The outbox pins the originating run separately. A later authorized
          // turn can retrieve a receipt without taking over a pending decision.
          const { runId: originRunId, ...source } = context;
          const requestArgs = {
            caller: source,
            revision: connection.revision,
            secretRevision: connection.secretRevision,
            reply: reply !== null,
            arguments: args,
          };
          const deliveryId = owner.kind === "bot-inbound" ? owner.deliveryId : null;
          if (approved) {
            const { row } = approved;
            if (
              row.connectionId !== connection.id ||
              row.operation !== operation ||
              row.deliveryId !== deliveryId ||
              row.originRunId !== (originRunId ?? null) ||
              !Equal.equals(row.requestArgs, requestArgs)
            ) {
              return yield* new BotConnectionBrokerError({ code: "APPROVAL_STALE" });
            }
          }
          return yield* withLease(connection, (valid) =>
            Effect.gen(function* (): Effect.fn.Return<InvocationResult, BotConnectionBrokerError> {
              const session = yield* discover(context, owner, connection, valid, approved?.row);
              const [descriptor, duplicate] = session.descriptors.filter(
                (op) => op.name === operation,
              );
              if (!descriptor || duplicate)
                return yield* new BotConnectionBrokerError({ code: "OPERATION_DENIED" });
              const readOnly = !reply && descriptor.readOnly && !descriptor.destructive;
              const decision = checkAccess(readOnly);
              if (decision.decision === "deny")
                return yield* new BotConnectionBrokerError({ code: decision.code });
              if (readOnly) {
                if (approved)
                  return yield* new BotConnectionBrokerError({ code: "APPROVAL_STALE" });
                return yield* session.invoke(operation, args);
              }
              if (approved) {
                const { row } = approved;
                return yield* send(
                  connection.id,
                  row.id,
                  "approved",
                  session.invoke(operation, args, row.idempotencyKey),
                );
              }
              const idempotencyKey =
                requestId ??
                (deliveryId && reply
                  ? `reply:${deliveryId}`
                  : automaticWriteKey(
                      owner.logicalTurnId ?? originRunId ?? context.threadId,
                      connection.id,
                      operation,
                      args,
                    ));
              const input = {
                connectionId: connection.id,
                deliveryId,
                originRunId: originRunId ?? null,
                operation,
                idempotencyKey,
                requestArgs,
              };
              const reservation = yield* (
                decision.decision === "ask-approval"
                  ? approvals.requestApproval(input)
                  : Approvals.reserveWrite(repository, input, "pending")
              ).pipe(Effect.mapError(fromApproval));
              if (reservation.status === "awaiting-approval") {
                activity.queued = true;
                return {
                  status: "awaiting-approval",
                  outboxId: reservation.outboxId,
                  message: "This action is awaiting approval. It has not been sent.",
                };
              }
              if (reservation.status === "sent") {
                return {
                  ok: true,
                  data: null,
                  ...(reservation.externalResultId
                    ? { externalResultId: reservation.externalResultId }
                    : {}),
                };
              }
              return yield* send(
                connection.id,
                reservation.outboxId,
                "pending",
                session.invoke(operation, args, idempotencyKey),
              );
            }),
          );
        }),
      approved?.row,
    );

  const executeApproved = Effect.fn("BotConnectionBroker.executeApproved")(
    function* (row: BrokerOutboxRow, agentId: TaskAgentId) {
      const request = Option.getOrUndefined(decodeRequest(row.requestArgs));
      if (!request || row.status !== "approved")
        return yield* new BotConnectionBrokerError({ code: "APPROVAL_STALE" });
      const args = request.arguments;
      const text = args.text ?? args.content ?? args.body;
      if (request.reply && typeof text !== "string")
        return yield* new BotConnectionBrokerError({ code: "APPROVAL_STALE" });
      const action: Action =
        request.reply && typeof text === "string"
          ? { kind: "replyInbound", input: { text, requestId: row.idempotencyKey } }
          : {
              kind: "invokeOperation",
              input: {
                connectionId: row.connectionId,
                operation: row.operation,
                arguments: args,
                requestId: row.idempotencyKey,
              },
            };
      const origin = Option.getOrUndefined(
        decodeCaller({ ...request.caller, runId: row.originRunId }),
      );
      if (!origin) return yield* new BotConnectionBrokerError({ code: "APPROVAL_STALE" });
      yield* execute(origin, action, { row, agentId }).pipe(
        Effect.catchIf(
          (error) => error.code === "WRITE_IN_PROGRESS",
          () => Effect.void,
        ),
      );
      const updated = yield* fromStore(repository.getOutbox(row.id));
      if (
        updated?.status === "approved" &&
        updated.nextAttemptAt &&
        updated.attempts > row.attempts
      )
        return updated;
      if (!updated || updated.status !== "sent")
        return yield* new BotConnectionBrokerError({ code: "WRITE_AMBIGUOUS" });
      return updated;
    },
    (effect, row) =>
      effect.pipe(
        Effect.tapCause(() =>
          nowIso.pipe(
            Effect.flatMap((now) =>
              fromStore(
                repository.transitionOutbox({
                  outboxId: row.id,
                  connectionId: row.connectionId,
                  expectedStatus: "approved",
                  status: "failed",
                  now,
                }),
              ),
            ),
            Effect.asVoid,
          ),
        ),
        Effect.mapError((error) => new Approvals.BotConnectionApprovalError({ code: error.code })),
      ),
  );
  const prepareOutbox = Effect.fn("BotConnectionBroker.prepareOutbox")(function* (
    row: BrokerOutboxRow,
  ): Effect.fn.Return<PreparedOutboxWrite | null, BotDriverError> {
    if (row.status !== "pending" && row.status !== "approved") return null;
    const request = Option.getOrUndefined(decodeRequest(row.requestArgs));
    if (!request) return null;
    const origin = Option.getOrUndefined(
      decodeCaller({ ...request.caller, runId: row.originRunId }),
    );
    if (!origin) return null;
    const ownerOption = yield* resolveOwner(origin, row).pipe(Effect.option);
    if (Option.isNone(ownerOption)) return null;
    const owner = ownerOption.value;
    if (
      owner.archived ||
      origin.subagent ||
      origin.isReadOnlyTurn ||
      owner.isReadOnlyTurn ||
      owner.runtimeMode === "read-only" ||
      (owner.kind === "bot-chat" && owner.isWelcomeTurn)
    ) {
      return null;
    }
    const connectionOption = yield* requireConnection(owner, row.connectionId).pipe(Effect.option);
    if (Option.isNone(connectionOption)) return null;
    const connection = connectionOption.value;
    const now = yield* Clock.currentTimeMillis;
    if (isRevoked(connection, now)) return null;
    const deliveryId = owner.kind === "bot-inbound" ? owner.deliveryId : null;
    const replyText = request.arguments.text ?? request.arguments.content ?? request.arguments.body;
    const reply =
      request.reply && owner.kind === "bot-inbound" && typeof replyText === "string"
        ? replyPlan(connection, owner, replyText)
        : null;
    if (request.reply && !reply) return null;
    if (
      connection.revision !== request.revision ||
      connection.secretRevision !== request.secretRevision ||
      row.deliveryId !== deliveryId
    ) {
      return null;
    }
    if (
      reply &&
      row.operation !== reply.operation &&
      (reply.alias === undefined || row.operation !== reply.alias)
    ) {
      return null;
    }
    const args = reply ? reply.args : structuredClone(request.arguments);
    if (reply && !Equal.equals(request.arguments, reply.args)) return null;
    const targets = reply
      ? [reply.destination.externalChannelId]
      : destinations(connection, row.operation, args);
    for (const destination of targets.length ? targets : [null]) {
      const decision = policy({
        owner,
        connection,
        operation: row.operation,
        destination,
        readOnly: false,
        ...(owner.kind === "bot-inbound" ? { bindingId: owner.bindingId } : {}),
        ...(reply ? { replyDestination: reply.destination } : {}),
      });
      if (decision.decision === "deny") return null;
      if (decision.decision === "ask-approval" && row.status !== "approved") return null;
    }
    const driver = deps.drivers.get(connection.driver);
    if (!driver || driver.id !== connection.driver || driver.kind !== connection.kind) return null;
    const resolvedSecrets = yield* deps.secrets.resolveAll(connection.secrets).pipe(
      Effect.mapError(
        () =>
          new BotDriverError({
            code: "CREDENTIAL_ERROR",
            message: "Credential unavailable.",
            retryable: true,
            cause: "[REDACTED]",
          }),
      ),
    );
    if (!(yield* Effect.isSuccess(revalidate(origin, owner, connection, row)))) return null;
    const values = new Set(Object.values(resolvedSecrets));
    const credentials: DriverCredentialHandle = {
      get: (slot) =>
        Effect.succeed(
          Object.hasOwn(resolvedSecrets, slot) ? (resolvedSecrets[slot] ?? null) : null,
        ),
      require: (slot) =>
        Object.hasOwn(resolvedSecrets, slot) && resolvedSecrets[slot] !== undefined
          ? Effect.succeed(resolvedSecrets[slot]!)
          : Effect.fail(
              new BotDriverError({
                code: "CREDENTIAL_ERROR",
                message: "Credential unavailable.",
                retryable: false,
              }),
            ),
      listConfiguredSlots: () => connection.secrets.flatMap(({ slot }) => (slot ? [slot] : [])),
      secretValues: () => Effect.succeed([...values]),
    };
    const http = safeHttp(deps, connection, () => true, values);
    return {
      driver,
      context: {
        agentId: connection.agentId,
        revision: connection.revision,
        secretRevision: connection.secretRevision,
        config: connection.config,
        credentials,
        http,
        arguments: args,
        allowedDestinations: connection.permissions.allowedDestinations,
      },
    };
  });

  const approvals = Approvals.makeBotConnectionApprovals({ repository, audit, executeApproved });
  return BotConnectionBroker.of({
    authorize,
    listConnections,
    searchOperations,
    describeOperation,
    revokeConnectionLeases,
    prepareOutbox,
    invokeOperation: Effect.fn("BotConnectionBroker.invokeOperation")((caller, input) =>
      execute(caller, { kind: "invokeOperation", input }),
    ),
    replyInbound: Effect.fn("BotConnectionBroker.replyInbound")((caller, input) =>
      execute(caller, { kind: "replyInbound", input }),
    ),
    approveAction: Effect.fn("BotConnectionBroker.approveAction")((input) =>
      approvals.approveAction(input).pipe(Effect.mapError(fromApproval)),
    ),
    rejectAction: Effect.fn("BotConnectionBroker.rejectAction")((input) =>
      approvals.rejectAction(input).pipe(Effect.mapError(fromApproval)),
    ),
  });
}
