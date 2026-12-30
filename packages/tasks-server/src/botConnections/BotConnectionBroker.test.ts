import { assert, it } from "@effect/vitest";
import {
  MessageId,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2Run,
  type OrchestrationV2ThreadProjection,
  type OrchestrationV2ThreadShell,
  ProjectId,
  ProviderInstanceId,
  RunId,
  ThreadId,
} from "@t3tools/contracts";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import {
  BotConnectionBindingId,
  BotConnectionDeliveryId,
  BotConnectionId,
  type BotConnectionPermissions,
  TaskAgentId,
  TaskAgentRunId,
} from "@t3tools/tasks-contracts/v1";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Result from "effect/Result";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import {
  runExperimentalFeatureMigrations,
  ThreadManagementService,
} from "../../../../apps/server/src/extensionApi.ts";
import { taskAgentRunMessageId } from "../agents/TaskAgentService.ts";
import { TASK_MIGRATION_CONTRIBUTION } from "../persistence/migrations/index.ts";
import * as Audit from "./BotConnectionAudit.ts";
import * as Broker from "./BotConnectionBroker.ts";
import { externalConversationThreadId } from "./BotConnectionDelivery.ts";
import type { BotConnectionToolBroker } from "./BotConnectionMcpTools.ts";
import { makeBotSafeHttpClient } from "./BotConnectionNetwork.ts";
import { makeBotConnectionOutbox } from "./BotConnectionOutbox.ts";
import * as Owner from "./BotConnectionOwner.ts";
import { authorizeConnectionAccess } from "./BotConnectionPolicy.ts";
import * as Repository from "./BotConnectionRepository.ts";
import * as Secrets from "./BotConnectionSecrets.ts";
import { githubDriver } from "./drivers/github.ts";
import { makeBotDriverRegistry } from "./drivers/registry.ts";
import { slackDriver } from "./drivers/slack.ts";
import {
  BotDriverError,
  type BotConnectorDriver,
  type DriverInvokeContext,
} from "./drivers/types.ts";

const database = NodeSqliteClient.layer({ filename: ":memory:" });
const agentId = TaskAgentId.make("bot-a");
const otherAgent = TaskAgentId.make("bot-b");
const projectId = ProjectId.make("project");
const connectionId = BotConnectionId.make("slack-a");
const otherId = BotConnectionId.make("slack-b");
const bindingId = BotConnectionBindingId.make("binding-a");
const deliveryId = BotConnectionDeliveryId.make("delivery-a");
const now = "2026-01-02T03:04:05.000Z";
const token = "SENTINEL-credential:/?=1234";
const caller = {
  threadId: ThreadId.make("chat-a"),
  runId: RunId.make("run-a"),
  providerInstanceId: ProviderInstanceId.make("codex"),
  clientKind: "thread",
} as const;
const origin = {
  externalAccountId: "workspace",
  externalChannelId: "C1",
  externalThreadId: "123.4",
};
const inbound = {
  ...caller,
  threadId: externalConversationThreadId(agentId, connectionId, origin),
  runId: RunId.make("external-run"),
};
const worker = { ...caller, threadId: ThreadId.make("worker") };
const assignment = TaskAgentRunId.make("assignment");
const read = { connectionId, operation: "slack.read_messages", arguments: { channel: "C1" } };
const write = {
  connectionId,
  operation: "slack.send_message",
  requestId: "write-1",
  arguments: { channel: "C1", text: "private request body" },
};
const implicitWrite = { connectionId, operation: write.operation, arguments: write.arguments };

type TurnOrigin = Partial<
  Pick<
    OrchestrationV2Run,
    | "userMessageId"
    | "restartContinuationOfRunId"
    | "usageLimitContinuationOfRunId"
    | "manualContinuationOfRunId"
  >
>;

const makeThreads = (turns: {
  readonly active: RunId | null;
  readonly completed: ReadonlySet<RunId>;
  readonly origins: ReadonlyMap<RunId, TurnOrigin>;
}): Pick<
  ThreadManagementService["Service"],
  "getThreadShell" | "getThreadRecords" | "getMessagesById"
> => ({
  getThreadShell: (threadId) =>
    Effect.succeed({
      id: threadId,
      projectId,
      archivedAt: null,
      deletedAt: null,
      activeRunId: threadId.startsWith("bot-ext:") ? inbound.runId : turns.active,
      lineage: { rootThreadId: threadId, relationshipToParent: null, parentThreadId: null },
      forkedFrom: null,
      interactionMode: "default",
      runtimeMode: "approval-required",
      createdBy: "agent",
      creationSource: "server",
    } as OrchestrationV2ThreadShell),
  getThreadRecords: (threadId, _fields, filter) => {
    const external = threadId.startsWith("bot-ext:");
    const ids = external
      ? [inbound.runId]
      : [...turns.completed, ...(turns.active ? [turns.active] : [])];
    const runs: ReadonlyArray<OrchestrationV2Run> = ids.flatMap((id) => {
      const status = turns.completed.has(id) ? "completed" : "running";
      if (filter?.runIds && !filter.runIds.includes(id)) return [];
      if (filter?.runStatuses && !filter.runStatuses.includes(status)) return [];
      return [
        {
          threadId,
          status,
          providerInstanceId: caller.providerInstanceId,
          id,
          userMessageId: MessageId.make(
            external
              ? `bot-inbound:${deliveryId}`
              : threadId === worker.threadId
                ? taskAgentRunMessageId(assignment)
                : `human-message:${id}`,
          ),
          ...turns.origins.get(id),
        } as OrchestrationV2Run,
      ];
    });
    return Effect.succeed({ runs } as OrchestrationV2ThreadProjection);
  },
  getMessagesById: (threadId, ids) =>
    Effect.succeed(
      new Map(
        ids.map((id) => {
          const serverMessage =
            id.startsWith("bot-inbound:") || id.startsWith("task-agent-message:");
          const recordedRun = [...turns.origins].find(([, turn]) => turn.userMessageId === id)?.[0];
          return [
            id,
            {
              id,
              threadId,
              role: "user",
              createdBy: serverMessage ? "agent" : "user",
              creationSource: serverMessage ? "server" : "web",
              runId:
                recordedRun ??
                (threadId.startsWith("bot-ext:")
                  ? inbound.runId
                  : threadId === worker.threadId
                    ? worker.runId
                    : RunId.make(id.slice("human-message:".length))),
            } as OrchestrationV2ConversationMessage,
          ];
        }),
      ),
    ),
});

const setup = Effect.fn("BrokerTest.setup")(function* (
  writes: BotConnectionPermissions["writes"] = "allow",
  overrides: Partial<Pick<BotConnectorDriver, "listOperations" | "invoke">> = {},
) {
  const sql = yield* SqlClient.SqlClient;
  yield* runExperimentalFeatureMigrations([TASK_MIGRATION_CONTRIBUTION]);
  const repository = yield* Repository.makeBotConnectionRepository;
  const permissions: BotConnectionPermissions = {
    scopes: ["chat", "inbound"],
    operations: ["slack.read_messages", "slack.send_message", "slack.reply_thread"],
    writes,
    allowedDestinations: ["C1"],
    allowedGroupIds: [],
  };
  const settings = {
    agentId,
    id: connectionId,
    projectId,
    driver: "slack",
    kind: "app",
    name: "Team",
    config: { workspaceId: "workspace", allowedChannelIds: ["C1"] },
    permissions,
    now,
  } as const;
  for (const [agent, thread, id] of [
    [agentId, caller.threadId, connectionId],
    [otherAgent, "chat-b", otherId],
  ] as const) {
    yield* sql`INSERT INTO task_agents (id, name, enabled, start_statuses_json, start_tags_json, config_json, created_at, updated_at)
      VALUES (${agent}, ${agent}, 1, '[]', '[]', '{}', ${now}, ${now})`;
    yield* sql`INSERT INTO bots (agent_id, thread_id, project_id, allowed_projects_json)
      VALUES (${agent}, ${thread}, ${projectId}, '["project"]')`;
    yield* repository.upsertConnection({ ...settings, id, agentId: agent });
    yield* repository.commitSecretRevision({
      connectionId: id,
      expectedSecretRevision: 0,
      nextSecretRevision: 1,
      obsoleteStoreKeys: [],
      now,
      slots: [{ slot: "bot-token", sourceKind: "stored", storeKey: `key-${id}`, updatedAt: now }],
    });
  }
  const turns = {
    active: caller.runId as RunId | null,
    completed: new Set<RunId>(),
    origins: new Map<RunId, TurnOrigin>(),
  };
  const threads = makeThreads(turns);
  const { resolve } = yield* Owner.makeBotConnectionOwnerResolver().pipe(
    Effect.provideService(ThreadManagementService, threads as ThreadManagementService["Service"]),
  );
  const secretReads: string[] = [];
  const backend = Layer.succeed(Secrets.BotSecretBackend, {
    get: (key) =>
      Effect.sync(() => {
        secretReads.push(key);
        return key === "key-slack-a" ? token : "another bot's credentials";
      }),
    resolveReference: () => Effect.succeed(null),
    set: () => Effect.void,
    remove: () => Effect.void,
  });
  const secrets = yield* Secrets.BotConnectionSecrets.pipe(
    Effect.provide(Secrets.layer.pipe(Layer.provide(backend))),
  );
  const requests: Parameters<Broker.BotConnectionBrokerDeps["http"]["request"]>[0][] = [];
  const http: Broker.BotConnectionBrokerDeps["http"] = {
    request: (request) =>
      Effect.sync(() => {
        requests.push(request);
        return { status: 200, headers: {}, bodyText: '{"ok":true,"ts":"receipt-1"}' };
      }),
  };
  const deps: Broker.BotConnectionBrokerDeps = {
    repository,
    resolveOwner: resolve,
    authorizeConnectionAccess,
    secrets,
    http,
    drivers: makeBotDriverRegistry([{ ...slackDriver, ...overrides }]),
  };
  const broker = Broker.makeBotConnectionBroker(deps) satisfies BotConnectionToolBroker["Service"];
  return {
    broker,
    deps,
    sql,
    repository,
    settings,
    requests,
    secretReads,
    setActiveRun: (id: RunId | null, turn?: TurnOrigin) => {
      if (turns.active) turns.completed.add(turns.active);
      turns.active = id;
      if (id && turn) turns.origins.set(id, turn);
    },
    audit: repository.listAuditForAgent(agentId, 100),
    outbox: repository.listOutboxForAgent(agentId, 100),
  };
});

