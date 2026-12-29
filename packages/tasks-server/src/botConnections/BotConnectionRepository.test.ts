import { assert, it } from "@effect/vitest";
import { ProjectId, ThreadId } from "@t3tools/contracts";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import {
  BotConnectionAuditId,
  BotConnectionBindingId,
  BotConnectionDeliveryId,
  BotConnectionId,
  BotConnectionOutboxId,
  type BotConnectionPermissions,
  type BotConnectionWriteInput,
  BotMcpLinkId,
  TaskAgentId,
} from "@t3tools/tasks-contracts/v1";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";

import { runExperimentalFeatureMigrations } from "../../../../apps/server/src/extensionApi.ts";
import { TASK_MIGRATION_CONTRIBUTION } from "../persistence/migrations/index.ts";
import {
  BotConnectionConflictError,
  BotConnectionNotFoundError,
  BotConnectionRepository,
  BotConnectionRepositoryLive,
} from "./BotConnectionRepository.ts";

const database = Layer.effectDiscard(
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`PRAGMA foreign_keys = ON`;
    yield* runExperimentalFeatureMigrations([TASK_MIGRATION_CONTRIBUTION]);
  }),
).pipe(Layer.provideMerge(NodeSqliteClient.layer({ filename: ":memory:" })));

const TestLayer = BotConnectionRepositoryLive.pipe(Layer.provideMerge(database));

const earlier = "2026-12-10T09:00:00.000Z";
const timestamp = "2026-12-10T10:00:00.000Z";
const later = "2026-12-10T11:00:00.000Z";
const evenLater = "2026-12-10T12:00:00.000Z";

const permissions: BotConnectionPermissions = {
  scopes: ["chat", "inbound"],
  operations: ["messages.read"],
  allowedGroupIds: ["group-1"],
  allowedDestinations: ["slack:C1"],
  writes: "deny",
};

const seedBot = (sql: SqlClient.SqlClient, id: string) =>
  Effect.gen(function* () {
    yield* sql`INSERT INTO task_agents (id, project_id, name, enabled, start_statuses_json, start_tags_json, config_json, created_at, updated_at)
      VALUES (${id}, NULL, ${id}, 0, '[]', '[]', '{}', '2026-12-01T00:00:00Z', '2026-12-02T00:00:00Z')`;
    yield* sql`INSERT INTO bots (agent_id, thread_id, project_id, allowed_projects_json)
      VALUES (${id}, ${`${id}-chat`}, 'project-1', '["project-1"]')`;
  });

const createConnection = (
  repository: BotConnectionRepository["Service"],
  agentId: TaskAgentId,
  id: string,
  name: string,
  overrides: Partial<BotConnectionWriteInput> = {},
  now = timestamp,
) =>
  repository.upsertConnection({
    id: BotConnectionId.make(id),
    agentId,
    kind: "app",
    driver: "slack",
    name,
    permissions,
    config: { channel: "general" },
    expectedRevision: 0,
    ...overrides,
    now,
  });

const expectConflict = <A, E, R>(
  effect: Effect.Effect<A, E, R>,
  reason: "revision" | "duplicate" | "lease" | "status",
) =>
  Effect.gen(function* () {
    const error = yield* Effect.flip(effect);
    assert.instanceOf(error, BotConnectionConflictError);
    assert.strictEqual((error as BotConnectionConflictError).reason, reason);
  });

const expectNotFound = <A, E, R>(
  effect: Effect.Effect<A, E, R>,
  entity: "connection" | "link" | "binding" | "delivery" | "outbox",
) =>
  Effect.gen(function* () {
    const error = yield* Effect.flip(effect);
    assert.instanceOf(error, BotConnectionNotFoundError);
    assert.strictEqual((error as BotConnectionNotFoundError).entity, entity);
  });

it.effect("gets and sets policies with optimistic revisions", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const repository = yield* BotConnectionRepository;
    const agentId = TaskAgentId.make("bot-policy");
    yield* seedBot(sql, agentId);

    assert.isNull(yield* repository.getPolicy(agentId));

    const created = yield* repository.setPolicy({
      agentId,
      mode: "dedicated",
      expectedRevision: 0,
      now: earlier,
    });
    assert.strictEqual(created.agentId, agentId);
    assert.strictEqual(created.mode, "dedicated");
    assert.strictEqual(created.revision, 1);
    assert.strictEqual(created.updatedAt, earlier);
    assert.deepStrictEqual(yield* repository.getPolicy(agentId), created);

    const updated = yield* repository.setPolicy({
      agentId,
      mode: "selected",
      expectedRevision: 1,
      now: timestamp,
    });
    assert.strictEqual(updated.mode, "selected");
    assert.strictEqual(updated.revision, 2);
    assert.strictEqual(updated.updatedAt, timestamp);

    yield* expectConflict(
      repository.setPolicy({ agentId, mode: "inherit", expectedRevision: 1, now: later }),
      "revision",
    );
    yield* expectConflict(
      repository.setPolicy({ agentId, mode: "inherit", expectedRevision: 0, now: later }),
      "revision",
    );

    const unconditional = yield* repository.setPolicy({
      agentId,
      mode: "inherit",
      now: later,
    });
    assert.strictEqual(unconditional.mode, "inherit");
    assert.strictEqual(unconditional.revision, 3);
  }).pipe(Effect.provide(TestLayer)),
);

