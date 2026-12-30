import { assert, describe, it } from "@effect/vitest";
import {
  EnvironmentId,
  MessageId,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2Run,
  type OrchestrationV2ThreadProjection,
  type OrchestrationV2ThreadShell,
  ProjectId,
  ProviderInstanceId,
  RunId,
  ScheduledTaskId,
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
  TaskId,
} from "@t3tools/tasks-contracts/v1";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";
import {
  McpInvocationContext,
  runExperimentalFeatureMigrations,
  ThreadManagementService,
} from "../../../../apps/server/src/extensionApi.ts";
import { TASK_MIGRATION_CONTRIBUTION } from "../persistence/migrations/index.ts";
import { externalConversationThreadId } from "./BotConnectionDelivery.ts";
import * as Owner from "./BotConnectionOwner.ts";
import {
  authorizeConnectionAccess,
  authorizeConnectionAccessEffect,
  type ConnectionAccessInput,
  resolveAgentToolPolicyDecision,
} from "./BotConnectionPolicy.ts";

const agentId = TaskAgentId.make("bot-a");
const other = TaskAgentId.make("bot-b");
const projectId = ProjectId.make("project");
const chatId = ThreadId.make("permanent-chat");
const groupId = "group";
const taskId = TaskId.make("bot-task:bot-a:1");
const taskRun = TaskAgentRunId.make("task-run");
const connectionId = BotConnectionId.make("connection");
const bindingId = BotConnectionBindingId.make("binding");
const deliveryId = BotConnectionDeliveryId.make("delivery");
const turn = {
  agentId,
  projectId,
  archived: false,
  runtimeMode: "full-access",
  isReadOnlyTurn: false,
} as const;
const chat = { ...turn, kind: "bot-chat", isWelcomeTurn: false } as const;
const task = {
  ...turn,
  kind: "bot-task",
  taskProjectId: projectId,
  taskId,
  runId: taskRun,
  isSharedGroupTask: false,
  provenanceVerified: true,
} as const;
const routine = { ...turn, kind: "bot-routine", scheduleOwnerAgentId: agentId } as const;
const chief = {
  ...turn,
  kind: "bot-group-chief",
  groupId,
  isCurrentChief: true,
  userRootedDispatch: true,
} as const;
const replyDestination = {
  externalAccountId: "team",
  externalChannelId: "channel",
  externalThreadId: "thread",
};
const inbound = {
  kind: "bot-inbound",
  agentId,
  connectionId,
  bindingId,
  deliveryId,
  archived: false,
  replyPolicy: "auto-reply",
  ...replyDestination,
} as const;
const permissions: BotConnectionPermissions = {
  scopes: ["chat", "task", "routine", "group", "inbound"],
  allowedGroupIds: [groupId],
  allowedDestinations: [],
  operations: [],
  writes: "allow",
};
const connection = { id: connectionId, agentId, enabled: true, permissions };
const decide = (
  owner: Owner.BotExecutionContext,
  overrides: Partial<BotConnectionPermissions> = {},
  request: Omit<ConnectionAccessInput, "owner" | "connection"> = {},
) =>
  authorizeConnectionAccess({
    owner,
    connection: { ...connection, permissions: { ...permissions, ...overrides } },
    ...request,
  });