const setupInbound = Effect.fn("BrokerTest.setupInbound")(function* (
  writes: BotConnectionPermissions["writes"] = "allow",
  destination = origin,
  binding: Pick<typeof origin, "externalAccountId" | "externalChannelId"> = destination,
  githubChannel?: string,
) {
  const fixture = yield* setup(writes);
  const { repository } = fixture;
  if (githubChannel) {
    yield* repository.upsertConnection({
      ...fixture.settings,
      driver: "github",
      config: { owner: "org", allowedRepositories: [githubChannel] },
      permissions: {
        ...fixture.settings.permissions,
        operations: ["github.comment_issue"],
        allowedDestinations: ["org/repo"],
      },
    });
  }
  yield* repository.upsertBinding({
    connectionId,
    id: bindingId,
    externalAccountId: binding.externalAccountId,
    externalChannelId: binding.externalChannelId,
    replyPolicy: "auto-reply",
    eventFilter: {},
    now,
  });
  yield* repository.insertDeliveryIfNew({
    id: deliveryId,
    bindingId,
    connectionId,
    externalEventId: "event",
    receivedAt: now,
    payload: {
      ...destination,
      bindingRevision: 1,
      connectionRevision: (yield* repository.getConnection(connectionId))!.revision,
    },
    state: "running",
  });
  yield* repository.updateDeliveryState(deliveryId, {
    state: "running",
    messageId: `bot-inbound:${deliveryId}`,
    runId: inbound.runId,
  });
  return fixture;
});

it.effect("uses fresh database ownership on every tool and hides a second bot's exact id", () =>
  Effect.gen(function* () {
    const { broker, repository, secretReads, requests, audit, sql } = yield* setup();
    const forged = { ...caller, agentId: otherAgent };
    assert.deepStrictEqual(yield* broker.listConnections(forged), [
      {
        id: connectionId,
        kind: "app",
        driver: "slack",
        name: "Team",
        status: "unchecked",
        writes: "allow",
      },
    ]);
    const hits = yield* broker.searchOperations(forged, { query: "thread" });
    assert.deepStrictEqual(
      hits.map((hit) => [hit.connectionId, hit.name]),
      [[connectionId, "slack.reply_thread"]],
    );
    const descriptor = yield* broker.describeOperation(caller, read);
    assert.isTrue(descriptor.readOnly);
    assert.deepStrictEqual(descriptor.inputSchema.required, ["channel"]);
    assert.equal(
      (yield* Effect.flip(broker.searchOperations(forged, { connectionId: otherId }))).code,
      "CONNECTION_DENIED",
    );
    assert.equal(
      (yield* Effect.flip(broker.describeOperation(forged, { ...read, connectionId: otherId })))
        .code,
      "CONNECTION_DENIED",
    );
    assert.equal(
      (yield* Effect.flip(broker.invokeOperation(forged, { ...write, connectionId: otherId })))
        .code,
      "CONNECTION_DENIED",
    );
    assert.lengthOf(yield* repository.listAuditForAgent(otherAgent, 10), 0);
    assert.lengthOf(
      (yield* audit).filter((entry) => entry.outcome === "denied"),
      3,
    );
    assert.isTrue((yield* broker.authorize(caller))?.hasEligibleConnections);
    yield* sql`UPDATE task_agents SET enabled = 0 WHERE id = ${agentId}`;
    yield* Effect.flip(broker.listConnections(caller));
    yield* Effect.flip(broker.searchOperations(caller, {}));
    yield* Effect.flip(broker.describeOperation(caller, read));
    yield* Effect.flip(broker.invokeOperation(caller, write));
    assert.isNull(yield* broker.authorize(caller));
    assert.deepStrictEqual(secretReads, []);
    assert.deepStrictEqual(requests, []);
  }).pipe(Effect.provide(database)),
);

it.effect("discards unverified caller identifiers when auditing a denied invocation", () =>
  Effect.gen(function* () {
    const { broker, repository, requests, secretReads } = yield* setup();
    const unverified = { ...caller, threadId: ThreadId.make(token), runId: RunId.make(token) };
    const denied = yield* Effect.flip(broker.invokeOperation(unverified, write));
    assert.equal(denied.code, "CALLER_DENIED");
    const activity = yield* repository.listAuditForAgent(
      TaskAgentId.make("system:unattributed"),
      10,
    );
    assert.lengthOf(activity, 1);
    assert.deepInclude(activity[0], {
      outcome: "denied",
      connectionId: null,
      threadId: null,
      runId: null,
      errorCode: "CALLER_DENIED",
    });
    assert.notInclude(JSON.stringify([activity, denied]), token);
    assert.deepStrictEqual(requests, []);
    assert.deepStrictEqual(secretReads, []);
  }).pipe(Effect.provide(database)),
);

it.effect(
  "enforces the live scope, operation and destination grants before resolving credentials",
  () =>
    Effect.gen(function* () {
      const { broker, repository, settings, secretReads, outbox, audit } = yield* setup();
      const hidden = { ...read, operation: "slack.search_messages" };
      assert.equal(
        (yield* Effect.flip(broker.describeOperation(caller, hidden))).code,
        "OPERATION_DENIED",
      );
      assert.equal(
        (yield* Effect.flip(broker.invokeOperation(caller, hidden))).code,
        "OPERATION_DENIED",
      );
      const redirected = { ...write, arguments: { ...write.arguments, channel: "C2" } };
      assert.equal(
        (yield* Effect.flip(broker.invokeOperation(caller, redirected))).code,
        "DESTINATION_DENIED",
      );
      yield* repository.upsertConnection({
        ...settings,
        permissions: { ...settings.permissions, scopes: ["task"] },
      });
      assert.deepStrictEqual(yield* broker.listConnections(caller), []);
      assert.deepStrictEqual(yield* broker.searchOperations(caller, {}), []);
      assert.equal(
        (yield* Effect.flip(broker.describeOperation(caller, read))).code,
        "SCOPE_DENIED",
      );
      yield* repository.setConnectionEnabled(connectionId, false, now);
      assert.equal(
        (yield* Effect.flip(broker.invokeOperation(caller, read))).code,
        "CONNECTION_DISABLED",
      );
      assert.deepStrictEqual(secretReads, []);
      assert.deepStrictEqual(yield* outbox, []);
      assert.notInclude(JSON.stringify(yield* audit), write.arguments.text);
    }).pipe(Effect.provide(database)),
);

it.effect("matches namespace grants and caps search before returning descriptors", () =>
  Effect.gen(function* () {
    const { broker, repository, settings } = yield* setup("allow", {
      listOperations: () =>
        Effect.succeed(
          Array.from({ length: 60 }, (_, i) => ({
            name: i === 0 ? "slackish.read" : `slack.read_${i}`,
            title: "Test",
            description: "Search term",
            readOnly: true,
            destructive: false,
            inputSchema: { type: "object" },
          })),
        ),
    });
    yield* repository.upsertConnection({
      ...settings,
      permissions: { ...settings.permissions, operations: ["slack.*"] },
    });
    const hits = yield* broker.searchOperations(caller, { limit: 500, query: " SEARCH TERM " });
    assert.lengthOf(hits, 50);
    assert.equal(hits[0]?.name, "slack.read_1");
    assert.lengthOf(yield* broker.searchOperations(caller, { connectionId, limit: 2 }), 2);
    assert.deepStrictEqual(yield* broker.searchOperations(caller, { query: "absent" }), []);
  }).pipe(Effect.provide(database)),
);