it.effect("creates, lists, and updates connections within one bot", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const repository = yield* BotConnectionRepository;
    const agentA = TaskAgentId.make("bot-conn-a");
    const agentB = TaskAgentId.make("bot-conn-b");
    yield* seedBot(sql, agentA);
    yield* seedBot(sql, agentB);

    const projectId = ProjectId.make("project-1");
    const slack = yield* createConnection(repository, agentA, "conn-slack", "Slack", {
      projectId,
    });
    assert.strictEqual(slack.id, BotConnectionId.make("conn-slack"));
    assert.strictEqual(slack.agentId, agentA);
    assert.strictEqual(slack.projectId, projectId);
    assert.strictEqual(slack.kind, "app");
    assert.strictEqual(slack.driver, "slack");
    assert.strictEqual(slack.name, "Slack");
    assert.isTrue(slack.enabled);
    assert.strictEqual(slack.status, "unchecked");
    assert.strictEqual(slack.secretRevision, 0);
    assert.strictEqual(slack.revision, 1);
    assert.deepStrictEqual(slack.config, { channel: "general" });
    assert.deepStrictEqual(slack.permissions, permissions);
    assert.deepStrictEqual(slack.secrets, []);
    assert.isNull(slack.lastCheckedAt);
    assert.isNull(slack.lastErrorCode);
    assert.strictEqual(slack.createdAt, timestamp);
    assert.strictEqual(slack.updatedAt, timestamp);

    const discord = yield* createConnection(
      repository,
      agentA,
      "conn-discord",
      "Discord",
      {
        enabled: false,
        kind: "http",
        driver: "custom-http",
        config: { url: "https://example.test" },
      },
      later,
    );
    assert.isFalse(discord.enabled);
    assert.strictEqual(discord.status, "disabled");

    yield* createConnection(repository, agentB, "conn-other", "Slack");

    assert.deepStrictEqual(
      (yield* repository.listConnections(agentA)).map((connection) => connection.id),
      [BotConnectionId.make("conn-discord"), BotConnectionId.make("conn-slack")],
    );
    assert.deepStrictEqual(
      (yield* repository.listConnections(agentB)).map((connection) => connection.id),
      [BotConnectionId.make("conn-other")],
    );
    assert.deepStrictEqual(yield* repository.getConnection(slack.id), slack);
    assert.deepStrictEqual(yield* repository.getConnectionForAgent(agentA, slack.id), slack);
    assert.isNull(yield* repository.getConnectionForAgent(agentB, slack.id));
    assert.isNull(yield* repository.getConnection(BotConnectionId.make("missing")));

    yield* expectConflict(createConnection(repository, agentA, "conn-dup", "slack"), "duplicate");
    yield* expectNotFound(
      repository.upsertConnection({
        id: slack.id,
        agentId: agentB,
        kind: "app",
        driver: "slack",
        name: "Other name",
        permissions,
        config: {},
        now: later,
      }),
      "connection",
    );

    yield* repository.updateConnectionStatus(slack.id, {
      status: "connected",
      lastCheckedAt: earlier,
      lastErrorCode: "E_OLD",
    });

    const updated = yield* repository.upsertConnection({
      id: slack.id,
      agentId: agentA,
      kind: "app",
      driver: "slack",
      name: "Slack Updated",
      permissions: { ...permissions, writes: "ask" },
      config: { channel: "random" },
      expectedRevision: 1,
      now: timestamp,
    });
    assert.strictEqual(updated.name, "Slack Updated");
    assert.strictEqual(updated.projectId, projectId);
    assert.strictEqual(updated.enabled, true);
    assert.strictEqual(updated.status, "unchecked");
    assert.strictEqual(updated.revision, 2);
    assert.strictEqual(updated.updatedAt, timestamp);
    assert.strictEqual(updated.createdAt, timestamp);
    assert.isNull(updated.lastCheckedAt);
    assert.isNull(updated.lastErrorCode);
    assert.strictEqual(updated.permissions.writes, "ask");
    assert.deepStrictEqual(updated.config, { channel: "random" });

    yield* expectConflict(
      repository.upsertConnection({
        id: slack.id,
        agentId: agentA,
        kind: "app",
        driver: "slack",
        name: "Stale",
        permissions,
        config: {},
        expectedRevision: 1,
        now: later,
      }),
      "revision",
    );
    yield* expectConflict(
      repository.upsertConnection({
        id: slack.id,
        agentId: agentA,
        kind: "app",
        driver: "slack",
        name: "Create only",
        permissions,
        config: {},
        expectedRevision: 0,
        now: later,
      }),
      "revision",
    );
    yield* expectConflict(
      repository.upsertConnection({
        id: discord.id,
        agentId: agentA,
        kind: "http",
        driver: "custom-http",
        name: "SLACK UPDATED",
        permissions,
        config: {},
        now: later,
      }),
      "duplicate",
    );
  }).pipe(Effect.provide(TestLayer)),
);

it.effect("toggles connections, updates status, and removes them", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const repository = yield* BotConnectionRepository;
    const agentId = TaskAgentId.make("bot-toggle");
    yield* seedBot(sql, agentId);
    const created = yield* createConnection(
      repository,
      agentId,
      "conn-toggle",
      "Toggle",
      {},
      earlier,
    );

    const disabled = yield* repository.setConnectionEnabled(
      created.id,
      false,
      created.revision,
      timestamp,
    );
    assert.isFalse(disabled.enabled);
    assert.strictEqual(disabled.status, "disabled");
    assert.strictEqual(disabled.revision, 2);
    assert.strictEqual(disabled.updatedAt, timestamp);

    yield* expectConflict(repository.setConnectionEnabled(created.id, true, 1, later), "revision");

    const checked = yield* repository.updateConnectionStatus(created.id, {
      status: "connected",
      lastCheckedAt: timestamp,
      lastErrorCode: null,
    });
    assert.strictEqual(checked.status, "connected");
    assert.strictEqual(checked.lastCheckedAt, timestamp);
    assert.strictEqual(checked.revision, 2);
    assert.strictEqual(checked.updatedAt, timestamp);

    const enabled = yield* repository.setConnectionEnabled(created.id, true, later);
    assert.isTrue(enabled.enabled);
    assert.strictEqual(enabled.status, "unchecked");
    assert.strictEqual(enabled.revision, 3);
    assert.isNull(enabled.lastCheckedAt);
    assert.isNull(enabled.lastErrorCode);

    const disabledAgain = yield* repository.setConnectionEnabled(created.id, false, 3, evenLater);
    assert.isFalse(disabledAgain.enabled);
    assert.strictEqual(disabledAgain.status, "disabled");
    assert.strictEqual(disabledAgain.revision, 4);

    yield* expectNotFound(
      repository.setConnectionEnabled(BotConnectionId.make("missing"), true, later),
      "connection",
    );
    yield* expectNotFound(
      repository.updateConnectionStatus(BotConnectionId.make("missing"), {
        status: "error",
        lastCheckedAt: null,
        lastErrorCode: "E1",
      }),
      "connection",
    );

    yield* repository.removeConnection(created.id);
    assert.isNull(yield* repository.getConnection(created.id));
    yield* expectNotFound(repository.removeConnection(created.id), "connection");
  }).pipe(Effect.provide(TestLayer)),
);