describe("connection isolation", () => {
  it.each([
    [chat, "chat"],
    [task, "task"],
    [routine, "routine"],
    [chief, "group"],
    [inbound, "inbound"],
  ] as const)("requires the matching scope for %s", (owner, scope) => {
    assert.equal(decide(owner, { scopes: [scope] }).decision, "allow");
    assert.deepStrictEqual(
      decide(owner, { scopes: permissions.scopes.filter((s) => s !== scope) }),
      { decision: "deny", code: "SCOPE_DENIED" },
    );
  });

  it.each([
    ["ordinary chat", { kind: "ordinary-chat" }],
    ["spawned child", { kind: "spawned-child" }],
    ["welcome turn", { ...chat, isWelcomeTurn: true }],
    [
      "peer or mention",
      { kind: "peer-or-mention", originThreadId: chatId, targetAgentId: agentId },
    ],
    ["member answering a peer", { kind: "bot-group-member-peer", agentId, groupId }],
    ["task in another project", { ...task, taskProjectId: ProjectId.make("different") }],
    ["unverified assignment", { ...task, provenanceVerified: false }],
    ["shared group task", { ...task, isSharedGroupTask: true }],
    ["another bot's routine", { ...routine, scheduleOwnerAgentId: other }],
    ["missing schedule owner", { ...routine, scheduleOwnerAgentId: null }],
    ["replaced chief", { ...chief, isCurrentChief: false }],
    ["dispatch without a user brief", { ...chief, userRootedDispatch: false }],
    ["different group", { ...chief, groupId: "elsewhere" }],
    ["planner turn", { ...chat, isReadOnlyTurn: true }],
    ["read-only runtime", { ...task, runtimeMode: "read-only" }],
    ["read-only inbound turn", { ...inbound, isReadOnlyTurn: true }],
  ] as const)("withholds even discovery and approved writes from a %s", (_, owner) => {
    assert.equal(decide(owner).decision, "deny");
    assert.equal(
      decide(owner, {}, { operation: "slack.send_message", readOnly: false }).decision,
      "deny",
    );
  });

  it("requires a group grant even when the group list is empty", () => {
    assert.equal(decide(chief, { allowedGroupIds: [] }).decision, "deny");
  });

  it("refuses archived owners, guessed connection ids, and disabled connections before use", () => {
    assert.deepStrictEqual(decide({ ...chat, archived: true }), {
      decision: "deny",
      code: "BOT_ARCHIVED",
    });
    const using = (change: Partial<ConnectionAccessInput["connection"]>) =>
      authorizeConnectionAccess({ owner: chat, connection: { ...connection, ...change } });
    assert.deepStrictEqual(using({ agentId: other }), {
      decision: "deny",
      code: "CROSS_BOT_DENIED",
    });
    assert.deepStrictEqual(using({ enabled: false }), {
      decision: "deny",
      code: "CONNECTION_DISABLED",
    });
    assert.deepStrictEqual(using({ status: "disabled" }), {
      decision: "deny",
      code: "CONNECTION_DISABLED",
    });
    assert.equal(using({ projectId: ProjectId.make("other") }).decision, "deny");
  });

  it("matches complete names, namespace wildcards and exact destinations independently", () => {
    const rules = { operations: ["slack.*", "issues.read"], allowedDestinations: ["channel"] };
    const check = (operation: string, destination = "channel") =>
      decide(chat, rules, { operation, readOnly: true, destination });
    assert.equal(check("slack.read_messages").decision, "allow");
    assert.equal(check("issues.read").decision, "allow");
    for (const op of ["slack", "slack.", "slackish.read", "issues.read.more", "issues.write"])
      assert.deepStrictEqual(check(op), { decision: "deny", code: "OPERATION_DENIED" });
    assert.deepStrictEqual(check("slack.read_messages", "channel-2"), {
      decision: "deny",
      code: "DESTINATION_DENIED",
    });
    assert.equal(decide(chat, rules).decision, "allow");
  });

  it.each([
    ["deny", "deny"],
    ["ask", "ask-approval"],
    ["allow", "allow"],
  ] as const)("applies the %s policy only to writes", (writes, expected) => {
    const request = { operation: "slack.send_message", readOnly: false };
    const result = decide(chat, { writes }, request);
    assert.equal(result.decision, expected);
    if (result.decision === "deny") assert.equal(result.code, "WRITES_DENIED");
    assert.equal(decide(chat, { writes }, { operation: "unknown" }).decision, expected);
    assert.equal(
      decide(chat, { writes }, { operation: "slack.read_messages", readOnly: true }).decision,
      "allow",
    );
  });
});