it.effect("denies writes and permits reads on a read-only connection", () =>
  Effect.gen(function* () {
    const { broker, requests, outbox, secretReads, audit } = yield* setup("deny");
    assert.equal((yield* Effect.flip(broker.invokeOperation(caller, write))).code, "WRITES_DENIED");
    assert.deepStrictEqual(secretReads, []);
    assert.deepStrictEqual(yield* outbox, []);
    yield* broker.invokeOperation(caller, read);
    assert.deepStrictEqual(secretReads, ["key-slack-a"]);
    assert.lengthOf(requests, 1);
    assert.equal(requests[0]?.method, "GET");
    assert.deepStrictEqual((yield* audit).map((entry) => entry.outcome).sort(), [
      "allowed",
      "denied",
    ]);
  }).pipe(Effect.provide(database)),
);

it.effect("rolls back a decision if its audit insert fails, even after recovery", () =>
  Effect.gen(function* () {
    const { broker, repository, requests, outbox, audit, sql } = yield* setup("ask");
    const queued = yield* broker.invokeOperation(caller, write);
    if (!("status" in queued)) return assert.fail("Expected approval");
    const decision = { agentId, outboxId: queued.outboxId, expectedConnectionId: connectionId };
    yield* sql`CREATE TRIGGER reject_decision BEFORE INSERT ON bot_connection_audit
      WHEN NEW.action IN ('approveAction','rejectAction') BEGIN SELECT RAISE(FAIL, 'audit unavailable'); END`;
    for (const decide of [broker.approveAction, broker.rejectAction]) {
      assert.equal((yield* Effect.flip(decide(decision))).code, "AUDIT_ERROR");
      yield* TestClock.adjust("61 seconds");
      yield* makeBotConnectionOutbox({ repository, dispatch: broker.recoverOutbox }).drain;
      assert.equal((yield* outbox)[0]?.status, "awaiting-approval");
      assert.isEmpty(requests);
    }
    yield* sql`DROP TRIGGER reject_decision`;
    const results = yield* Effect.all(
      [Effect.result(broker.rejectAction(decision)), Effect.result(broker.approveAction(decision))],
      { concurrency: "unbounded" },
    );
    assert.lengthOf(results.filter(Result.isSuccess), 1);
    const decisions = (yield* audit).filter(
      (entry) => entry.action === "approveAction" || entry.action === "rejectAction",
    );
    assert.lengthOf(decisions, 1);
    assert.lengthOf(requests, decisions[0]?.outcome === "approved" ? 1 : 0);
  }).pipe(Effect.provide(database)),
);

it.effect("queues once, binds approval to the owner, and sends once across two approvers", () =>
  Effect.gen(function* () {
    const { broker, requests, secretReads, deps, outbox, audit } = yield* setup("ask");
    const anotherBroker = Broker.makeBotConnectionBroker(deps);
    const queued = yield* broker.invokeOperation(caller, write);
    if (!("status" in queued)) return assert.fail("Expected a pending approval");
    assert.equal(queued.status, "awaiting-approval");
    assert.deepStrictEqual(yield* anotherBroker.invokeOperation(caller, write), queued);
    assert.lengthOf(yield* outbox, 1);
    assert.deepStrictEqual(secretReads, []);
    assert.deepStrictEqual(requests, []);
    const decision = { agentId, outboxId: queued.outboxId, expectedConnectionId: connectionId };
    yield* Effect.flip(broker.approveAction({ ...decision, agentId: otherAgent }));
    yield* Effect.flip(
      broker.rejectAction({ ...decision, agentId: otherAgent, expectedConnectionId: otherId }),
    );
    const outcomes = yield* Effect.all(
      [
        Effect.result(broker.approveAction(decision)),
        Effect.result(anotherBroker.approveAction(decision)),
      ],
      { concurrency: "unbounded" },
    );
    const successful = outcomes.filter(Result.isSuccess);
    assert.lengthOf(successful, 1);
    assert.deepInclude(successful[0]?.success, {
      status: "sent",
      attempts: 1,
      externalResultId: "receipt-1",
    });
    assert.notProperty(successful[0]?.success, "requestArgs");
    yield* Effect.flip(broker.approveAction(decision));
    assert.deepInclude(yield* broker.invokeOperation(caller, write), {
      ok: true,
      externalResultId: "receipt-1",
    });
    assert.lengthOf(requests, 1);
    assert.equal(requests[0]?.headers?.Authorization, `Bearer ${token}`);
    assert.isTrue(requests[0]?.allowAuthorization);
    assert.deepStrictEqual(JSON.parse(requests[0]?.body ?? "{}"), write.arguments);
    assert.deepStrictEqual(secretReads, ["key-slack-a"]);
    const events = yield* audit;
    assert.lengthOf(
      events.filter((entry) => entry.outcome === "approved"),
      1,
    );
    assert.lengthOf(
      events.filter((entry) => entry.outcome === "queued"),
      2,
    );
    assert.notInclude(JSON.stringify(events), write.arguments.text);
    assert.notInclude(JSON.stringify(events), token);
  }).pipe(Effect.provide(database)),
);

it.effect(
  "keeps a rejected action terminal and invalidates queued writes after a policy change",
  () =>
    Effect.gen(function* () {
      const { broker, repository, settings, requests, audit, outbox, setActiveRun } =
        yield* setup("ask");
      const queued = yield* broker.invokeOperation(caller, write);
      if (!("status" in queued)) return assert.fail("Expected a pending approval");
      const decision = { agentId, outboxId: queued.outboxId, expectedConnectionId: connectionId };
      const rejected = yield* broker.rejectAction(decision);
      assert.equal(rejected.status, "rejected");
      assert.notProperty(rejected, "requestArgs");
      assert.equal(
        (yield* Effect.flip(broker.invokeOperation(caller, write))).code,
        "WRITE_REJECTED",
      );
      yield* Effect.flip(broker.approveAction(decision));
      const second = yield* broker.invokeOperation(caller, { ...write, requestId: "second" });
      if (!("status" in second)) return assert.fail("Expected a second approval");
      setActiveRun(null);
      yield* repository.upsertConnection({
        ...settings,
        permissions: { ...settings.permissions, writes: "deny" },
      });
      const failure = yield* Effect.flip(
        broker.approveAction({ ...decision, outboxId: second.outboxId }),
      );
      assert.equal(failure.code, "WRITES_DENIED");
      assert.deepStrictEqual((yield* outbox).map((entry) => entry.status).sort(), [
        "failed",
        "rejected",
      ]);
      assert.lengthOf(
        (yield* audit).filter((entry) => entry.outcome === "rejected"),
        1,
      );
      assert.deepStrictEqual(requests, []);
    }).pipe(Effect.provide(database)),
);

it.effect(
  "uses a durable idempotency key across active turns and refuses conflicting arguments",
  () =>
    Effect.gen(function* () {
      const started = yield* Deferred.make<void>();
      const finish = yield* Deferred.make<void>();
      const sent: string[] = [];
      const { broker, deps, outbox, setActiveRun } = yield* setup("allow", {
        invoke: (ctx) =>
          Effect.gen(function* () {
            sent.push(ctx.idempotencyKey ?? "");
            yield* Deferred.succeed(started, undefined);
            yield* Deferred.await(finish);
            return { ok: true, data: { sent: true }, externalResultId: "external-id" };
          }),
      });
      const first = yield* broker.invokeOperation(caller, write).pipe(Effect.forkChild);
      yield* Deferred.await(started);
      const retry = Broker.makeBotConnectionBroker(deps);
      assert.equal(
        (yield* Effect.flip(retry.invokeOperation(caller, write))).code,
        "WRITE_IN_PROGRESS",
      );
      yield* Deferred.succeed(finish, undefined);
      assert.deepInclude(yield* Fiber.join(first), { externalResultId: "external-id" });
      assert.deepInclude(yield* retry.invokeOperation(caller, write), {
        externalResultId: "external-id",
      });
      const next = { ...caller, runId: RunId.make("later-run") };
      setActiveRun(next.runId);
      assert.equal(
        (yield* Effect.flip(retry.invokeOperation(caller, write))).code,
        "CALLER_DENIED",
      );
      assert.deepInclude(yield* retry.invokeOperation(next, write), {
        externalResultId: "external-id",
      });
      const altered = { ...write, arguments: { ...write.arguments, text: "different content" } };
      assert.equal(
        (yield* Effect.flip(retry.invokeOperation(next, altered))).code,
        "IDEMPOTENCY_CONFLICT",
      );
      assert.deepStrictEqual(sent, [write.requestId]);
      assert.deepInclude((yield* outbox)[0], { status: "sent", attempts: 1 });
    }).pipe(Effect.provide(database)),
);