it.effect("commits secret revisions and keeps the garbage collection queue accurate", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const repository = yield* BotConnectionRepository;
    const agentId = TaskAgentId.make("bot-secrets");
    yield* seedBot(sql, agentId);
    const connection = yield* createConnection(repository, agentId, "conn-secrets", "Secrets");

    const first = yield* repository.commitSecretRevision({
      connectionId: connection.id,
      expectedSecretRevision: 0,
      nextSecretRevision: 1,
      slots: [
        {
          slot: "token",
          storeKey: "store-token-1",
          sourceKind: "stored",
          updatedAt: null,
        },
        {
          slot: "header",
          storeKey: "store-header-1",
          sourceKind: "stored",
          updatedAt: earlier,
        },
      ],
      obsoleteStoreKeys: [],
      now: timestamp,
    });
    assert.strictEqual(first.secretRevision, 1);
    assert.strictEqual(first.revision, 2);
    assert.strictEqual(first.updatedAt, timestamp);
    assert.strictEqual(first.secrets.length, 2);
    assert.deepStrictEqual(first.secrets[0], {
      slot: "header",
      revision: 1,
      storeKey: "store-header-1",
      sourceKind: "stored",
      updatedAt: earlier,
    });
    assert.deepStrictEqual(first.secrets[1], {
      slot: "token",
      revision: 1,
      storeKey: "store-token-1",
      sourceKind: "stored",
      updatedAt: timestamp,
    });
    assert.deepStrictEqual(yield* repository.listPendingSecretGc(10), []);

    yield* expectConflict(
      repository.commitSecretRevision({
        connectionId: connection.id,
        expectedSecretRevision: 0,
        nextSecretRevision: 2,
        slots: [],
        obsoleteStoreKeys: [],
        now: later,
      }),
      "revision",
    );
    yield* expectConflict(
      repository.commitSecretRevision({
        connectionId: connection.id,
        expectedSecretRevision: 1,
        nextSecretRevision: 1,
        slots: [],
        obsoleteStoreKeys: [],
        now: later,
      }),
      "revision",
    );
    yield* expectNotFound(
      repository.commitSecretRevision({
        connectionId: BotConnectionId.make("missing"),
        expectedSecretRevision: 0,
        nextSecretRevision: 1,
        slots: [],
        obsoleteStoreKeys: [],
        now: later,
      }),
      "connection",
    );

    const second = yield* repository.commitSecretRevision({
      connectionId: connection.id,
      expectedSecretRevision: 1,
      nextSecretRevision: 2,
      slots: [
        {
          slot: "token",
          storeKey: "store-token-2",
          sourceKind: "stored",
          updatedAt: later,
        },
        {
          slot: "header",
          storeKey: "store-header-1",
          sourceKind: "stored",
          updatedAt: later,
        },
      ],
      obsoleteStoreKeys: ["store-token-1"],
      now: later,
    });
    assert.strictEqual(second.secretRevision, 2);
    assert.strictEqual(second.revision, 3);
    assert.deepStrictEqual(
      second.secrets.map(({ slot, revision, storeKey }) => ({ slot, revision, storeKey })),
      [
        { slot: "header", revision: 2, storeKey: "store-header-1" },
        { slot: "token", revision: 2, storeKey: "store-token-2" },
      ],
    );
    assert.deepStrictEqual(
      (yield* repository.listPendingSecretGc(10)).map((row) => row.storeKey),
      ["store-token-1"],
    );

    const third = yield* repository.commitSecretRevision({
      connectionId: connection.id,
      expectedSecretRevision: 2,
      nextSecretRevision: 3,
      slots: [
        {
          slot: "ref",
          storeKey: "vault://token",
          sourceKind: "reference",
          updatedAt: evenLater,
        },
      ],
      obsoleteStoreKeys: ["store-token-2", "store-header-1"],
      now: evenLater,
    });
    assert.strictEqual(third.secretRevision, 3);
    assert.strictEqual(third.revision, 4);
    assert.deepStrictEqual(third.secrets, [
      {
        slot: "ref",
        revision: 3,
        storeKey: "vault://token",
        sourceKind: "reference",
        updatedAt: evenLater,
      },
    ]);
    assert.deepStrictEqual(
      (yield* repository.listPendingSecretGc(10)).map((row) => row.storeKey).sort(),
      ["store-header-1", "store-token-1", "store-token-2"],
    );

    const stored = yield* createConnection(repository, agentId, "conn-gc", "Removed");
    yield* repository.commitSecretRevision({
      connectionId: stored.id,
      expectedSecretRevision: 0,
      nextSecretRevision: 1,
      slots: [
        { slot: "stored", storeKey: "store-oauth", sourceKind: "oauth", updatedAt: timestamp },
        { slot: "ref", storeKey: "vault://kept", sourceKind: "reference", updatedAt: timestamp },
      ],
      obsoleteStoreKeys: [],
      now: timestamp,
    });
    yield* repository.removeConnection(stored.id);
    assert.deepStrictEqual(
      (yield* repository.listPendingSecretGc(10)).map((row) => row.storeKey).sort(),
      ["store-header-1", "store-oauth", "store-token-1", "store-token-2"],
    );
  }).pipe(Effect.provide(TestLayer)),
);

it.effect("drains the secret garbage collection queue and skips referenced keys", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const repository = yield* BotConnectionRepository;
    const agentId = TaskAgentId.make("bot-gc");
    yield* seedBot(sql, agentId);

    yield* repository.enqueueSecretGc(["key-a", "key-b"], earlier);
    yield* repository.enqueueSecretGc(["key-a"], timestamp);
    assert.deepStrictEqual(yield* repository.listPendingSecretGc(10), [
      { storeKey: "key-a", createdAt: earlier, attempts: 0 },
      { storeKey: "key-b", createdAt: earlier, attempts: 0 },
    ]);
    assert.deepStrictEqual(
      (yield* repository.listPendingSecretGc(1)).map((row) => row.storeKey),
      ["key-a"],
    );

    yield* repository.markSecretGcAttempt("key-a");
    yield* repository.markSecretGcAttempt("key-a");
    yield* repository.markSecretGcAttempt("key-b");
    yield* repository.markSecretGcAttempt("missing-key");
    assert.deepStrictEqual(yield* repository.listPendingSecretGc(10), [
      { storeKey: "key-b", createdAt: earlier, attempts: 1 },
      { storeKey: "key-a", createdAt: earlier, attempts: 2 },
    ]);

    yield* repository.completeSecretGc("key-b");
    yield* repository.completeSecretGc("missing-key");
    assert.deepStrictEqual(
      (yield* repository.listPendingSecretGc(10)).map((row) => row.storeKey),
      ["key-a"],
    );

    const connection = yield* createConnection(repository, agentId, "conn-ref", "Ref");
    yield* repository.commitSecretRevision({
      connectionId: connection.id,
      expectedSecretRevision: 0,
      nextSecretRevision: 1,
      slots: [{ slot: "ref", storeKey: "key-a", sourceKind: "reference", updatedAt: timestamp }],
      obsoleteStoreKeys: [],
      now: timestamp,
    });
    assert.deepStrictEqual(yield* repository.listPendingSecretGc(10), []);
  }).pipe(Effect.provide(TestLayer)),
);