describe("inbound authority", () => {
  const reply = { operation: "slack.reply_thread", bindingId, replyDestination, readOnly: false };
  it("limits the bot to the original connection, binding and permitted operations", () => {
    const owner = { ...inbound, bindingOperations: ["slack.reply_thread", "slack.read_thread"] };
    assert.equal(decide(owner, {}, reply).decision, "allow");
    assert.equal(
      decide(owner, {}, { operation: "slack.read_thread", readOnly: true }).decision,
      "allow",
    );
    assert.equal(decide(owner, {}, { ...reply, operation: "slack.send_message" }).decision, "deny");
    assert.equal(decide(owner, { operations: ["slack.read_thread"] }, reply).decision, "deny");
    assert.equal(
      decide({ ...owner, connectionId: BotConnectionId.make("other") }, {}, reply).decision,
      "deny",
    );
    assert.equal(
      decide(owner, {}, { ...reply, bindingId: BotConnectionBindingId.make("other") }).decision,
      "deny",
    );
    assert.equal(
      decide(inbound, {}, { operation: "slack.search_messages", readOnly: true }).decision,
      "deny",
    );
    assert.equal(decide({ ...inbound, replyPolicy: "inbox" }, {}, reply).decision, "deny");
    assert.equal(decide(chat, {}, reply).decision, "deny");
  });

  it("checks the entire reply address and write policy, including replies with no thread", () => {
    assert.equal(decide(inbound, {}, reply).decision, "allow");
    assert.equal(decide(inbound, { writes: "ask" }, reply).decision, "ask-approval");
    assert.equal(
      decide(inbound, { writes: "deny" }, { ...reply, readOnly: true }).decision,
      "deny",
    );
    assert.equal(decide(inbound, { allowedDestinations: ["elsewhere"] }, reply).decision, "deny");
    assert.equal(decide(inbound, {}, { ...reply, destination: "elsewhere" }).decision, "deny");
    assert.equal(
      decide(inbound, {}, { operation: reply.operation, readOnly: false }).decision,
      "deny",
    );
    for (const change of [
      { externalAccountId: "other" },
      { externalChannelId: "other" },
      { externalThreadId: "other" },
      { externalThreadId: null },
    ]) {
      assert.equal(
        decide(
          inbound,
          {},
          {
            ...reply,
            replyDestination: { ...replyDestination, ...change },
          },
        ).decision,
        "deny",
      );
    }
    const unthreaded = { ...inbound, externalThreadId: null };
    assert.equal(decide(unthreaded, {}, reply).decision, "deny");
    assert.equal(
      decide(
        unthreaded,
        {},
        {
          ...reply,
          replyDestination: { ...replyDestination, externalThreadId: null },
        },
      ).decision,
      "allow",
    );
  });
});

describe("provider tool isolation", () => {
  const policy = {
    owner: chat,
    policyRevision: 7,
    connectionRevisionSum: 11,
    links: [
      { serverName: "approved", enabled: true, digestMatches: true },
      { serverName: "disabled", enabled: false, digestMatches: true },
      { serverName: "changed", enabled: true, digestMatches: false },
    ],
  };
  const dedicated = {
    suppressConfiguredServers: true,
    suppressNativeServers: true,
    allowedConfiguredServerNames: [],
    requireStrictIsolation: true,
  };
  it("leaves ordinary threads alone and always isolates inbound turns", () => {
    assert.isNull(
      resolveAgentToolPolicyDecision({
        ...policy,
        owner: { kind: "ordinary-chat" },
        policyMode: "dedicated",
      }),
    );
    for (const policyMode of ["dedicated", "selected", "inherit"] as const) {
      assert.deepInclude(
        resolveAgentToolPolicyDecision({ ...policy, policyMode, owner: inbound }),
        dedicated,
      );
    }
    assert.deepInclude(
      resolveAgentToolPolicyDecision({ ...policy, policyMode: "dedicated" }),
      dedicated,
    );
    assert.deepInclude(resolveAgentToolPolicyDecision({ ...policy, policyMode: "inherit" }), {
      suppressConfiguredServers: false,
      suppressNativeServers: false,
      allowedConfiguredServerNames: null,
      requireStrictIsolation: false,
    });
  });

  it("withholds drifted and disabled links and invalidates the session when access changes", () => {
    const selected = { ...policy, policyMode: "selected" } as const;
    const result = resolveAgentToolPolicyDecision(selected);
    assert.deepInclude(result, {
      suppressConfiguredServers: false,
      suppressNativeServers: true,
      allowedConfiguredServerNames: ["approved"],
      requireStrictIsolation: true,
    });
    const drift = resolveAgentToolPolicyDecision({
      ...selected,
      links: selected.links.map((link) => ({ ...link, digestMatches: false })),
    });
    assert.deepStrictEqual(drift?.allowedConfiguredServerNames, []);
    assert.notEqual(drift?.revision, result?.revision);
    for (const change of [{ policyRevision: 8 }, { connectionRevisionSum: 12 }])
      assert.notEqual(
        resolveAgentToolPolicyDecision({ ...selected, ...change })?.revision,
        result?.revision,
      );
  });
});