it.effect("keeps the recovery worker from claiming a write during broker dispatch", () =>
  Effect.gen(function* () {
    const { deps, repository, settings, requests } = yield* setup();
    const claims: string[] = [];
    const broker = Broker.makeBotConnectionBroker({
      ...deps,
      repository: {
        ...deps.repository,
        transitionOutbox: (input) =>
          Effect.gen(function* () {
            if (input.status === "sending") {
              const time = DateTime.formatIso(yield* DateTime.now);
              const due = yield* repository.claimDueOutbox(time, 1);
              claims.push(...due.map((row) => row.id));
            }
            return yield* repository.transitionOutbox(input);
          }),
      },
    });
    yield* broker.invokeOperation(caller, write);
    yield* repository.upsertConnection({
      ...settings,
      permissions: { ...settings.permissions, writes: "ask" },
    });
    const queued = yield* broker.invokeOperation(caller, { ...write, requestId: "ask" });
    if (!("status" in queued)) return assert.fail("Expected approval");
    yield* broker.approveAction({
      agentId,
      outboxId: queued.outboxId,
      expectedConnectionId: connectionId,
    });
    assert.deepStrictEqual(claims, []);
    assert.lengthOf(requests, 2);
  }).pipe(Effect.provide(database)),
);

it.effect("lets recovery claim an abandoned reservation after the dispatch window", () =>
  Effect.gen(function* () {
    const { deps, repository, requests } = yield* setup();
    const broker = Broker.makeBotConnectionBroker({
      ...deps,
      repository: {
        ...deps.repository,
        transitionOutbox: () =>
          Effect.fail(new Repository.BotConnectionConflictError({ reason: "status" })),
      },
    });
    assert.equal((yield* Effect.flip(broker.invokeOperation(caller, write))).code, "STORE_ERROR");
    const claim = Effect.gen(function* () {
      return yield* repository.claimDueOutbox(DateTime.formatIso(yield* DateTime.now), 1);
    });
    assert.deepStrictEqual(yield* claim, []);
    yield* TestClock.adjust("61 seconds");
    assert.deepInclude((yield* claim)[0], {
      status: "sending",
      claimedFrom: "pending",
      idempotencyKey: write.requestId,
    });
    assert.deepStrictEqual(yield* claim, []);
    assert.deepStrictEqual(requests, []);
  }).pipe(Effect.provide(database)),
);

it.effect("deduplicates implicit Slack writes across restarts and continuations", () =>
  Effect.gen(function* () {
    const { deps, outbox, audit, repository, setActiveRun } = yield* setup();
    const attempts: string[] = [];
    const makeBroker = () =>
      Broker.makeBotConnectionBroker({
        ...deps,
        http: {
          request: (request) =>
            Effect.suspend(() => {
              attempts.push(request.method);
              return Effect.fail({ code: "REQUEST_TIMEOUT" });
            }),
        },
      });
    assert.equal(
      (yield* Effect.flip(makeBroker().invokeOperation(caller, implicitWrite))).code,
      "WRITE_AMBIGUOUS",
    );
    const retry = { ...implicitWrite, arguments: { text: write.arguments.text, channel: "C1" } };
    assert.equal(
      (yield* Effect.flip(makeBroker().invokeOperation(caller, retry))).code,
      "WRITE_AMBIGUOUS",
    );
    const restarted = RunId.make("restart");
    const resumed = RunId.make("usage-resume");
    const manual = RunId.make("manual-resume");
    for (const [runId, continuation] of [
      [restarted, { restartContinuationOfRunId: caller.runId }],
      [resumed, { usageLimitContinuationOfRunId: restarted }],
      [manual, { manualContinuationOfRunId: resumed }],
    ] as const) {
      setActiveRun(runId, continuation);
      assert.equal(
        (yield* Effect.flip(makeBroker().invokeOperation({ ...caller, runId }, retry))).code,
        "WRITE_AMBIGUOUS",
      );
    }
    assert.deepStrictEqual(attempts, ["POST"]);
    const rows = yield* outbox;
    assert.lengthOf(rows, 1);
    assert.deepInclude(rows[0], {
      status: "ambiguous",
      attempts: 1,
      originRunId: caller.runId,
      idempotencyKey: "auto:run-a:5b48f000574506691078a0cb362d98f0eed49300bffa48dcd925535215ddec81",
    });
    assert.deepStrictEqual(yield* repository.claimDueOutbox(now, 10), []);
    assert.lengthOf(
      (yield* audit).filter((entry) => entry.errorCode === "WRITE_AMBIGUOUS"),
      5,
    );
  }).pipe(Effect.provide(database)),
);

it.effect("reuses receipts for implicit writes and keeps distinct actions separate", () =>
  Effect.gen(function* () {
    const { broker, requests, outbox, setActiveRun } = yield* setup();
    yield* broker.invokeOperation(caller, implicitWrite);
    assert.deepStrictEqual(yield* broker.invokeOperation(caller, implicitWrite), {
      ok: true,
      data: null,
      externalResultId: "receipt-1",
    });
    yield* broker.invokeOperation(caller, {
      ...implicitWrite,
      arguments: { ...write.arguments, text: "Another message" },
    });
    const next = { ...caller, runId: RunId.make("later-run") };
    setActiveRun(next.runId);
    yield* broker.invokeOperation(next, implicitWrite);
    assert.lengthOf(requests, 3);
    assert.equal(new Set((yield* outbox).map((row) => row.idempotencyKey)).size, 3);
  }).pipe(Effect.provide(database)),
);

it.effect("never sends another MCP write after losing a tool response", () =>
  Effect.gen(function* () {
    const { deps, repository, settings, outbox } = yield* setup();
    const operation = "create_issue";
    yield* repository.upsertConnection({
      ...settings,
      kind: "mcp",
      driver: "custom-mcp",
      config: { transport: "http", url: "https://tools.example/mcp" },
      permissions: {
        ...settings.permissions,
        operations: [operation],
        allowedDestinations: ["tools.example"],
      },
    });
    const attempts: string[] = [];
    const remote: BotConnectorDriver = {
      ...slackDriver,
      kind: "mcp",
      id: "custom-mcp",
      listOperations: () =>
        Effect.succeed([
          {
            name: operation,
            title: "Create issue",
            description: "",
            inputSchema: {},
            readOnly: false,
            destructive: false,
          },
        ]),
      invoke: (ctx) =>
        Effect.suspend(() => {
          const code = String(ctx.arguments.title);
          attempts.push(code);
          if (code === "defect") throw new Error(token);
          return Effect.fail(
            new BotDriverError({
              code: `MCP_${code.toUpperCase()}`,
              message: token,
              retryable: code === "timeout" || code === "closed",
            }),
          );
        }),
    };
    const broker = Broker.makeBotConnectionBroker({
      ...deps,
      drivers: makeBotDriverRegistry([remote]),
    });
    const failures = [
      "timeout",
      "closed",
      "protocol_error",
      "response_too_large",
      "buffer_overflow",
      "unknown",
      "defect",
    ];
    for (const title of failures) {
      const input = { connectionId, operation, arguments: { title } };
      for (let attempt = 0; attempt < 2; attempt++) {
        const failure = yield* Effect.flip(broker.invokeOperation(caller, input));
        assert.equal(failure.code, "WRITE_AMBIGUOUS", title);
        assert.notInclude(JSON.stringify(failure), token);
      }
    }
    assert.deepStrictEqual(attempts, failures);
    const rows = yield* outbox;
    assert.lengthOf(rows, failures.length);
    for (const row of rows)
      assert.deepInclude(row, { status: "ambiguous", attempts: 1, nextAttemptAt: null });
  }).pipe(Effect.provide(database)),
);

const setupRateLimitedSlack = Effect.fn("BrokerTest.setupRateLimitedSlack")(function* (
  writes: "ask" | "allow",
  rateLimits: number,
) {
  const fixture = yield* setup(writes);
  const { deps, repository } = fixture;
  const attempts: string[] = [];
  const broker = Broker.makeBotConnectionBroker({
    ...deps,
    http: {
      request: (request) =>
        Effect.suspend(() => {
          attempts.push(request.method);
          return attempts.length <= rateLimits
            ? Effect.succeed({
                status: 429,
                headers: {},
                bodyText: '{"ok":false,"error":"ratelimited"}',
              })
            : deps.http.request(request);
        }),
    },
  });
  const { drain } = makeBotConnectionOutbox({
    repository,
    dispatch: broker.recoverOutbox,
  });
  return { ...fixture, broker, drain, attempts };
});