it.effect("upserts and removes MCP links with natural-key and duplicate checks", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const repository = yield* BotConnectionRepository;
    const agentA = TaskAgentId.make("bot-link-a");
    const agentB = TaskAgentId.make("bot-link-b");
    yield* seedBot(sql, agentA);
    yield* seedBot(sql, agentB);

    const link = yield* repository.upsertMcpLink({
      agentId: agentA,
      sourceScope: "environment",
      serverName: "GitHub",
      approvedConfigDigest: "digest-1",
      permissions,
      expectedRevision: 0,
      now: earlier,
    });
    assert.match(link.id, /^[0-9a-f-]{36}$/);
    assert.strictEqual(link.agentId, agentA);
    assert.strictEqual(link.sourceScope, "environment");
    assert.isNull(link.sourceProjectId);
    assert.strictEqual(link.serverName, "GitHub");
    assert.strictEqual(link.approvedConfigDigest, "digest-1");
    assert.deepStrictEqual(link.permissions, permissions);
    assert.isTrue(link.enabled);
    assert.strictEqual(link.revision, 1);

    const updated = yield* repository.upsertMcpLink({
      agentId: agentA,
      sourceScope: "environment",
      serverName: "github",
      approvedConfigDigest: "digest-2",
      permissions: { ...permissions, writes: "ask" },
      expectedRevision: 1,
      now: timestamp,
    });
    assert.strictEqual(updated.id, link.id);
    assert.strictEqual(updated.serverName, "github");
    assert.strictEqual(updated.approvedConfigDigest, "digest-2");
    assert.strictEqual(updated.permissions.writes, "ask");
    assert.isTrue(updated.enabled);
    assert.strictEqual(updated.revision, 2);

    yield* expectConflict(
      repository.upsertMcpLink({
        agentId: agentA,
        sourceScope: "environment",
        serverName: "GitHub",
        approvedConfigDigest: "stale",
        permissions,
        expectedRevision: 1,
        now: later,
      }),
      "revision",
    );

    const projectLink = yield* repository.upsertMcpLink({
      agentId: agentA,
      sourceScope: "project",
      sourceProjectId: ProjectId.make("project-1"),
      serverName: "GitHub",
      approvedConfigDigest: "digest-project",
      permissions,
      enabled: false,
      expectedRevision: 0,
      now: later,
    });
    assert.isFalse(projectLink.enabled);
    assert.strictEqual(projectLink.sourceProjectId, ProjectId.make("project-1"));

    yield* repository.upsertMcpLink({
      agentId: agentB,
      sourceScope: "environment",
      serverName: "GitHub",
      approvedConfigDigest: "digest-b",
      permissions,
      expectedRevision: 0,
      now: later,
    });
    assert.deepStrictEqual(
      (yield* repository.listMcpLinks(agentA)).map((row) => row.id).sort(),
      [link.id, projectLink.id].sort(),
    );
    assert.strictEqual((yield* repository.listMcpLinks(agentB)).length, 1);

    const explicit = yield* repository.upsertMcpLink({
      id: link.id,
      agentId: agentA,
      sourceScope: "environment",
      serverName: "GitHub",
      approvedConfigDigest: "digest-3",
      permissions,
      enabled: false,
      expectedRevision: 2,
      now: later,
    });
    assert.strictEqual(explicit.id, link.id);
    assert.strictEqual(explicit.revision, 3);
    assert.strictEqual(explicit.approvedConfigDigest, "digest-3");
    assert.isFalse(explicit.enabled);

    yield* expectNotFound(
      repository.upsertMcpLink({
        id: link.id,
        agentId: agentB,
        sourceScope: "environment",
        serverName: "GitHub",
        approvedConfigDigest: "digest-x",
        permissions,
        now: later,
      }),
      "link",
    );

    const jira = yield* repository.upsertMcpLink({
      id: BotMcpLinkId.make("link-jira"),
      agentId: agentA,
      sourceScope: "environment",
      serverName: "Jira",
      approvedConfigDigest: "digest-jira",
      permissions,
      expectedRevision: 0,
      now: later,
    });
    yield* expectConflict(
      repository.upsertMcpLink({
        id: link.id,
        agentId: agentA,
        sourceScope: "environment",
        serverName: "jira",
        approvedConfigDigest: "digest-collision",
        permissions,
        now: evenLater,
      }),
      "duplicate",
    );

    yield* repository.removeMcpLink(agentA, jira.id);
    assert.deepStrictEqual(
      (yield* repository.listMcpLinks(agentA)).map((row) => row.id).sort(),
      [link.id, projectLink.id].sort(),
    );
    yield* expectNotFound(repository.removeMcpLink(agentA, jira.id), "link");
    yield* expectNotFound(repository.removeMcpLink(agentB, link.id), "link");
  }).pipe(Effect.provide(TestLayer)),
);

it.effect("manages bindings, resolves hook ids, and preserves omitted fields", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const repository = yield* BotConnectionRepository;
    const agentA = TaskAgentId.make("bot-bind-a");
    const agentB = TaskAgentId.make("bot-bind-b");
    yield* seedBot(sql, agentA);
    yield* seedBot(sql, agentB);
    const connectionA = yield* createConnection(repository, agentA, "conn-bind-a", "A");
    const connectionB = yield* createConnection(repository, agentA, "conn-bind-b", "B");
    const connectionOther = yield* createConnection(repository, agentB, "conn-bind-other", "Other");

    const first = yield* repository.upsertBinding({
      id: BotConnectionBindingId.make("bind-1"),
      connectionId: connectionA.id,
      publicHookId: "hook-1",
      expectedRevision: 0,
      now: earlier,
    });
    assert.strictEqual(first.id, BotConnectionBindingId.make("bind-1"));
    assert.strictEqual(first.connectionId, connectionA.id);
    assert.strictEqual(first.publicHookId, "hook-1");
    assert.isNull(first.externalAccountId);
    assert.isNull(first.externalChannelId);
    assert.deepStrictEqual(first.eventFilter, {});
    assert.strictEqual(first.replyPolicy, "inbox");
    assert.isTrue(first.enabled);
    assert.strictEqual(first.revision, 1);

    const second = yield* repository.upsertBinding({
      id: BotConnectionBindingId.make("bind-2"),
      connectionId: connectionB.id,
      externalAccountId: "acct-1",
      externalChannelId: "chan-1",
      eventFilter: { types: ["message"], ignoreBots: true },
      replyPolicy: "auto-reply",
      enabled: false,
      expectedRevision: 0,
      now: timestamp,
    });
    assert.match(second.publicHookId, /^[0-9a-f-]{36}$/);
    assert.strictEqual(second.externalAccountId, "acct-1");
    assert.strictEqual(second.externalChannelId, "chan-1");
    assert.deepStrictEqual(second.eventFilter, { types: ["message"], ignoreBots: true });
    assert.strictEqual(second.replyPolicy, "auto-reply");
    assert.isFalse(second.enabled);
    assert.strictEqual(second.revision, 1);

    yield* repository.upsertBinding({
      id: BotConnectionBindingId.make("bind-other"),
      connectionId: connectionOther.id,
      publicHookId: "hook-other",
      expectedRevision: 0,
      now: timestamp,
    });

    assert.deepStrictEqual(
      (yield* repository.listBindingsForConnection(connectionA.id)).map((row) => row.id),
      [first.id],
    );
    assert.deepStrictEqual(
      (yield* repository.listBindingsForAgent(agentA)).map((row) => row.id),
      [first.id, second.id],
    );
    assert.deepStrictEqual(
      (yield* repository.listBindingsForAgent(agentB)).map((row) => row.id),
      [BotConnectionBindingId.make("bind-other")],
    );

    const resolved = yield* repository.getBindingByHookId("hook-1");
    assert.isNotNull(resolved);
    assert.deepStrictEqual(resolved?.binding, first);
    assert.deepStrictEqual(resolved?.connection, connectionA);
    assert.isNull(yield* repository.getBindingByHookId("missing-hook"));

    const updated = yield* repository.upsertBinding({
      id: first.id,
      connectionId: connectionA.id,
      enabled: true,
      eventFilter: { types: ["app_mention"] },
      expectedRevision: 1,
      now: later,
    });
    assert.strictEqual(updated.id, first.id);
    assert.strictEqual(updated.publicHookId, "hook-1");
    assert.isNull(updated.externalAccountId);
    assert.deepStrictEqual(updated.eventFilter, { types: ["app_mention"] });
    assert.strictEqual(updated.replyPolicy, "inbox");
    assert.isTrue(updated.enabled);
    assert.strictEqual(updated.revision, 2);

    yield* expectConflict(
      repository.upsertBinding({
        id: first.id,
        connectionId: connectionA.id,
        publicHookId: "hook-3",
        expectedRevision: 1,
        now: later,
      }),
      "revision",
    );
    yield* expectConflict(
      repository.upsertBinding({
        id: first.id,
        connectionId: connectionA.id,
        publicHookId: "hook-other",
        expectedRevision: 2,
        now: evenLater,
      }),
      "duplicate",
    );
    yield* expectNotFound(
      repository.upsertBinding({
        id: first.id,
        connectionId: connectionB.id,
        expectedRevision: 2,
        now: evenLater,
      }),
      "binding",
    );

    yield* expectNotFound(repository.removeBinding(connectionB.id, first.id), "binding");
    yield* repository.removeBinding(connectionA.id, first.id);
    assert.isNull(yield* repository.getBindingByHookId("hook-1"));
    yield* expectNotFound(repository.removeBinding(connectionA.id, first.id), "binding");
  }).pipe(Effect.provide(TestLayer)),
);