const database = NodeSqliteClient.layer({ filename: ":memory:" });
const setup = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* runExperimentalFeatureMigrations([TASK_MIGRATION_CONTRIBUTION]);
  for (const [agent, thread] of [
    [agentId, chatId],
    [other, "other-chat"],
  ] as const) {
    yield* sql`INSERT INTO task_agents (id, name, enabled, start_statuses_json, start_tags_json,
      config_json, created_at, updated_at) VALUES (${agent}, ${agent}, 1, '[]', '[]', '{}', 'now', 'now')`;
    yield* sql`INSERT INTO bots (agent_id, thread_id, project_id, allowed_projects_json)
      VALUES (${agent}, ${thread}, ${projectId}, '["project"]')`;
  }
  const runs = new Map<ThreadId, ReadonlyArray<OrchestrationV2Run>>();
  const messages = new Map<ThreadId, OrchestrationV2ConversationMessage>();
  const shells = new Map<ThreadId, Partial<OrchestrationV2ThreadShell>>();
  const start = (
    threadId: ThreadId,
    id: string,
    message: Partial<OrchestrationV2ConversationMessage> = {},
    continued = false,
  ) => {
    const userMessageId = MessageId.make(id);
    const run = {
      threadId,
      id: RunId.make(`run:${threadId}`),
      userMessageId,
      status: "running",
      providerInstanceId: ProviderInstanceId.make("codex"),
    } as OrchestrationV2Run;
    messages.set(threadId, {
      id: userMessageId,
      threadId,
      runId: run.id,
      role: "user",
      createdBy: "user",
      creationSource: "web",
      ...message,
    } as OrchestrationV2ConversationMessage);
    runs.set(
      threadId,
      continued
        ? [
            { ...run, status: "completed" },
            {
              ...run,
              id: RunId.make("resume"),
              userMessageId: MessageId.make("resume"),
              restartContinuationOfRunId: run.id,
            },
          ]
        : [run],
    );
    return run;
  };
  const threads: Pick<
    ThreadManagementService["Service"],
    "getThreadShell" | "getThreadRecords" | "getMessagesById"
  > = {
    getThreadShell: (threadId) =>
      Effect.succeed({
        id: threadId,
        projectId,
        archivedAt: null,
        deletedAt: null,
        activeRunId: null,
        lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
        forkedFrom: null,
        interactionMode: "default",
        runtimeMode: "full-access",
        ...shells.get(threadId),
      } as OrchestrationV2ThreadShell),
    getThreadRecords: (threadId) =>
      Effect.succeed({
        runs: runs.get(threadId) ?? [],
      } as OrchestrationV2ThreadProjection),
    getMessagesById: (threadId, ids) => {
      const message = messages.get(threadId);
      return Effect.succeed(
        new Map(message && ids.includes(message.id) ? [[message.id, message]] : []),
      );
    },
  };
  const resolver = yield* Owner.makeBotConnectionOwnerResolver().pipe(
    Effect.provideService(ThreadManagementService, threads as ThreadManagementService["Service"]),
  );
  const authorize = (threadId: ThreadId) =>
    authorizeConnectionAccessEffect({ threadId, connection }).pipe(
      Effect.provideService(Owner.BotConnectionOwnerResolver, resolver),
    );
  return { sql, start, shells, runs, resolve: resolver.resolve, authorize };
});