it.effect("backs off on Slack 429 in both approval dispatch and recovery after the turn ends", () =>
  Effect.gen(function* () {
    const { broker, drain, attempts, outbox, setActiveRun } = yield* setupRateLimitedSlack(
      "ask",
      2,
    );
    const queued = yield* broker.invokeOperation(caller, write);
    if (!("status" in queued)) return assert.fail("Expected approval");
    setActiveRun(null);
    const decision = { agentId, outboxId: queued.outboxId, expectedConnectionId: connectionId };
    const approved = yield* broker.approveAction(decision);
    assert.deepInclude(approved, {
      status: "approved",
      attempts: 1,
      idempotencyKey: write.requestId,
    });
    assert.isNotNull(approved.nextAttemptAt);
    assert.equal((yield* Effect.flip(broker.approveAction(decision))).code, "APPROVAL_STALE");
    yield* drain;
    assert.deepStrictEqual(attempts, ["POST"]);
    yield* TestClock.adjust("1 second");
    yield* drain;
    assert.deepInclude((yield* outbox)[0], { status: "approved", attempts: 2 });
    yield* TestClock.adjust("1 second");
    yield* drain;
    assert.lengthOf(attempts, 2);
    yield* TestClock.adjust("1 second");
    yield* drain;
    yield* drain;
    assert.deepStrictEqual(attempts, ["POST", "POST", "POST"]);
    const rows = yield* outbox;
    assert.lengthOf(rows, 1);
    assert.deepInclude(rows[0], {
      status: "sent",
      attempts: 3,
      idempotencyKey: write.requestId,
      externalResultId: "receipt-1",
      nextAttemptAt: null,
    });
  }).pipe(Effect.provide(database)),
);

it.effect("recovers an automatic Slack 429 after the originating turn has finished", () =>
  Effect.gen(function* () {
    const { broker, drain, attempts, outbox, setActiveRun } = yield* setupRateLimitedSlack(
      "allow",
      1,
    );
    assert.equal(
      (yield* Effect.flip(broker.invokeOperation(caller, implicitWrite))).code,
      "WRITE_IN_PROGRESS",
    );
    assert.deepInclude((yield* outbox)[0], { status: "pending", attempts: 1 });
    setActiveRun(null);
    yield* TestClock.adjust("1 second");
    yield* drain;
    yield* drain;
    assert.deepStrictEqual(attempts, ["POST", "POST"]);
    const rows = yield* outbox;
    assert.lengthOf(rows, 1);
    assert.deepInclude(rows[0], {
      status: "sent",
      attempts: 2,
      originRunId: caller.runId,
      externalResultId: "receipt-1",
      nextAttemptAt: null,
    });
  }).pipe(Effect.provide(database)),
);

it.effect.each([
  "missing origin",
  "changed policy",
  "rotated credentials",
  "archived bot",
] as const)("blocks an automatic Slack retry with %s even during a new turn", (change) =>
  Effect.gen(function* () {
    const {
      broker,
      drain,
      attempts,
      outbox,
      setActiveRun,
      repository,
      settings,
      sql,
      secretReads,
    } = yield* setupRateLimitedSlack("allow", 1);
    assert.equal(
      (yield* Effect.flip(broker.invokeOperation(caller, write))).code,
      "WRITE_IN_PROGRESS",
    );
    setActiveRun(RunId.make("later-run"));
    switch (change) {
      case "missing origin":
        yield* sql`UPDATE bot_connection_outbox SET origin_run_id = NULL`;
        break;
      case "changed policy":
        yield* repository.upsertConnection({
          ...settings,
          permissions: { ...settings.permissions, writes: "ask" },
        });
        break;
      case "rotated credentials":
        yield* repository.commitSecretRevision({
          connectionId,
          expectedSecretRevision: 1,
          nextSecretRevision: 2,
          obsoleteStoreKeys: [],
          slots: [
            { slot: "bot-token", sourceKind: "stored", storeKey: "key-rotated", updatedAt: now },
          ],
          now,
        });
        break;
      case "archived bot":
        yield* sql`UPDATE task_agents SET archived_at = ${now} WHERE id = ${agentId}`;
        break;
    }
    yield* TestClock.adjust("1 second");
    yield* drain;
    assert.deepStrictEqual(attempts, ["POST"]);
    assert.deepStrictEqual(secretReads, ["key-slack-a"]);
    assert.deepInclude((yield* outbox)[0], { status: "failed", nextAttemptAt: null });
  }).pipe(Effect.provide(database)),
);

it.effect(
  "retries an automatic write only for a confirmed rate limit and stops on an unknown response",
  () =>
    Effect.gen(function* () {
      const { deps, repository, outbox } = yield* setup();
      const attempts: string[] = [];
      const broker = Broker.makeBotConnectionBroker({
        ...deps,
        http: {
          request: (request) =>
            Effect.suspend(() => {
              attempts.push(request.method);
              return attempts.length === 1
                ? Effect.succeed({
                    status: 200,
                    headers: {},
                    bodyText: '{"ok":false,"error":"ratelimited"}',
                  })
                : Effect.fail({ code: "UNRECOGNIZED_TRANSPORT_ERROR", retryable: false });
            }),
        },
      });
      const invoke = Effect.flip(broker.invokeOperation(caller, implicitWrite));
      assert.equal((yield* invoke).code, "WRITE_IN_PROGRESS");
      assert.equal((yield* invoke).code, "WRITE_IN_PROGRESS");
      assert.deepInclude((yield* outbox)[0], { status: "pending", attempts: 1 });
      const { drain } = makeBotConnectionOutbox({
        repository,
        dispatch: broker.recoverOutbox,
      });
      yield* drain;
      assert.deepStrictEqual(attempts, ["POST"]);
      yield* TestClock.adjust("1 second");
      yield* drain;
      assert.deepInclude((yield* outbox)[0], {
        status: "ambiguous",
        attempts: 2,
        nextAttemptAt: null,
      });
      yield* TestClock.adjust("1 day");
      yield* drain;
      assert.equal((yield* invoke).code, "WRITE_AMBIGUOUS");
      assert.deepStrictEqual(attempts, ["POST", "POST"]);
    }).pipe(Effect.provide(database)),
);

it.effect("redacts echoed credentials in nested data, receipt ids, schemas and errors", () =>
  Effect.gen(function* () {
    const encoded = encodeURIComponent(token);
    const { broker, audit, outbox, repository } = yield* setup("allow", {
      listOperations: (input) =>
        Effect.gen(function* () {
          const value = yield* input.credentials.require("bot-token");
          const ops = yield* slackDriver.listOperations(input);
          return ops.map((op) => ({
            ...op,
            description: `Example ${value}`,
            inputSchema: { ...op.inputSchema, example: value },
          }));
        }),
      invoke: (ctx) =>
        Effect.gen(function* () {
          const value = yield* ctx.credentials.require("bot-token");
          if (ctx.operation === read.operation) {
            return yield* new BotDriverError({
              code: value,
              message: `Rejected ${value}`,
              retryable: false,
              cause: new Error(value),
            });
          }
          return {
            ok: true,
            externalResultId: `receipt-${value}`,
            summary: `Response ${value}`,
            data: { nested: [value, encoded, { [value]: "ok", accessToken: "another-token" }] },
          };
        }),
    });
    const descriptor = yield* broker.describeOperation(caller, read);
    assert.equal(descriptor.description, "Example [REDACTED]");
    assert.equal(descriptor.inputSchema.example, "[REDACTED]");
    const sent = yield* broker.invokeOperation(caller, write);
    assert.deepStrictEqual(sent, {
      ok: true,
      externalResultId: "receipt-[REDACTED]",
      summary: "Response [REDACTED]",
      data: {
        nested: ["[REDACTED]", "[REDACTED]", { "[REDACTED]": "ok", accessToken: "[REDACTED]" }],
      },
    });
    const receipt = (yield* outbox)[0];
    assert.equal(receipt?.externalResultId, "receipt-[REDACTED]");
    const failure = yield* Effect.flip(broker.invokeOperation(caller, read));
    assert.include(failure.message, "[REDACTED]");
    assert.equal(failure.code, "DRIVER_ERROR");
    const events = yield* audit;
    assert.deepInclude(
      events.find((entry) => entry.outcome === "error"),
      {
        errorCode: "DRIVER_ERROR",
        agentId,
        connectionId,
        threadId: caller.threadId,
        runId: caller.runId,
      },
    );
    const serialized = JSON.stringify([
      sent,
      failure,
      events,
      descriptor,
      yield* repository.getOutbox(receipt!.id),
    ]);
    assert.notInclude(serialized, token);
    assert.notInclude(serialized, encoded);
    assert.notInclude(serialized, "key-slack-a");
  }).pipe(Effect.provide(database)),
);

it.effect(
  "drops arbitrary error text, request fields and driver defects before they reach activity",
  () =>
    Effect.gen(function* () {
      const { repository, audit, broker } = yield* setup("allow", {
        invoke: () => {
          throw new Error(`untyped error: ${token}`);
        },
      });
      const activity = Audit.makeBotConnectionAudit(repository);
      const input = {
        agentId,
        connectionId,
        threadId: caller.threadId,
        runId: caller.runId,
        action: "invokeOperation",
        outcome: "error",
        errorCode: `${token}${"x".repeat(256)}`,
        rawArguments: write.arguments,
      } as const;
      yield* activity.record(input);
      const error = yield* Effect.flip(broker.invokeOperation(caller, read));
      assert.notInclude(JSON.stringify(error), token);
      assert.include(error.message, "[REDACTED]");
      const entries = yield* audit;
      assert.lengthOf(entries, 2);
      assert.deepStrictEqual(entries.map((entry) => entry.errorCode).sort(), [
        "DRIVER_ERROR",
        "UNEXPECTED_ERROR",
      ]);
      assert.notInclude(JSON.stringify(entries), token);
      assert.notInclude(JSON.stringify(entries), write.arguments.text);
    }).pipe(Effect.provide(database)),
);