it.effect("deduplicates deliveries per binding and lists them per agent", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const repository = yield* BotConnectionRepository;
    const agentA = TaskAgentId.make("bot-deliv-a");
    const agentB = TaskAgentId.make("bot-deliv-b");
    yield* seedBot(sql, agentA);
    yield* seedBot(sql, agentB);
    const connectionA = yield* createConnection(repository, agentA, "conn-deliv-a", "A");
    const connectionB = yield* createConnection(repository, agentB, "conn-deliv-b", "B");
    const bindingA = yield* repository.upsertBinding({
      id: BotConnectionBindingId.make("bind-deliv-a"),
      connectionId: connectionA.id,
      publicHookId: "hook-deliv-a",
      expectedRevision: 0,
      now: earlier,
    });
    const bindingB = yield* repository.upsertBinding({
      id: BotConnectionBindingId.make("bind-deliv-b"),
      connectionId: connectionB.id,
      publicHookId: "hook-deliv-b",
      expectedRevision: 0,
      now: earlier,
    });

    const first = yield* repository.insertDeliveryIfNew({
      id: BotConnectionDeliveryId.make("del-1"),
      bindingId: bindingA.id,
      connectionId: connectionA.id,
      externalEventId: "evt-1",
      receivedAt: timestamp,
      payload: { text: "hello", count: 1 },
    });
    assert.isTrue(first.inserted);
    assert.strictEqual(first.delivery.id, BotConnectionDeliveryId.make("del-1"));
    assert.strictEqual(first.delivery.bindingId, bindingA.id);
    assert.strictEqual(first.delivery.connectionId, connectionA.id);
    assert.strictEqual(first.delivery.externalEventId, "evt-1");
    assert.strictEqual(first.delivery.receivedAt, timestamp);
    assert.strictEqual(first.delivery.state, "received");
    assert.strictEqual(first.delivery.messageId, null);
    assert.strictEqual(first.delivery.runId, null);
    assert.strictEqual(first.delivery.attempts, 0);
    assert.strictEqual(first.delivery.nextAttemptAt, null);
    assert.strictEqual(first.delivery.errorCode, null);
    assert.strictEqual(first.delivery.leaseUntil, null);
    assert.deepStrictEqual(first.delivery.payload, { text: "hello", count: 1 });

    const duplicate = yield* repository.insertDeliveryIfNew({
      id: BotConnectionDeliveryId.make("del-dup"),
      bindingId: bindingA.id,
      connectionId: connectionA.id,
      externalEventId: "evt-1",
      receivedAt: later,
      payload: { text: "other" },
    });
    assert.isFalse(duplicate.inserted);
    assert.strictEqual(duplicate.delivery.id, BotConnectionDeliveryId.make("del-1"));
    assert.strictEqual(duplicate.delivery.receivedAt, timestamp);
    assert.deepStrictEqual(duplicate.delivery.payload, { text: "hello", count: 1 });

    yield* repository.insertDeliveryIfNew({
      id: BotConnectionDeliveryId.make("del-2"),
      bindingId: bindingA.id,
      connectionId: connectionA.id,
      externalEventId: "evt-2",
      receivedAt: earlier,
      payload: null,
    });
    yield* repository.insertDeliveryIfNew({
      id: BotConnectionDeliveryId.make("del-3"),
      bindingId: bindingA.id,
      connectionId: connectionA.id,
      externalEventId: "evt-3",
      receivedAt: later,
      payload: { text: "queued" },
      state: "queued",
      nextAttemptAt: evenLater,
    });
    yield* repository.insertDeliveryIfNew({
      id: BotConnectionDeliveryId.make("del-b"),
      bindingId: bindingB.id,
      connectionId: connectionB.id,
      externalEventId: "evt-b",
      receivedAt: later,
      payload: { text: "other bot" },
    });

    yield* expectNotFound(
      repository.insertDeliveryIfNew({
        id: BotConnectionDeliveryId.make("del-wrong"),
        bindingId: bindingA.id,
        connectionId: connectionB.id,
        externalEventId: "evt-wrong",
        receivedAt: timestamp,
        payload: {},
      }),
      "binding",
    );
    yield* expectNotFound(
      repository.insertDeliveryIfNew({
        id: BotConnectionDeliveryId.make("del-missing"),
        bindingId: BotConnectionBindingId.make("missing"),
        connectionId: connectionA.id,
        externalEventId: "evt-missing",
        receivedAt: timestamp,
        payload: {},
      }),
      "binding",
    );

    const listed = yield* repository.listDeliveriesForAgent(agentA, 10);
    assert.deepStrictEqual(
      listed.map((row) => row.id),
      [
        BotConnectionDeliveryId.make("del-3"),
        BotConnectionDeliveryId.make("del-1"),
        BotConnectionDeliveryId.make("del-2"),
      ],
    );
    assert.deepStrictEqual(listed[0], {
      id: BotConnectionDeliveryId.make("del-3"),
      bindingId: bindingA.id,
      connectionId: connectionA.id,
      externalEventId: "evt-3",
      receivedAt: later,
      state: "queued",
      messageId: null,
      runId: null,
      attempts: 0,
      nextAttemptAt: evenLater,
      errorCode: null,
    });
    assert.deepStrictEqual(
      (yield* repository.listDeliveriesForAgent(agentA, 2)).map((row) => row.id),
      [BotConnectionDeliveryId.make("del-3"), BotConnectionDeliveryId.make("del-1")],
    );
    assert.deepStrictEqual(
      (yield* repository.listDeliveriesForAgent(agentB, 10)).map((row) => row.id),
      [BotConnectionDeliveryId.make("del-b")],
    );

    assert.deepStrictEqual(
      yield* repository.getDelivery(BotConnectionDeliveryId.make("del-1")),
      first.delivery,
    );
    assert.isNull(yield* repository.getDelivery(BotConnectionDeliveryId.make("missing")));
  }).pipe(Effect.provide(TestLayer)),
);