const serverMessage = { createdBy: "agent", creationSource: "server" } as const;

describe("authoritative bot ownership", () => {
  it.effect(
    "checks the authenticated MCP caller and rejects missing or ambiguous turn origins",
    () =>
      Effect.gen(function* () {
        const { start, resolve, runs } = yield* setup;
        const active = start(chatId, "hello");
        const caller = {
          environmentId: EnvironmentId.make("environment"),
          capabilities: new Set(["orchestration"] as const),
          issuedAt: 0,
          requestNamespace: "request",
          thread: {
            threadId: chatId,
            providerSessionId: "session",
            providerInstanceId: active.providerInstanceId,
          },
          client: undefined,
        };
        const use = (thread: McpInvocationContext["Service"]["thread"]) =>
          resolve({ threadId: chatId }).pipe(
            Effect.provideService(McpInvocationContext, { ...caller, thread }),
          );
        assert.deepStrictEqual(yield* use(caller.thread), { ...chat, logicalTurnId: active.id });
        yield* Effect.flip(
          resolve({ threadId: chatId, runId: active.id, approvalReplay: true }).pipe(
            Effect.provideService(McpInvocationContext, caller),
          ),
        );
        assert.equal((yield* use({ ...caller.thread, subagent: true })).kind, "spawned-child");
        yield* Effect.flip(use(undefined));
        yield* Effect.flip(use({ ...caller.thread, threadId: ThreadId.make("unrelated") }));
        yield* Effect.flip(
          use({ ...caller.thread, providerInstanceId: ProviderInstanceId.make("other") }),
        );
        runs.set(chatId, [active, { ...active, id: RunId.make("also-active") }]);
        yield* Effect.flip(use(caller.thread));
        runs.set(chatId, [{ ...active, manualContinuationOfRunId: RunId.make("missing") }]);
        yield* Effect.flip(use(caller.thread));
        const withoutRun = start(chatId, "original-message", { runId: null }, true);
        assert.deepStrictEqual(yield* use(caller.thread), {
          ...chat,
          logicalTurnId: withoutRun.userMessageId,
        });
      }).pipe(Effect.provide(database)),
  );

  it.effect(
    "looks up the live bot each time and never follows a sender or a caller's agent id",
    () =>
      Effect.gen(function* () {
        const { sql, start, shells, runs, resolve, authorize } = yield* setup;
        const run = start(chatId, "hello");
        const forged = { threadId: chatId, agentId: other };
        assert.deepStrictEqual(yield* resolve(forged), { ...chat, logicalTurnId: run.id });
        assert.equal((yield* authorize(chatId)).decision, "allow");
        assert.equal((yield* resolve({ threadId: chatId, subagent: true })).kind, "spawned-child");
        yield* Effect.flip(resolve({ threadId: chatId, runId: RunId.make("previous") }));
        const child = ThreadId.make("independent");
        assert.equal((yield* resolve({ threadId: child })).kind, "ordinary-chat");
        const parent = ThreadId.make("ordinary-parent");
        for (const relationshipToParent of ["fork", "subagent"] as const) {
          shells.set(child, {
            lineage: { parentThreadId: parent, rootThreadId: parent, relationshipToParent },
          });
          assert.equal((yield* resolve({ threadId: child })).kind, "ordinary-chat");
          shells.set(child, {
            lineage: { parentThreadId: chatId, rootThreadId: chatId, relationshipToParent },
          });
          assert.equal((yield* resolve({ threadId: child })).kind, "spawned-child");
        }
        shells.delete(child);
        yield* sql`INSERT INTO bot_senders VALUES (${child}, ${chatId})`;
        assert.equal((yield* resolve({ threadId: child })).kind, "spawned-child");
        shells.set(chatId, { interactionMode: "plan" });
        assert.equal((yield* authorize(chatId)).decision, "deny");
        shells.delete(chatId);
        yield* sql`UPDATE task_agents SET enabled = 0 WHERE id = ${agentId}`;
        assert.deepStrictEqual(yield* authorize(chatId), {
          decision: "deny",
          code: "BOT_ARCHIVED",
        });
        yield* sql`UPDATE task_agents SET enabled = 1, archived_at = 'now' WHERE id = ${agentId}`;
        assert.deepStrictEqual(yield* authorize(chatId), {
          decision: "deny",
          code: "BOT_ARCHIVED",
        });
        runs.set(chatId, [{ ...run, status: "completed" }]);
        yield* Effect.flip(resolve({ threadId: chatId }));
      }).pipe(Effect.provide(database)),
  );

  it.effect("keeps the original mention, peer or welcome restriction through a restart", () =>
    Effect.gen(function* () {
      const { sql, start, resolve, authorize } = yield* setup;
      start(chatId, "ordinary-id", {}, true);
      yield* sql`INSERT INTO bot_mentions
        (message_id, agent_id, bot_thread_id, origin_thread_id, context, created_at)
        VALUES ('ordinary-id', ${agentId}, ${chatId}, 'from-elsewhere', '{}', 'now')`;
      assert.deepStrictEqual(yield* resolve({ threadId: chatId }), {
        kind: "peer-or-mention",
        targetAgentId: agentId,
        originThreadId: ThreadId.make("from-elsewhere"),
      });
      start(chatId, "bot-peer:ask", { senderThreadId: ThreadId.make("another") }, true);
      assert.equal((yield* resolve({ threadId: chatId })).kind, "peer-or-mention");
      start(chatId, "bot-welcome:first", {}, true);
      assert.deepInclude(yield* resolve({ threadId: chatId }), {
        kind: "bot-chat",
        isWelcomeTurn: true,
      });
      assert.equal((yield* authorize(chatId)).decision, "deny");
    }).pipe(Effect.provide(database)),
  );

  it.effect(
    "requires a live matching worker assignment, root and sender even with matching task metadata",
    () =>
      Effect.gen(function* () {
        const { sql, start, resolve, authorize } = yield* setup;
        const threadId = ThreadId.make("worker");
        const message = `task-agent-message:${taskRun}`;
        const run = start(threadId, message, serverMessage);
        yield* sql`INSERT INTO tasks (id, project_id, title, description, status, created_by,
        source_thread_id, root_thread_id, metadata_json, created_at, updated_at, rank)
        VALUES (${taskId}, ${projectId}, 'Task', '', 'To Do', 'agent', ${chatId}, ${chatId},
          '{"targetAgentId":"bot-a"}', 'now', 'now', '0000000100000000')`;
        yield* sql`INSERT INTO bot_task_senders VALUES (${taskId}, ${chatId})`;
        yield* sql`INSERT INTO task_agent_runs (id, task_id, agent_id, thread_id, model_selection_json, status, started_at)
        VALUES (${taskRun}, ${taskId}, ${agentId}, ${threadId}, '{}', 'running', 'now')`;
        assert.deepStrictEqual(yield* resolve({ threadId }), { ...task, logicalTurnId: run.id });
        start(threadId, "task-agent-message:stale", serverMessage);
        assert.equal((yield* authorize(threadId)).decision, "deny");
        start(threadId, message, serverMessage);
        yield* sql`UPDATE tasks SET root_thread_id = NULL`;
        assert.equal((yield* authorize(threadId)).decision, "deny");
        yield* sql`UPDATE tasks SET root_thread_id = ${chatId}, source_thread_id = 'bot-group:room'`;
        assert.deepInclude(yield* resolve({ threadId }), {
          kind: "bot-task",
          isSharedGroupTask: true,
        });
        yield* sql`UPDATE tasks SET source_thread_id = ${chatId}`;
        yield* sql`UPDATE bot_task_senders SET bot_thread_id = NULL`;
        assert.equal((yield* authorize(threadId)).decision, "deny");
        yield* sql`UPDATE bot_task_senders SET bot_thread_id = ${chatId}`;
        yield* sql`UPDATE task_agent_runs SET completed_at = 'now'`;
        assert.equal((yield* authorize(threadId)).decision, "deny");
      }).pipe(Effect.provide(database)),
  );

  it.effect("revalidates the schedule's bound chat and refuses ambiguous ownership", () =>
    Effect.gen(function* () {
      const { sql, start, resolve, authorize } = yield* setup;
      const scheduledTaskId = ScheduledTaskId.make("schedule");
      const run = start(chatId, "scheduled-task-message:schedule:fire", { scheduledTaskId });
      yield* sql`CREATE TABLE scheduled_tasks (task_id TEXT PRIMARY KEY, thread_id TEXT, project_id TEXT, created_by TEXT)`;
      yield* sql`INSERT INTO scheduled_tasks VALUES (${scheduledTaskId}, ${chatId}, ${projectId}, 'user')`;
      assert.deepStrictEqual(yield* resolve({ threadId: chatId }), {
        ...routine,
        logicalTurnId: run.id,
      });
      yield* sql`INSERT INTO bot_schedule_senders VALUES (${scheduledTaskId}, NULL)`;
      assert.equal((yield* authorize(chatId)).decision, "deny");
      yield* sql`UPDATE bot_schedule_senders SET bot_thread_id = ${chatId}`;
      assert.equal((yield* authorize(chatId)).decision, "allow");
      yield* sql`UPDATE scheduled_tasks SET thread_id = 'other-chat'`;
      assert.equal((yield* authorize(chatId)).decision, "deny");
    }).pipe(Effect.provide(database)),
  );

  it.effect("ties the chief to the original user receipt and the current room and roster", () =>
    Effect.gen(function* () {
      const { sql, start, resolve, authorize } = yield* setup;
      const threadId = ThreadId.make("bot-group:room");
      const member = ThreadId.make("bot-member:other");
      const run = start(threadId, "brief", {}, true);
      yield* sql`INSERT INTO bot_groups
        (id, project_id, name, description, created_at, updated_at, chat_thread_id)
        VALUES (${groupId}, ${projectId}, 'Group', '', 'now', 'now', ${threadId})`;
      yield* sql`INSERT INTO bot_group_members VALUES
        (${groupId}, ${agentId}, 1, 1), (${groupId}, ${other}, 2, 0)`;
      yield* sql`INSERT INTO bot_group_sessions VALUES (${groupId}, ${threadId}, ${other}, ${member})`;
      assert.deepStrictEqual(yield* resolve({ threadId: member }), {
        kind: "bot-group-member-peer",
        agentId: other,
        groupId,
      });
      assert.equal((yield* authorize(threadId)).decision, "deny");
      yield* sql`INSERT INTO bot_dispatches
        (message_id, fingerprint, project_id, group_id, recipient_id, thread_id, sent)
        VALUES ('brief', 'group-chat', ${projectId}, ${groupId}, ${agentId}, ${threadId}, 1),
          ('bot-president:brief', 'digest', ${projectId}, ${groupId}, ${agentId}, ${chatId}, 1)`;
      assert.deepStrictEqual(yield* resolve({ threadId }), { ...chief, logicalTurnId: run.id });
      const direct = start(chatId, "bot-president:brief");
      assert.deepStrictEqual(yield* resolve({ threadId: chatId }), {
        ...chief,
        logicalTurnId: direct.id,
      });
      yield* sql`UPDATE bot_group_members SET president = 0 WHERE agent_id = ${agentId}`;
      yield* sql`UPDATE bot_group_members SET president = 1 WHERE agent_id = ${other}`;
      assert.deepInclude(yield* resolve({ threadId }), { agentId, isCurrentChief: false });
      assert.equal((yield* authorize(chatId)).decision, "deny");
      yield* sql`UPDATE bot_groups SET chat_thread_id = 'bot-group:replacement'`;
      yield* Effect.flip(resolve({ threadId: member }));
      yield* Effect.flip(resolve({ threadId }));
    }).pipe(Effect.provide(database)),
  );

  it.effect(
    "binds a continued inbound turn to the delivery, conversation and unchanged binding",
    () =>
      Effect.gen(function* () {
        const { sql, start, shells, resolve } = yield* setup;
        const threadId = externalConversationThreadId(agentId, connectionId, replyDestination);
        const id = `bot-inbound:${deliveryId}`;
        const run = start(threadId, id, serverMessage, true);
        shells.set(threadId, { ...serverMessage, runtimeMode: "approval-required" });
        const payload = JSON.stringify({
          ...replyDestination,
          bindingRevision: 1,
          connectionRevision: 1,
        });
        yield* sql`INSERT INTO bot_connections (id, agent_id, kind, driver, name, created_at, updated_at)
        VALUES (${connectionId}, ${agentId}, 'app', 'slack', 'chat', 'now', 'now')`;
        yield* sql`INSERT INTO bot_connection_bindings (id, connection_id, public_hook_id, external_account_id,
        external_channel_id, reply_policy, created_at, updated_at)
        VALUES (${bindingId}, ${connectionId}, 'hook', 'team', 'channel', 'auto-reply', 'now', 'now')`;
        yield* sql`INSERT INTO bot_connection_deliveries (id, binding_id, connection_id, external_event_id,
        received_at, state, payload_json, message_id, run_id)
        VALUES (${deliveryId}, ${bindingId}, ${connectionId}, 'event', 'now', 'running', ${payload}, NULL, NULL)`;
        const pending = yield* resolve({ threadId });
        assert.equal(decide(pending).decision, "deny");
        assert.isTrue(
          resolveAgentToolPolicyDecision({
            owner: pending,
            policyMode: "inherit",
            policyRevision: 1,
            links: [],
            connectionRevisionSum: 1,
          })?.requireStrictIsolation,
        );
        yield* sql`UPDATE bot_connection_deliveries SET state = 'completed', message_id = ${id}, run_id = ${run.id}`;
        const owner = yield* resolve({ threadId });
        assert.deepInclude(owner, { ...inbound, logicalTurnId: run.id });
        assert.equal(
          decide(owner, {}, { operation: "slack.reply_thread", replyDestination }).decision,
          "allow",
        );
        yield* sql`UPDATE bot_connection_bindings SET external_channel_id = 'CHANNEL'`;
        yield* Effect.flip(resolve({ threadId }));
        yield* sql`UPDATE bot_connection_bindings SET external_channel_id = 'channel'`;
        yield* sql`UPDATE bot_connection_deliveries SET run_id = 'different'`;
        yield* Effect.flip(resolve({ threadId }));
        yield* sql`UPDATE bot_connection_deliveries SET run_id = ${run.id},
        payload_json = json_set(payload_json, '$.externalThreadId', 'elsewhere')`;
        yield* Effect.flip(resolve({ threadId }));
        yield* sql`UPDATE bot_connection_deliveries SET payload_json = ${payload}`;
        yield* sql`UPDATE bot_connection_bindings SET revision = 2`;
        yield* Effect.flip(resolve({ threadId }));
        const inbox = start(chatId, id, serverMessage);
        yield* sql`UPDATE bot_connection_bindings SET revision = 1, reply_policy = 'inbox'`;
        yield* sql`UPDATE bot_connection_deliveries SET state = 'completed',run_id = ${inbox.id}`;
        assert.deepInclude(yield* resolve({ threadId: chatId }), {
          kind: "bot-inbound",
          replyPolicy: "inbox",
        });
        yield* sql`UPDATE bot_connections SET revision = revision + 1`;
        yield* Effect.flip(resolve({ threadId: chatId, approvalReplay: true, runId: inbox.id }));
        assert.deepInclude(
          (yield* sql`SELECT state,error_code FROM bot_connection_deliveries`)[0],
          { state: "ignored", error_code: "STALE_REVISION" },
        );
        yield* sql`UPDATE bot_connections SET revision = revision - 1`;
        yield* sql`UPDATE bot_connection_deliveries SET state = 'completed'`;
        yield* sql`UPDATE bot_connection_bindings SET enabled = 0`;
        yield* Effect.flip(resolve({ threadId: chatId }));
      }).pipe(Effect.provide(database)),
  );
});