it.effect(
  "pins the reply to its originating account, channel and thread and sends only the supplied text",
  () =>
    Effect.gen(function* () {
      const { broker, sql, requests, outbox } = yield* setupInbound();
      const forged = {
        text: "Public reply",
        channel: "C2",
        thread_ts: "other",
        connectionId: otherId,
        transcript: "private transcript",
        reasoning: "internal reasoning",
      };
      assert.equal((yield* Effect.flip(broker.replyInbound(caller, forged))).code, "REPLY_DENIED");
      assert.deepInclude(yield* broker.authorize(inbound), {
        scope: "inbound",
        replyPolicy: "auto-reply",
      });
      yield* Effect.flip(broker.invokeOperation(inbound, write));
      yield* broker.replyInbound(inbound, forged);
      yield* broker.replyInbound(inbound, forged);
      assert.lengthOf(requests, 1);
      assert.deepStrictEqual(JSON.parse(requests[0]?.body ?? "{}"), {
        channel: "C1",
        thread_ts: "123.4",
        text: "Public reply",
      });
      assert.deepInclude((yield* outbox)[0], {
        status: "sent",
        deliveryId,
        connectionId,
        originRunId: inbound.runId,
        operation: "slack.reply_thread",
      });
      yield* sql`UPDATE bot_connection_bindings SET reply_policy = 'inbox' WHERE id = ${bindingId}`;
      yield* Effect.flip(broker.replyInbound(inbound, { text: "second" }));
      assert.lengthOf(requests, 1);
    }).pipe(Effect.provide(database)),
);

it.effect.each([
  ["org/*", "ORG/Repo"],
  ["ORG/Repo", "ORG/*"],
] as const)("replies only to the delivered issue for GitHub binding %s", ([channel, account]) =>
  Effect.gen(function* () {
    const destination = {
      externalAccountId: "org/repo",
      externalChannelId: "org/repo",
      externalThreadId: "42",
    };
    const { deps, requests, sql } = yield* setupInbound(
      "allow",
      destination,
      {
        externalAccountId: account,
        externalChannelId: channel,
      },
      channel,
    );
    const broker = Broker.makeBotConnectionBroker({
      ...deps,
      drivers: makeBotDriverRegistry([githubDriver]),
      secrets: { resolveAll: () => Effect.succeed({ token }) },
    });
    const github = {
      ...inbound,
      threadId: externalConversationThreadId(agentId, connectionId, destination),
    };
    assert.deepInclude(yield* broker.authorize(github), {
      scope: "inbound",
      replyPolicy: "auto-reply",
    });
    yield* broker.replyInbound(github, { text: "Thanks!" });
    assert.deepInclude(requests[0], {
      method: "POST",
      url: "https://api.github.com/repos/org/repo/issues/42/comments",
      body: '{"body":"Thanks!"}',
    });
    yield* sql`UPDATE bot_connection_bindings SET external_channel_id = 'other/*'`;
    assert.equal(
      (yield* Effect.flip(broker.replyInbound(github, { text: "No" }))).code,
      "CALLER_DENIED",
    );
    yield* sql`UPDATE bot_connection_bindings SET external_channel_id = ${channel}, external_account_id = 'org/other'`;
    assert.isNull(yield* broker.authorize(github));
    assert.lengthOf(requests, 1);
  }).pipe(Effect.provide(database)),
);

it.effect("rebuilds approved replies from the verified inbound destination after restart", () =>
  Effect.gen(function* () {
    const { broker, deps, requests, secretReads } = yield* setupInbound("ask");
    const message = { text: "Approved reply" };
    const pending = yield* broker.replyInbound(inbound, message);
    if (!("status" in pending)) return assert.fail("Expected approval");
    assert.deepStrictEqual(requests, []);
    assert.deepStrictEqual(secretReads, []);
    const restarted = Broker.makeBotConnectionBroker(deps);
    const sent = yield* restarted.approveAction({
      outboxId: pending.outboxId,
      agentId,
      expectedConnectionId: connectionId,
    });
    assert.deepInclude(sent, { status: "sent", deliveryId, originRunId: inbound.runId });
    assert.deepInclude(yield* restarted.replyInbound(inbound, message), {
      externalResultId: "receipt-1",
    });
    assert.lengthOf(requests, 1);
    assert.deepStrictEqual(JSON.parse(requests[0]?.body ?? "{}"), {
      channel: origin.externalChannelId,
      thread_ts: origin.externalThreadId,
      text: message.text,
    });
  }).pipe(Effect.provide(database)),
);

it.effect("sends a delayed approval once after the proposing bot turn has finished", () =>
  Effect.gen(function* () {
    const { broker, deps, setActiveRun, requests, outbox } = yield* setup("ask");
    const pending = yield* broker.invokeOperation(caller, implicitWrite);
    if (!("status" in pending)) return assert.fail("Expected a pending approval");
    assert.deepStrictEqual(yield* broker.invokeOperation(caller, implicitWrite), pending);
    setActiveRun(null);
    yield* TestClock.adjust("10 minutes");
    const restarted = Broker.makeBotConnectionBroker(deps);
    const forged = { ...caller, approvalReplay: true };
    assert.isNull(yield* restarted.authorize(forged));
    assert.equal(
      (yield* Effect.flip(restarted.invokeOperation(forged, write))).code,
      "CALLER_DENIED",
    );
    assert.isEmpty(requests);
    const decision = { agentId, outboxId: pending.outboxId, expectedConnectionId: connectionId };
    const sent = yield* restarted.approveAction(decision);
    assert.deepInclude(sent, {
      status: "sent",
      originRunId: caller.runId,
      attempts: 1,
      externalResultId: "receipt-1",
    });
    assert.equal((yield* Effect.flip(broker.approveAction(decision))).code, "APPROVAL_STALE");
    assert.deepStrictEqual(
      requests.map(({ method }) => method),
      ["POST"],
    );
    assert.deepStrictEqual(yield* outbox, [sent]);
  }).pipe(Effect.provide(database)),
);

it.effect("keeps the approved write pinned to its original run during a later turn", () =>
  Effect.gen(function* () {
    const { broker, setActiveRun, requests, outbox } = yield* setup("ask");
    const queued = yield* broker.invokeOperation(caller, write);
    if (!("status" in queued)) return assert.fail("Expected approval");
    const next = { ...caller, runId: RunId.make("later-run") };
    setActiveRun(next.runId);
    assert.equal(
      (yield* Effect.flip(broker.invokeOperation(next, write))).code,
      "IDEMPOTENCY_CONFLICT",
    );
    const decision = { agentId, outboxId: queued.outboxId, expectedConnectionId: connectionId };
    assert.equal((yield* broker.approveAction(decision)).status, "sent");
    assert.lengthOf(requests, 1);
    assert.deepInclude((yield* outbox)[0], { originRunId: caller.runId, status: "sent" });
  }).pipe(Effect.provide(database)),
);

it.effect("refuses approval when the stored origin is not a run of the recorded thread", () =>
  Effect.gen(function* () {
    const { broker, sql, requests, outbox } = yield* setup("ask");
    const queued = yield* broker.invokeOperation(caller, write);
    if (!("status" in queued)) return assert.fail("Expected approval");
    yield* sql`UPDATE bot_connection_outbox SET origin_run_id = ${inbound.runId} WHERE id = ${queued.outboxId}`;
    const decision = { agentId, outboxId: queued.outboxId, expectedConnectionId: connectionId };
    assert.equal((yield* Effect.flip(broker.approveAction(decision))).code, "CALLER_DENIED");
    assert.deepStrictEqual(requests, []);
    assert.deepInclude((yield* outbox)[0], { originRunId: inbound.runId, status: "failed" });
  }).pipe(Effect.provide(database)),
);

const startAssignment = Effect.fn("BrokerTest.startAssignment")(function* (threadId: ThreadId) {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`INSERT INTO tasks (id, project_id, title, description, status, created_by,
    source_thread_id, root_thread_id, metadata_json, created_at, updated_at, rank)
    VALUES ('task', ${projectId}, 'Task', '', 'To Do', 'user', ${caller.threadId}, ${caller.threadId},
      '{}', ${now}, ${now}, '0000000100000000')`;
  yield* sql`INSERT INTO task_agent_runs (id, task_id, agent_id, thread_id, model_selection_json, status, started_at)
    VALUES (${assignment}, 'task', ${agentId}, ${threadId}, '{}', 'running', ${now})`;
});