it.effect("claims due deliveries with leases and updates delivery state", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const repository = yield* BotConnectionRepository;
    const agentId = TaskAgentId.make("bot-claim-deliv");
    yield* seedBot(sql, agentId);
    const connection = yield* createConnection(repository, agentId, "conn-claim", "Claim");
    const binding = yield* repository.upsertBinding({
      id: BotConnectionBindingId.make("bind-claim"),
      connectionId: connection.id,
      publicHookId: "hook-claim",
      expectedRevision: 0,
      now: earlier,
    });

    const insert = (
      id: string,
      receivedAt: string,
      extra: {
        readonly state?: "received" | "queued" | "failed" | "completed";
        readonly nextAttemptAt?: string;
      } = {},
    ) =>
      repository.insertDeliveryIfNew({
        id: BotConnectionDeliveryId.make(id),
        bindingId: binding.id,
        connectionId: connection.id,
        externalEventId: `event-${id}`,
        receivedAt,
        payload: { id },
        ...extra,
      });

    yield* insert("d1", "2026-12-10T09:01:00.000Z");
    yield* insert("d2", "2026-12-10T09:02:00.000Z", {
      state: "queued",
      nextAttemptAt: "2026-12-10T10:04:00.000Z",
    });
    yield* insert("d3", "2026-12-10T09:03:00.000Z", { state: "failed" });
    yield* insert("d4", "2026-12-10T09:00:00.000Z", { state: "completed" });
    yield* insert("d5", "2026-12-10T09:02:00.000Z", {
      state: "queued",
      nextAttemptAt: timestamp,
    });

    const firstClaim = yield* repository.claimDueDeliveries(
      timestamp,
      "2026-12-10T10:10:00.000Z",
      10,
    );
    assert.deepStrictEqual(firstClaim.map((row) => row.id).sort(), [
      BotConnectionDeliveryId.make("d1"),
      BotConnectionDeliveryId.make("d3"),
      BotConnectionDeliveryId.make("d5"),
    ]);
    for (const row of firstClaim) {
      assert.strictEqual(row.state, "running");
      assert.strictEqual(row.attempts, 1);
      assert.strictEqual(row.leaseUntil, "2026-12-10T10:10:00.000Z");
      assert.isNull(row.nextAttemptAt);
    }
    assert.deepStrictEqual(
      (yield* repository.getDelivery(BotConnectionDeliveryId.make("d2")))?.state,
      "queued",
    );
    assert.deepStrictEqual(
      (yield* repository.getDelivery(BotConnectionDeliveryId.make("d4")))?.state,
      "completed",
    );

    assert.deepStrictEqual(yield* repository.claimDueDeliveries(timestamp, later, 10), []);

    const nextClaim = yield* repository.claimDueDeliveries("2026-12-10T10:10:00.000Z", later, 1);
    assert.deepStrictEqual(
      nextClaim.map((row) => row.id),
      [BotConnectionDeliveryId.make("d2")],
    );
    assert.strictEqual(nextClaim[0]?.attempts, 1);
    assert.strictEqual(nextClaim[0]?.leaseUntil, later);

    assert.deepStrictEqual(
      yield* repository.claimDueDeliveries("2026-12-10T10:10:00.000Z", later, 10),
      [],
    );

    const completed = yield* repository.updateDeliveryState(BotConnectionDeliveryId.make("d1"), {
      state: "completed",
      messageId: "msg-1",
      runId: "run-1",
      leaseUntil: null,
      nextAttemptAt: null,
      errorCode: null,
    });
    assert.strictEqual(completed.state, "completed");
    assert.strictEqual(completed.messageId, "msg-1");
    assert.strictEqual(completed.runId, "run-1");
    assert.strictEqual(completed.leaseUntil, null);
    assert.strictEqual(completed.attempts, 1);

    yield* expectConflict(
      repository.updateDeliveryState(BotConnectionDeliveryId.make("d5"), {
        state: "failed",
        expectedLeaseUntil: later,
      }),
      "lease",
    );

    const failed = yield* repository.updateDeliveryState(BotConnectionDeliveryId.make("d5"), {
      state: "failed",
      nextAttemptAt: evenLater,
      errorCode: "E_TIMEOUT",
      expectedLeaseUntil: "2026-12-10T10:10:00.000Z",
    });
    assert.strictEqual(failed.state, "failed");
    assert.strictEqual(failed.errorCode, "E_TIMEOUT");
    assert.strictEqual(failed.nextAttemptAt, evenLater);
    assert.strictEqual(failed.leaseUntil, "2026-12-10T10:10:00.000Z");
    assert.strictEqual(failed.attempts, 1);

    yield* expectNotFound(
      repository.updateDeliveryState(BotConnectionDeliveryId.make("missing"), { state: "failed" }),
      "delivery",
    );
  }).pipe(Effect.provide(TestLayer)),
);

it.effect("inserts idempotent outbox rows, claims due work, and transitions status", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const repository = yield* BotConnectionRepository;
    const agentA = TaskAgentId.make("bot-outbox-a");
    const agentB = TaskAgentId.make("bot-outbox-b");
    yield* seedBot(sql, agentA);
    yield* seedBot(sql, agentB);
    const connection = yield* createConnection(repository, agentA, "conn-outbox", "Outbox");
    const secondConnection = yield* createConnection(
      repository,
      agentA,
      "conn-outbox-2",
      "Outbox 2",
    );
    const otherConnection = yield* createConnection(
      repository,
      agentB,
      "conn-outbox-b",
      "Outbox B",
    );

    const first = yield* repository.insertOutboxIfNew({
      id: BotConnectionOutboxId.make("out-1"),
      connectionId: connection.id,
      operation: "sendMessage",
      idempotencyKey: "key-1",
      requestArgs: { channel: "C1", text: "hello" },
      now: earlier,
    });
    assert.isTrue(first.inserted);
    assert.deepStrictEqual(first.outbox, {
      id: BotConnectionOutboxId.make("out-1"),
      connectionId: connection.id,
      deliveryId: null,
      originRunId: null,
      operation: "sendMessage",
      idempotencyKey: "key-1",
      status: "pending",
      attempts: 0,
      nextAttemptAt: null,
      externalResultId: null,
      requestArgs: { channel: "C1", text: "hello" },
      createdAt: earlier,
      updatedAt: earlier,
    });

    const duplicate = yield* repository.insertOutboxIfNew({
      id: BotConnectionOutboxId.make("out-dup"),
      connectionId: connection.id,
      operation: "sendMessage",
      idempotencyKey: "key-1",
      requestArgs: { channel: "C1", text: "different" },
      now: timestamp,
    });
    assert.isFalse(duplicate.inserted);
    assert.strictEqual(duplicate.outbox.id, BotConnectionOutboxId.make("out-1"));
    assert.deepStrictEqual(duplicate.outbox.requestArgs, { channel: "C1", text: "hello" });

    const otherConnectionOutbox = yield* repository.insertOutboxIfNew({
      id: BotConnectionOutboxId.make("out-other"),
      connectionId: otherConnection.id,
      operation: "sendMessage",
      idempotencyKey: "key-1",
      requestArgs: {},
      nextAttemptAt: "2026-12-10T10:09:00.000Z",
      now: timestamp,
    });
    assert.isTrue(otherConnectionOutbox.inserted);

    yield* repository.insertOutboxIfNew({
      id: BotConnectionOutboxId.make("out-2"),
      connectionId: connection.id,
      operation: "sendMessage",
      idempotencyKey: "key-2",
      requestArgs: {},
      nextAttemptAt: "2026-12-10T10:05:00.000Z",
      now: timestamp,
    });
    yield* repository.insertOutboxIfNew({
      id: BotConnectionOutboxId.make("out-3"),
      connectionId: connection.id,
      operation: "sendMessage",
      idempotencyKey: "key-3",
      requestArgs: {},
      status: "approved",
      now: timestamp,
    });
    yield* repository.insertOutboxIfNew({
      id: BotConnectionOutboxId.make("out-4"),
      connectionId: connection.id,
      operation: "sendMessage",
      idempotencyKey: "key-4",
      requestArgs: {},
      status: "awaiting-approval",
      now: earlier,
    });
    yield* repository.insertOutboxIfNew({
      id: BotConnectionOutboxId.make("out-5"),
      connectionId: connection.id,
      operation: "sendMessage",
      idempotencyKey: "key-5",
      requestArgs: {},
      nextAttemptAt: timestamp,
      now: earlier,
    });
    yield* repository.insertOutboxIfNew({
      id: BotConnectionOutboxId.make("out-6"),
      connectionId: secondConnection.id,
      operation: "sendMessage",
      idempotencyKey: "key-6",
      requestArgs: {},
      now: secondConnection.createdAt,
    });

    const limited = yield* repository.claimDueOutbox(timestamp, 1);
    assert.strictEqual(limited.length, 1);
    assert.strictEqual(limited[0]?.id, BotConnectionOutboxId.make("out-1"));
    assert.strictEqual(limited[0]?.claimedFrom, "pending");
    assert.strictEqual(limited[0]?.status, "sending");
    assert.strictEqual(limited[0]?.attempts, 1);
    assert.isNull(limited[0]?.nextAttemptAt);
    assert.strictEqual(limited[0]?.updatedAt, timestamp);

    const rest = yield* repository.claimDueOutbox(timestamp, 10);
    assert.deepStrictEqual(rest.map((row) => row.id).sort(), [
      BotConnectionOutboxId.make("out-3"),
      BotConnectionOutboxId.make("out-5"),
      BotConnectionOutboxId.make("out-6"),
    ]);
    const claimedFrom = new Map(rest.map((row) => [row.id, row.claimedFrom]));
    assert.strictEqual(claimedFrom.get(BotConnectionOutboxId.make("out-3")), "approved");
    assert.strictEqual(claimedFrom.get(BotConnectionOutboxId.make("out-5")), "pending");
    assert.strictEqual(claimedFrom.get(BotConnectionOutboxId.make("out-6")), "pending");

    assert.deepStrictEqual(yield* repository.claimDueOutbox(timestamp, 10), []);
    assert.strictEqual(
      (yield* repository.getOutbox(BotConnectionOutboxId.make("out-4")))?.status,
      "awaiting-approval",
    );

    const laterClaim = yield* repository.claimDueOutbox("2026-12-10T10:06:00.000Z", 10);
    assert.deepStrictEqual(
      laterClaim.map((row) => row.id),
      [BotConnectionOutboxId.make("out-2")],
    );

    const sent = yield* repository.transitionOutbox({
      outboxId: first.outbox.id,
      connectionId: connection.id,
      expectedStatus: "sending",
      status: "sent",
      externalResultId: "ext-1",
      now: later,
    });
    assert.strictEqual(sent?.status, "sent");
    assert.strictEqual(sent?.externalResultId, "ext-1");
    assert.strictEqual(sent?.attempts, 1);
    assert.strictEqual(sent?.updatedAt, later);
    assert.isNull(
      yield* repository.transitionOutbox({
        outboxId: first.outbox.id,
        connectionId: connection.id,
        expectedStatus: "pending",
        status: "sent",
        now: evenLater,
      }),
    );
    assert.isNull(
      yield* repository.transitionOutbox({
        outboxId: BotConnectionOutboxId.make("out-5"),
        connectionId: secondConnection.id,
        expectedStatus: "sending",
        status: "failed",
        now: evenLater,
      }),
    );

    const failed = yield* repository.transitionOutbox({
      outboxId: BotConnectionOutboxId.make("out-5"),
      connectionId: connection.id,
      expectedStatus: "sending",
      status: "failed",
      now: later,
    });
    assert.strictEqual(failed?.status, "failed");
    assert.strictEqual(failed?.attempts, 1);
    const retried = yield* repository.transitionOutbox({
      outboxId: BotConnectionOutboxId.make("out-5"),
      connectionId: connection.id,
      expectedStatus: "failed",
      status: "sending",
      now: evenLater,
    });
    assert.strictEqual(retried?.status, "sending");
    assert.strictEqual(retried?.attempts, 2);

    const rejected = yield* repository.updateOutboxStatus(BotConnectionOutboxId.make("out-3"), {
      status: "rejected",
      now: evenLater,
    });
    assert.strictEqual(rejected.status, "rejected");
    assert.strictEqual(rejected.attempts, 1);
    assert.strictEqual(rejected.updatedAt, evenLater);
    assert.isNull(rejected.externalResultId);

    const updated = yield* repository.updateOutboxStatus(BotConnectionOutboxId.make("out-5"), {
      status: "failed",
      attempts: 3,
      nextAttemptAt: evenLater,
      externalResultId: "ext-2",
      now: evenLater,
    });
    assert.strictEqual(updated.status, "failed");
    assert.strictEqual(updated.attempts, 3);
    assert.strictEqual(updated.nextAttemptAt, evenLater);
    assert.strictEqual(updated.externalResultId, "ext-2");
    assert.strictEqual(updated.updatedAt, evenLater);

    yield* expectConflict(
      repository.updateOutboxStatus(BotConnectionOutboxId.make("out-3"), {
        status: "sent",
        expectedStatus: "pending",
        now: evenLater,
      }),
      "status",
    );
    yield* expectNotFound(
      repository.updateOutboxStatus(BotConnectionOutboxId.make("missing"), {
        status: "sent",
        now: evenLater,
      }),
      "outbox",
    );
    yield* expectConflict(
      repository.updateOutboxStatus(BotConnectionOutboxId.make("missing"), {
        status: "sent",
        expectedStatus: "pending",
        now: evenLater,
      }),
      "status",
    );

    const listed = yield* repository.listOutboxForAgent(agentA, 10);
    assert.deepStrictEqual(
      listed.map((row) => row.id),
      [
        BotConnectionOutboxId.make("out-3"),
        BotConnectionOutboxId.make("out-5"),
        BotConnectionOutboxId.make("out-1"),
        BotConnectionOutboxId.make("out-2"),
        BotConnectionOutboxId.make("out-6"),
        BotConnectionOutboxId.make("out-4"),
      ],
    );
    assert.deepStrictEqual(
      (yield* repository.listOutboxForAgent(agentA, 2)).map((row) => row.id),
      [BotConnectionOutboxId.make("out-3"), BotConnectionOutboxId.make("out-5")],
    );
    assert.deepStrictEqual(
      (yield* repository.listOutboxForAgent(agentB, 10)).map((row) => row.id),
      [BotConnectionOutboxId.make("out-other")],
    );
    assert.isNull(yield* repository.getOutbox(BotConnectionOutboxId.make("missing")));
  }).pipe(Effect.provide(TestLayer)),
);

const seedApprovalHistory = Effect.fn("BotConnectionRepository.test.seedApprovalHistory")(
  function* () {
    const sql = yield* SqlClient.SqlClient;
    const repository = yield* BotConnectionRepository;
    const agentId = TaskAgentId.make("bot-approvals");
    yield* seedBot(sql, agentId);
    const connection = yield* createConnection(repository, agentId, "conn-a", "Team");
    const approval = {
      id: BotConnectionOutboxId.make("oldest"),
      connectionId: connection.id,
      operation: "messages.send",
      idempotencyKey: "approval",
      requestArgs: { text: "private" },
      status: "awaiting-approval",
      now: earlier,
    } as const;
    yield* repository.insertOutboxIfNew(approval);
    yield* sql`INSERT INTO bot_connection_outbox ${sql.insert(
      Arr.makeBy(205, (i) => ({
        id: `sent-${i}`,
        connection_id: connection.id,
        operation: "messages.send",
        idempotency_key: `sent-${i}`,
        request_json: "{}",
        status: "sent",
        created_at: timestamp,
        updated_at: timestamp,
      })),
    )}`;
    return { sql, repository, agentId, approval };
  },
);