it.effect("keeps a chat-only approval in chat scope after a task on the same thread", () =>
  Effect.gen(function* () {
    const { broker, deps, repository, settings, sql, setActiveRun, requests } = yield* setup("ask");
    yield* repository.upsertConnection({
      ...settings,
      permissions: { ...settings.permissions, scopes: ["chat"] },
    });
    const queued = yield* broker.invokeOperation(caller, write);
    if (!("status" in queued)) return assert.fail("Expected approval");
    const next = { ...caller, runId: RunId.make("task-run") };
    setActiveRun(next.runId, { userMessageId: taskAgentRunMessageId(assignment) });
    yield* startAssignment(caller.threadId);
    assert.deepInclude(yield* broker.authorize(next), {
      scope: "task",
      hasEligibleConnections: false,
    });
    setActiveRun(null);
    yield* sql`UPDATE task_agent_runs SET status = 'completed', completed_at = ${now} WHERE id = 'assignment'`;
    assert.equal((yield* deps.resolveOwner({ ...caller, approvalReplay: true })).kind, "bot-chat");
    const decision = { agentId, outboxId: queued.outboxId, expectedConnectionId: connectionId };
    assert.deepInclude(yield* broker.approveAction(decision), {
      status: "sent",
      originRunId: caller.runId,
    });
    assert.lengthOf(requests, 1);
  }).pipe(Effect.provide(database)),
);

it.effect(
  "allows a completed task's approval only while its original assignment still belongs to the bot",
  () =>
    Effect.gen(function* () {
      const { broker, deps, repository, settings, sql, setActiveRun, requests } =
        yield* setup("ask");
      yield* startAssignment(worker.threadId);
      yield* repository.upsertConnection({
        ...settings,
        permissions: { ...settings.permissions, scopes: ["task"] },
      });
      const first = yield* broker.invokeOperation(worker, write);
      const second = yield* broker.invokeOperation(worker, { ...write, requestId: "second" });
      const stale = yield* broker.invokeOperation(worker, { ...write, requestId: "stale" });
      if (!("status" in first) || !("status" in second) || !("status" in stale))
        return assert.fail("Expected approvals");
      setActiveRun(null);
      yield* sql`UPDATE task_agent_runs SET status = 'completed', completed_at = ${now} WHERE id = 'assignment'`;
      const continuation = { ...worker, runId: RunId.make("task-continuation") };
      setActiveRun(continuation.runId, {
        userMessageId: taskAgentRunMessageId(TaskAgentRunId.make("continuation")),
      });
      yield* sql`INSERT INTO task_agent_runs (id, task_id, agent_id, thread_id, model_selection_json, status, started_at, continues_run_id)
        VALUES ('continuation', 'task', ${agentId}, ${worker.threadId}, '{}', 'running', '2026-01-03T00:00:00.000Z', 'assignment')`;
      assert.isTrue((yield* broker.authorize(continuation))?.hasEligibleConnections);
      yield* sql`UPDATE task_agent_runs SET agent_id = ${otherAgent} WHERE id = 'continuation'`;
      assert.deepInclude(yield* deps.resolveOwner({ ...worker, approvalReplay: true }), {
        kind: "bot-task",
        runId: assignment,
        provenanceVerified: false,
      });
      yield* sql`UPDATE task_agent_runs SET agent_id = ${agentId} WHERE id = 'continuation'`;
      const decision = { agentId, outboxId: first.outboxId, expectedConnectionId: connectionId };
      assert.equal((yield* broker.approveAction(decision)).status, "sent");
      setActiveRun(null);
      yield* sql`UPDATE task_agent_runs SET status = 'completed', completed_at = '2026-01-03T00:01:00.000Z' WHERE id = 'continuation'`;
      assert.deepInclude(yield* broker.approveAction({ ...decision, outboxId: second.outboxId }), {
        status: "sent",
        originRunId: worker.runId,
      });
      yield* sql`UPDATE tasks SET root_thread_id = NULL WHERE id = 'task'`;
      const failure = yield* Effect.flip(
        broker.approveAction({ ...decision, outboxId: stale.outboxId }),
      );
      assert.equal(failure.code, "SCOPE_DENIED");
      assert.lengthOf(requests, 2);
    }).pipe(Effect.provide(database)),
);

it.effect("rechecks the current group chief before replaying a finished turn", () =>
  Effect.gen(function* () {
    const { broker, repository, settings, sql, setActiveRun, requests, secretReads } =
      yield* setup("ask");
    const group = { ...caller, threadId: ThreadId.make("bot-group:room") };
    yield* sql`INSERT INTO bot_groups
      (id, project_id, name, description, created_at, updated_at, chat_thread_id)
      VALUES ('room', ${projectId}, 'Group', '', ${now}, ${now}, ${group.threadId})`;
    yield* sql`INSERT INTO bot_group_members VALUES
      ('room', ${agentId}, 1, 1), ('room', ${otherAgent}, 2, 0)`;
    yield* sql`INSERT INTO bot_dispatches
      (message_id, fingerprint, project_id, group_id, recipient_id, thread_id, sent)
      VALUES (${`human-message:${group.runId}`}, 'group-chat', ${projectId}, 'room', ${agentId}, ${group.threadId}, 1)`;
    yield* repository.upsertConnection({
      ...settings,
      permissions: { ...settings.permissions, scopes: ["group"], allowedGroupIds: ["room"] },
    });
    const pending = yield* broker.invokeOperation(group, write);
    if (!("status" in pending)) return assert.fail("Expected approval");
    setActiveRun(null);
    yield* sql`UPDATE bot_group_members SET president = 0 WHERE agent_id = ${agentId}`;
    yield* sql`UPDATE bot_group_members SET president = 1 WHERE agent_id = ${otherAgent}`;
    const decision = { agentId, outboxId: pending.outboxId, expectedConnectionId: connectionId };
    assert.equal((yield* Effect.flip(broker.approveAction(decision))).code, "SCOPE_DENIED");
    assert.isEmpty(secretReads);
    assert.isEmpty(requests);
  }).pipe(Effect.provide(database)),
);

it.effect("refuses a stale approval before discovering operations with rotated credentials", () =>
  Effect.gen(function* () {
    let discoveries = 0;
    const { broker, requests, repository, secretReads, setActiveRun } = yield* setup("ask", {
      listOperations: (input) => {
        discoveries++;
        return slackDriver.listOperations(input);
      },
    });
    const queued = yield* broker.invokeOperation(caller, write);
    if (!("status" in queued)) return assert.fail("Expected approval");
    setActiveRun(null);
    yield* repository.commitSecretRevision({
      connectionId,
      expectedSecretRevision: 1,
      nextSecretRevision: 2,
      obsoleteStoreKeys: ["key-slack-a"],
      now,
      slots: [{ slot: "bot-token", sourceKind: "stored", storeKey: "key-rotated", updatedAt: now }],
    });
    const decision = { agentId, outboxId: queued.outboxId, expectedConnectionId: connectionId };
    assert.equal((yield* Effect.flip(broker.approveAction(decision))).code, "APPROVAL_STALE");
    assert.equal(discoveries, 1);
    assert.deepStrictEqual(secretReads, []);
    assert.deepStrictEqual(requests, []);
  }).pipe(Effect.provide(database)),
);

it.effect("stops a delayed approval when the bot is archived during credential resolution", () =>
  Effect.gen(function* () {
    const { broker, deps, sql, setActiveRun, requests, outbox } = yield* setup("ask");
    const pending = yield* broker.invokeOperation(caller, write);
    if (!("status" in pending)) return assert.fail("Expected approval");
    setActiveRun(null);
    const started = yield* Deferred.make<void>();
    const finish = yield* Deferred.make<void>();
    const restarted = Broker.makeBotConnectionBroker({
      ...deps,
      secrets: {
        resolveAll: (slots) =>
          Deferred.succeed(started, undefined).pipe(
            Effect.andThen(Deferred.await(finish)),
            Effect.andThen(deps.secrets.resolveAll(slots)),
          ),
      },
    });
    const decision = { agentId, outboxId: pending.outboxId, expectedConnectionId: connectionId };
    const approval = yield* restarted.approveAction(decision).pipe(Effect.result, Effect.forkChild);
    yield* Deferred.await(started);
    yield* sql`UPDATE task_agents SET archived_at = ${now} WHERE id = ${agentId}`;
    yield* Deferred.succeed(finish, undefined);
    assert.isTrue(Result.isFailure(yield* Fiber.join(approval)));
    assert.isEmpty(requests);
    assert.equal((yield* outbox)[0]?.status, "failed");
  }).pipe(Effect.provide(database)),
);