it.effect("lists a newly ambiguous approval ahead of 205 writes created after it", () =>
  Effect.gen(function* () {
    const { repository, agentId, approval } = yield* seedApprovalHistory();
    const decided = yield* repository.transitionOutbox({
      connectionId: approval.connectionId,
      outboxId: approval.id,
      expectedStatus: "awaiting-approval",
      status: "ambiguous",
      now: later,
    });
    assert.equal(decided?.createdAt, earlier);
    assert.equal(decided?.updatedAt, later);
    for (const limit of [30, 200]) {
      const history = yield* repository.listOutboxForAgent(agentId, limit);
      assert.lengthOf(history, limit);
      assert.deepInclude(history[0], { id: approval.id, status: "ambiguous" });
    }
  }).pipe(Effect.provide(TestLayer)),
);

it.effect("keeps an agent's oldest approvals visible past 205 newer sent writes", () =>
  Effect.gen(function* () {
    const { sql, repository, agentId, approval } = yield* seedApprovalHistory();
    const other = TaskAgentId.make("bot-other");
    yield* seedBot(sql, other);
    const second = yield* createConnection(repository, other, "conn-b", "Team");
    yield* repository.insertOutboxIfNew({
      ...approval,
      id: BotConnectionOutboxId.make("other"),
      connectionId: second.id,
    });
    const recent = yield* repository.listOutboxForAgent(agentId, 200);
    assert.lengthOf(recent, 200);
    assert.isTrue(recent.every((row) => row.status === "sent"));
    const pending = yield* repository.listPendingApprovalsForAgent(agentId);
    assert.deepStrictEqual(
      pending.map((row) => row.id),
      [approval.id],
    );
    assert.notInclude(JSON.stringify(pending), "private");
    yield* repository.insertOutboxIfNew({
      ...approval,
      id: BotConnectionOutboxId.make("latest"),
      idempotencyKey: "newer",
      now: later,
    });
    assert.deepStrictEqual(yield* repository.listPendingApprovalsForAgent(agentId, 1), pending);
    assert.deepStrictEqual(
      (yield* repository.listPendingApprovalsForAgent(agentId)).map((row) => row.id),
      ["oldest", "latest"],
    );
    yield* sql`UPDATE bot_connection_outbox SET status = 'awaiting-approval' WHERE status = 'sent'`;
    assert.lengthOf(yield* repository.listPendingApprovalsForAgent(agentId), 207);
  }).pipe(Effect.provide(TestLayer)),
);

it.effect("validates outbox delivery ownership before inserting", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const repository = yield* BotConnectionRepository;
    const agentId = TaskAgentId.make("bot-outbox-delivery");
    yield* seedBot(sql, agentId);
    const connection = yield* createConnection(repository, agentId, "conn-od-1", "One");
    const other = yield* createConnection(repository, agentId, "conn-od-2", "Two");
    const binding = yield* repository.upsertBinding({
      id: BotConnectionBindingId.make("bind-od"),
      connectionId: connection.id,
      publicHookId: "hook-od",
      expectedRevision: 0,
      now: earlier,
    });
    const delivery = yield* repository.insertDeliveryIfNew({
      id: BotConnectionDeliveryId.make("del-od"),
      bindingId: binding.id,
      connectionId: connection.id,
      externalEventId: "evt-od",
      receivedAt: earlier,
      payload: {},
    });

    const linked = yield* repository.insertOutboxIfNew({
      id: BotConnectionOutboxId.make("out-linked"),
      connectionId: connection.id,
      deliveryId: delivery.delivery.id,
      originRunId: "run-1",
      operation: "reply",
      idempotencyKey: "key-linked",
      requestArgs: { text: "hi" },
      now: timestamp,
    });
    assert.isTrue(linked.inserted);
    assert.strictEqual(linked.outbox.deliveryId, delivery.delivery.id);
    assert.strictEqual(linked.outbox.originRunId, "run-1");

    yield* expectNotFound(
      repository.insertOutboxIfNew({
        id: BotConnectionOutboxId.make("out-wrong"),
        connectionId: other.id,
        deliveryId: delivery.delivery.id,
        operation: "reply",
        idempotencyKey: "key-wrong",
        requestArgs: {},
        now: timestamp,
      }),
      "delivery",
    );
    yield* expectNotFound(
      repository.insertOutboxIfNew({
        id: BotConnectionOutboxId.make("out-missing"),
        connectionId: connection.id,
        deliveryId: BotConnectionDeliveryId.make("missing-delivery"),
        operation: "reply",
        idempotencyKey: "key-missing",
        requestArgs: {},
        now: timestamp,
      }),
      "delivery",
    );
  }).pipe(Effect.provide(TestLayer)),
);

it.effect("appends audit entries and lists them newest first per agent", () =>
  Effect.gen(function* () {
    const repository = yield* BotConnectionRepository;
    const agentA = TaskAgentId.make("bot-audit-a");
    const agentB = TaskAgentId.make("bot-audit-b");
    const first = {
      id: BotConnectionAuditId.make("aud-1"),
      agentId: agentA,
      connectionId: BotConnectionId.make("conn-1"),
      threadId: ThreadId.make("thread-1"),
      runId: "run-1",
      action: "tools.call",
      outcome: "allowed" as const,
      errorCode: null,
      createdAt: earlier,
    };
    const second = {
      id: BotConnectionAuditId.make("aud-2"),
      agentId: agentA,
      connectionId: null,
      threadId: null,
      runId: null,
      action: "tools.call",
      outcome: "error" as const,
      errorCode: "E_FAILED",
      createdAt: timestamp,
    };
    const third = {
      id: BotConnectionAuditId.make("aud-3"),
      agentId: agentA,
      connectionId: BotConnectionId.make("conn-2"),
      threadId: ThreadId.make("thread-2"),
      runId: "run-2",
      action: "messages.send",
      outcome: "denied" as const,
      errorCode: "E_DENIED",
      createdAt: timestamp,
    };
    yield* repository.appendAudit(first);
    yield* repository.appendAudit(second);
    yield* repository.appendAudit(third);
    yield* repository.appendAudit({
      ...first,
      id: BotConnectionAuditId.make("aud-other"),
      agentId: agentB,
      createdAt: later,
    });

    assert.deepStrictEqual(yield* repository.listAuditForAgent(agentA, 10), [third, second, first]);
    assert.deepStrictEqual(yield* repository.listAuditForAgent(agentA, 2), [third, second]);
    assert.deepStrictEqual(
      (yield* repository.listAuditForAgent(agentB, 10)).map((entry) => entry.id),
      [BotConnectionAuditId.make("aud-other")],
    );
  }).pipe(Effect.provide(TestLayer)),
);