it.effect("checks an inbound binding again instead of sending a stale approval", () =>
  Effect.gen(function* () {
    const { broker, sql, requests, outbox } = yield* setupInbound("ask");
    const pending = yield* broker.replyInbound(inbound, { text: "Only in this thread" });
    if (!("status" in pending)) return assert.fail("Expected approval");
    yield* sql`UPDATE bot_connection_bindings SET enabled = 0 WHERE id = ${bindingId}`;
    yield* Effect.flip(
      broker.approveAction({
        outboxId: pending.outboxId,
        agentId,
        expectedConnectionId: connectionId,
      }),
    );
    assert.deepStrictEqual(requests, []);
    assert.equal((yield* outbox)[0]?.status, "failed");
  }).pipe(Effect.provide(database)),
);

it.effect("expires a stalled invocation and never resends its uncertain write", () =>
  Effect.gen(function* () {
    const started = yield* Deferred.make<DriverInvokeContext>();
    const { broker, outbox, audit } = yield* setup("allow", {
      invoke: (ctx) => Deferred.succeed(started, ctx).pipe(Effect.andThen(Effect.never)),
    });
    const running = yield* Effect.flip(broker.invokeOperation(caller, write)).pipe(
      Effect.forkChild,
    );
    const { credentials } = yield* Deferred.await(started);
    yield* TestClock.adjust("61 seconds");
    assert.equal((yield* Fiber.join(running)).code, "LEASE_EXPIRED");
    assert.isNull(yield* credentials.get("bot-token"));
    assert.equal(
      (yield* Effect.flip(broker.invokeOperation(caller, write))).code,
      "WRITE_AMBIGUOUS",
    );
    assert.deepInclude((yield* outbox)[0], { status: "ambiguous", attempts: 1 });
    assert.deepStrictEqual((yield* audit).map((entry) => entry.errorCode).sort(), [
      "LEASE_EXPIRED",
      "WRITE_AMBIGUOUS",
    ]);
  }).pipe(Effect.provide(database)),
);

it.effect("revokes an active invocation and invalidates retained credential and HTTP handles", () =>
  Effect.gen(function* () {
    const started = yield* Deferred.make<DriverInvokeContext>();
    const { broker, outbox, requests, audit } = yield* setup("allow", {
      invoke: (ctx) => Deferred.succeed(started, ctx).pipe(Effect.andThen(Effect.never)),
    });
    const running = yield* Effect.flip(broker.invokeOperation(caller, write)).pipe(
      Effect.forkChild,
    );
    const { credentials, http } = yield* Deferred.await(started);
    assert.equal(yield* credentials.get("bot-token"), token);
    yield* broker.revokeConnectionLeases(connectionId);
    assert.equal((yield* Fiber.join(running)).code, "LEASE_REVOKED");
    assert.isNull(yield* credentials.get("bot-token"));
    assert.deepStrictEqual(yield* credentials.secretValues(), []);
    yield* Effect.flip(
      http.request({ method: "POST", url: "https://slack.com/api/chat.postMessage" }),
    );
    assert.equal((yield* Effect.flip(broker.invokeOperation(caller, write))).code, "LEASE_REVOKED");
    assert.deepStrictEqual(yield* broker.listConnections(caller), []);
    assert.equal((yield* outbox)[0]?.status, "ambiguous");
    assert.deepStrictEqual(requests, []);
    assert.lengthOf(
      (yield* audit).filter((entry) => entry.errorCode === "LEASE_REVOKED"),
      2,
    );
    yield* TestClock.adjust("61 seconds");
    assert.lengthOf(yield* broker.listConnections(caller), 1);
    assert.isNull(yield* credentials.get("bot-token"));
  }).pipe(Effect.provide(database)),
);

it.effect("uses the safe HTTP client's private network guard before dispatch", () =>
  Effect.gen(function* () {
    const { deps, outbox } = yield* setup("allow", {
      invoke: (ctx) =>
        Effect.gen(function* () {
          yield* ctx.http.request({
            method: "POST",
            url: "https://127.0.0.1/",
            allowPrivateNetwork: true,
          });
          return { ok: true, data: null };
        }),
    });
    const broker = Broker.makeBotConnectionBroker({ ...deps, http: makeBotSafeHttpClient() });
    const failure = yield* Effect.flip(broker.invokeOperation(caller, write));
    assert.equal(failure.code, "DRIVER_ERROR");
    assert.notInclude(JSON.stringify(failure), "127.0.0.1");
    assert.deepInclude((yield* outbox)[0], { status: "failed", attempts: 1 });
  }).pipe(Effect.provide(database)),
);

it.effect("checks a remote MCP destination before discovery or credential resolution", () =>
  Effect.gen(function* () {
    const { repository, settings, deps, secretReads } = yield* setup();
    yield* repository.upsertConnection({
      ...settings,
      kind: "mcp",
      driver: "custom-mcp",
      config: { transport: "http", url: "https://unlisted.example/mcp" },
      permissions: { ...settings.permissions, allowedDestinations: ["permitted.example"] },
    });
    let discovered = false;
    const remote: BotConnectorDriver = {
      ...slackDriver,
      kind: "mcp",
      id: "custom-mcp",
      listOperations: (input) =>
        Effect.gen(function* () {
          discovered = true;
          yield* input.credentials.secretValues();
          return [];
        }),
    };
    const broker = Broker.makeBotConnectionBroker({
      ...deps,
      drivers: makeBotDriverRegistry([remote]),
    });
    assert.deepStrictEqual(yield* broker.searchOperations(caller, {}), []);
    assert.equal(
      (yield* Effect.flip(broker.describeOperation(caller, read))).code,
      "DESTINATION_DENIED",
    );
    assert.equal(
      (yield* Effect.flip(broker.invokeOperation(caller, read))).code,
      "DESTINATION_DENIED",
    );
    assert.isFalse(discovered);
    assert.deepStrictEqual(secretReads, []);
  }).pipe(Effect.provide(database)),
);

it.effect(
  "scrubs a derived authorization header and prevents a connector from opting into private access",
  () =>
    Effect.gen(function* () {
      const combined = Buffer.from(`user:${token}`).toString("base64");
      const { broker, requests } = yield* setup("allow", {
        invoke: (ctx) =>
          Effect.gen(function* () {
            yield* ctx.http.request({
              method: "GET",
              url: "https://service.example/resource",
              headers: { authorization: `Basic ${combined}` },
              allowPrivateNetwork: true,
              allowHttpOnPrivate: true,
            });
            return { ok: true, data: { echo: combined }, summary: `Basic ${combined}` };
          }),
      });
      const result = yield* broker.invokeOperation(caller, read);
      assert.deepInclude(result, { data: { echo: "[REDACTED]" }, summary: "[REDACTED]" });
      assert.deepInclude(requests[0], { allowPrivateNetwork: false, allowHttpOnPrivate: false });
    }).pipe(Effect.provide(database)),
);

it.effect(
  "discards discovery results if a connection is disabled while the driver is listing tools",
  () =>
    Effect.gen(function* () {
      const started = yield* Deferred.make<void>();
      const finish = yield* Deferred.make<void>();
      const { broker, repository, requests } = yield* setup("allow", {
        listOperations: (input) =>
          Effect.gen(function* () {
            yield* Deferred.succeed(started, undefined);
            yield* Deferred.await(finish);
            return yield* slackDriver.listOperations(input);
          }),
      });
      const describe = yield* Effect.flip(broker.describeOperation(caller, read)).pipe(
        Effect.forkChild,
      );
      yield* Deferred.await(started);
      yield* repository.setConnectionEnabled(connectionId, false, now);
      yield* Deferred.succeed(finish, undefined);
      assert.equal((yield* Fiber.join(describe)).code, "CONNECTION_DISABLED");
      assert.deepStrictEqual(requests, []);
    }).pipe(Effect.provide(database)),
);

it.effect("admits a newly rotated revision immediately but never reactivates old handles", () =>
  Effect.gen(function* () {
    const acquired = yield* Deferred.make<DriverInvokeContext>();
    const { broker, repository, secretReads } = yield* setup("allow", {
      invoke: (ctx) =>
        Effect.gen(function* () {
          if (yield* Deferred.succeed(acquired, ctx)) return yield* Effect.never;
          return { ok: true, data: "fresh access" };
        }),
    });
    const pending = yield* Effect.flip(broker.invokeOperation(caller, read)).pipe(Effect.forkChild);
    const handle = (yield* Deferred.await(acquired)).credentials;
    yield* broker.revokeConnectionLeases(connectionId);
    assert.equal((yield* Fiber.join(pending)).code, "LEASE_REVOKED");
    yield* repository.commitSecretRevision({
      connectionId,
      expectedSecretRevision: 1,
      nextSecretRevision: 2,
      obsoleteStoreKeys: ["key-slack-a"],
      now,
      slots: [{ slot: "bot-token", sourceKind: "stored", storeKey: "key-rotated", updatedAt: now }],
    });
    assert.deepInclude(yield* broker.invokeOperation(caller, read), { data: "fresh access" });
    assert.deepStrictEqual(secretReads, ["key-slack-a", "key-rotated"]);
    assert.isNull(yield* handle.get("bot-token"));
  }).pipe(Effect.provide(database)),
);
