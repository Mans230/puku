import type {
  MessageId,
  OrchestrationV2ThreadShell,
  ProjectId,
  ProviderInstanceId,
  RunId,
  RuntimeMode,
  ThreadId,
} from "@t3tools/contracts";
import {
  type BotConnectionBindingId,
  type BotConnectionDeliveryId,
  type BotConnectionId,
  type BotConnectionReplyPolicy,
  type TaskAgentId,
  type TaskAgentRunId,
  TaskError,
  type TaskId,
} from "@t3tools/tasks-contracts/v1";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import {
  isActiveRun,
  McpInvocationContext,
  ThreadManagementService,
} from "../../../../apps/server/src/extensionApi.ts";
import { broaderRunMode } from "../agents/runModes.ts";
import { groupTaskBrief } from "../bots/BotGroupWork.ts";
import {
  botTurnRefusal,
  isGroupThread,
  isMemberThread,
  isPeerRequest,
  isPresidentBrief,
  isWelcome,
  turnOrigin,
} from "../bots/BotTurnOrigin.ts";
import { externalConversationThreadId } from "./BotConnectionDelivery.ts";

interface BotTurn {
  readonly agentId: TaskAgentId;
  readonly projectId: ProjectId;
  readonly logicalTurnId?: string | null;
  /** Includes a disabled agent. Neither state may use stored credentials. */
  readonly archived: boolean;
  readonly runtimeMode: RuntimeMode | "read-only";
  readonly isReadOnlyTurn: boolean;
}

export type BotExecutionContext =
  | (BotTurn & { readonly kind: "bot-chat"; readonly isWelcomeTurn: boolean })
  | (BotTurn & {
      readonly kind: "bot-task";
      readonly taskProjectId: ProjectId;
      readonly taskId: TaskId;
      readonly runId: TaskAgentRunId;
      readonly isSharedGroupTask: boolean;
      readonly provenanceVerified: boolean;
    })
  | (BotTurn & {
      readonly kind: "bot-routine";
      readonly scheduleOwnerAgentId: TaskAgentId | null;
    })
  | (BotTurn & {
      readonly kind: "bot-group-chief";
      readonly groupId: string;
      readonly isCurrentChief: boolean;
      readonly userRootedDispatch: boolean;
    })
  | {
      readonly kind: "bot-group-member-peer";
      readonly agentId: TaskAgentId;
      readonly groupId: string;
    }
  | {
      readonly kind: "bot-inbound";
      readonly agentId: TaskAgentId;
      readonly logicalTurnId?: string | null;
      readonly connectionId: BotConnectionId;
      readonly bindingId: BotConnectionBindingId;
      readonly externalAccountId: string | null;
      readonly externalChannelId: string | null;
      readonly externalThreadId: string | null;
      readonly replyPolicy: BotConnectionReplyPolicy;
      readonly deliveryId: BotConnectionDeliveryId;
      readonly archived: boolean;
      readonly bindingOperations?: readonly string[];
      readonly runtimeMode?: BotTurn["runtimeMode"];
      readonly isReadOnlyTurn?: boolean;
    }
  | { readonly kind: "ordinary-chat" }
  | {
      readonly kind: "peer-or-mention";
      readonly originThreadId: ThreadId;
      readonly targetAgentId: TaskAgentId;
    }
  | { readonly kind: "spawned-child" };

export interface BotConnectionOwnerInput {
  readonly threadId: ThreadId;
  readonly runId?: RunId | null | undefined;
  /** Only the broker replaying a stored outbox write can select a finished run. */
  readonly approvalReplay?: boolean;
  readonly providerInstanceId?: ProviderInstanceId | null | undefined;
  readonly subagent?: boolean;
  readonly isReadOnlyTurn?: boolean;
}

export class BotConnectionOwnerResolver extends Context.Service<
  BotConnectionOwnerResolver,
  {
    readonly isBotThread: (id: ThreadId) => Effect.Effect<boolean>;
    readonly resolve: (
      input: BotConnectionOwnerInput,
    ) => Effect.Effect<BotExecutionContext, TaskError>;
  }
>()("@t3tools/tasks-server/botConnections/BotConnectionOwner/BotConnectionOwnerResolver") {}

interface BotRow {
  readonly agentId: TaskAgentId;
  readonly chat: ThreadId;
  readonly projectId: ProjectId;
  readonly archived: number;
}

interface TaskRow extends BotRow {
  readonly taskProjectId: ProjectId;
  readonly taskId: TaskId;
  readonly runId: TaskAgentRunId;
  readonly source: ThreadId | null;
  readonly root: ThreadId | null;
  readonly verified: number;
}

const isTaskError = Schema.is(TaskError);
const unavailable = () =>
  new TaskError({
    code: "CALLER_DENIED",
    message: "Couldn't verify the bot connection owner for this turn.",
  });

const currentChat = (shell: OrchestrationV2ThreadShell, bot: BotRow) =>
  shell.projectId === bot.projectId && shell.archivedAt === null && shell.deletedAt === null;

const taskMessagePrefix = "task-agent-message:";

// GitHub ingress uses the full repository name for both account and channel.
function matchesBinding(driver: string, pattern: string | null, value: string | null) {
  if (pattern === null) return true;
  if (driver !== "github") return pattern === value;
  if (typeof value !== "string") return false;
  const repo = value.toLowerCase();
  const normalized = pattern.toLowerCase();
  if (!normalized.endsWith("/*")) return normalized === repo;
  return repo.startsWith(normalized.slice(0, -1)) && /^[\w.-]+\/[\w.-]+$/.test(repo);
}

const decodeBindingFilter = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.Struct({
      allowedOperations: Schema.optional(Schema.Array(Schema.String)),
    }),
  ),
);

export const makeBotConnectionOwnerResolver = Effect.fn("BotConnectionOwnerResolver.make")(
  function* () {
    const sql = yield* SqlClient.SqlClient;
    const threads = yield* ThreadManagementService;
    const fields = sql`b.agent_id AS "agentId", b.thread_id AS chat, b.project_id AS "projectId",
    (a.archived_at IS NOT NULL OR a.enabled <> 1) AS archived`;

    const taskForTurn = Effect.fn("BotConnectionOwnerResolver.taskForTurn")(function* (
      threadId: ThreadId,
      origin: MessageId,
      approvalReplay: boolean,
    ) {
      // A completed assignment's write may overlap the same bot continuing that task.
      // Other active assignments still make ownership ambiguous.
      const [task] = yield* sql<TaskRow>`
      SELECT ${fields}, t.project_id AS "taskProjectId", t.id AS "taskId", r.id AS "runId",
        t.source_thread_id AS source, t.root_thread_id AS root,
        (((r.completed_at IS NULL AND r.status = 'running')
          ${approvalReplay ? sql`OR (r.completed_at IS NOT NULL AND r.status = 'completed')` : sql``})
          AND t.archived_at IS NULL
          AND t.audience = 'agent' AND t.kind = 'task'
          AND t.source_thread_id = b.thread_id AND t.root_thread_id = b.thread_id
          AND (s.bot_thread_id = b.thread_id OR (s.id IS NULL AND t.created_by = 'user'))
          AND (w.thread_id IS NULL OR w.bot_thread_id = b.thread_id)
          AND NOT EXISTS (SELECT 1 FROM task_agent_runs other
            WHERE other.thread_id = r.thread_id AND other.id <> r.id AND other.completed_at IS NULL
              AND (r.completed_at IS NULL OR other.continues_run_id IS NULL
                OR other.task_id <> r.task_id OR other.agent_id <> r.agent_id))
        ) AS verified
      FROM task_agent_runs r JOIN tasks t ON t.id = r.task_id
      JOIN bots b ON b.agent_id = r.agent_id JOIN task_agents a ON a.id = b.agent_id
      LEFT JOIN bot_task_senders s ON s.id = t.id
      LEFT JOIN bot_senders w ON w.thread_id = r.thread_id
      WHERE r.thread_id = ${threadId} AND r.id = ${origin.slice(taskMessagePrefix.length)}`;
      return task;
    });

    const groupForTurn = Effect.fn("BotConnectionOwnerResolver.groupForTurn")(function* (
      threadId: ThreadId,
      origin: MessageId,
      logicalTurnId: string,
      shell: OrchestrationV2ThreadShell,
      isReadOnlyTurn: boolean,
    ) {
      const shared = isGroupThread(threadId);
      const brief = (yield* groupTaskBrief(sql, threads, threadId, origin)) ?? origin;
      const [row] = yield* sql<
        BotRow & { groupId: string; chief: TaskAgentId | null; receipt: MessageId | null }
      >`
      SELECT ${fields}, g.id AS "groupId", chief.agent_id AS chief, d.message_id AS receipt
      FROM bot_groups g
      LEFT JOIN bot_group_members chief ON chief.group_id = g.id AND chief.president = 1
      LEFT JOIN bot_dispatches d ON d.group_id = g.id AND d.project_id = g.project_id
        AND d.message_id = ${brief} AND d.thread_id = ${threadId}
        AND d.sender_id IS NULL AND d.sent = 1 AND d.root_message_id IS NULL
        ${shared ? sql`AND d.fingerprint = 'group-chat'` : sql``}
      JOIN bots b ON b.agent_id = COALESCE(d.recipient_id, chief.agent_id) AND b.project_id = g.project_id
      JOIN task_agents a ON a.id = b.agent_id
      WHERE ${shared ? sql`g.chat_thread_id = ${threadId}` : sql`d.message_id IS NOT NULL AND b.thread_id = ${threadId}`}`;
      if (!row) return yield* unavailable();
      const own = shared ? yield* threads.getThreadShell(row.chat) : shell;
      const user = (yield* threads.getMessagesById(threadId, [brief])).get(brief);
      return {
        kind: "bot-group-chief",
        logicalTurnId,
        agentId: row.agentId,
        projectId: row.projectId,
        groupId: row.groupId,
        archived: row.archived !== 0 || !currentChat(shell, row) || !own || !currentChat(own, row),
        runtimeMode: shell.runtimeMode,
        isReadOnlyTurn: isReadOnlyTurn || !own || broaderRunMode(shell, own) !== null,
        isCurrentChief: row.chief === row.agentId,
        userRootedDispatch:
          row.receipt === brief &&
          user?.createdBy === "user" &&
          !user.scheduledTaskId &&
          !user.senderThreadId &&
          !user.linkedSender &&
          !user.notification,
      } as const;
    });

    const inboundForTurn = Effect.fn("BotConnectionOwnerResolver.inboundForTurn")(function* (
      threadId: ThreadId,
      origin: MessageId,
      runId: RunId,
      shell: OrchestrationV2ThreadShell,
      isReadOnlyTurn: boolean,
    ) {
      const [row] = yield* sql<
        BotRow & {
          connectionId: BotConnectionId;
          bindingId: BotConnectionBindingId;
          deliveryId: BotConnectionDeliveryId;
          replyPolicy: BotConnectionReplyPolicy;
          driver: string;
          boundAccountId: string | null;
          boundChannelId: string | null;
          externalAccountId: string | null;
          externalChannelId: string | null;
          externalThreadId: string | null;
          filter: string;
          recorded: number;
          currentRevision: number;
        }
      >`
      SELECT ${fields}, c.id AS "connectionId", x.id AS "bindingId", d.id AS "deliveryId",
        c.driver, x.external_account_id AS "boundAccountId", x.external_channel_id AS "boundChannelId",
        x.reply_policy AS "replyPolicy", x.event_filter_json AS filter,
        d.run_id IS NOT NULL AS recorded,
        (x.revision IS json_extract(d.payload_json, '$.bindingRevision')
          AND c.revision IS json_extract(d.payload_json, '$.connectionRevision')) AS currentRevision,
        json_extract(d.payload_json, '$.externalAccountId') AS "externalAccountId",
        json_extract(d.payload_json, '$.externalChannelId') AS "externalChannelId",
        json_extract(d.payload_json, '$.externalThreadId') AS "externalThreadId"
      FROM bot_connection_deliveries d
      JOIN bot_connection_bindings x ON x.id = d.binding_id AND x.connection_id = d.connection_id
      JOIN bot_connections c ON c.id = x.connection_id
      JOIN bots b ON b.agent_id = c.agent_id JOIN task_agents a ON a.id = b.agent_id
      WHERE d.id = ${origin.slice("bot-inbound:".length)} AND d.state IN ('running', 'completed')
        AND ((d.message_id = ${origin} AND d.run_id = ${runId}) OR
          (d.state = 'running' AND d.message_id IS NULL AND d.run_id IS NULL))
        AND x.enabled = 1 AND c.enabled = 1
        AND (c.project_id IS NULL OR c.project_id = b.project_id)`;
      if (row && row.currentRevision !== 1) {
        yield* sql`UPDATE bot_connection_deliveries SET state = 'ignored', error_code = 'STALE_REVISION',
          next_attempt_at = NULL, lease_until = NULL
          WHERE id = ${row.deliveryId} AND run_id = ${runId} AND message_id = ${origin}
            AND state IN ('running','completed')`;
        return yield* unavailable();
      }
      if (
        !row ||
        !matchesBinding(row.driver, row.boundAccountId, row.externalAccountId) ||
        !matchesBinding(row.driver, row.boundChannelId, row.externalChannelId) ||
        (row.replyPolicy === "inbox"
          ? threadId !== row.chat
          : threadId !== externalConversationThreadId(row.agentId, row.connectionId, row) ||
            threadId === row.chat ||
            shell.forkedFrom !== null ||
            shell.createdBy !== "agent" ||
            shell.creationSource !== "server" ||
            shell.runtimeMode !== "approval-required")
      )
        return yield* unavailable();
      const { allowedOperations } = yield* decodeBindingFilter(row.filter);
      return {
        kind: "bot-inbound",
        logicalTurnId: runId,
        agentId: row.agentId,
        connectionId: row.connectionId,
        bindingId: row.bindingId,
        deliveryId: row.deliveryId,
        replyPolicy: row.replyPolicy,
        externalAccountId: row.externalAccountId,
        externalChannelId: row.externalChannelId,
        externalThreadId: row.externalThreadId,
        archived: row.archived !== 0 || !currentChat(shell, row),
        runtimeMode: shell.runtimeMode,
        // A provider can start before sendToThread returns its receipt. Suppress inherited
        // servers immediately, but wait for the worker to record the run before granting access.
        isReadOnlyTurn: isReadOnlyTurn || row.recorded !== 1,
        ...(allowedOperations && { bindingOperations: allowedOperations }),
      } as const;
    });

    const isBotThread = Effect.fn("BotConnectionOwnerResolver.isBotThread")(
      function* (id: ThreadId) {
        if (isGroupThread(id) || id.startsWith("bot-ext:")) return true;
        const [row] = yield* sql`SELECT 1 FROM bots WHERE thread_id = ${id}
         UNION ALL SELECT 1 FROM bot_senders WHERE thread_id = ${id}
         UNION ALL SELECT 1 FROM task_agent_runs r JOIN bots b ON b.agent_id = r.agent_id
           WHERE r.thread_id = ${id} LIMIT 1`;
        return row !== undefined;
      },
      Effect.orElseSucceed(() => true),
    );

    const hasBotAncestor = Effect.fn("BotConnectionOwnerResolver.hasBotAncestor")(function* (
      shell: OrchestrationV2ThreadShell,
    ) {
      const seen = new Set<ThreadId>([shell.id]);
      let current: OrchestrationV2ThreadShell | null = shell;
      while (current) {
        const parent: ThreadId | undefined =
          current.lineage.parentThreadId ??
          (current.forkedFrom && "threadId" in current.forkedFrom
            ? current.forkedFrom.threadId
            : undefined) ??
          current.delegatedFrom?.threadId;
        if (!parent) return false;
        if (seen.has(parent) || seen.size >= 64 || (yield* isBotThread(parent))) return true;
        seen.add(parent);
        current = yield* threads.getThreadShell(parent);
      }
      return false;
    });

    const resolve: BotConnectionOwnerResolver["Service"]["resolve"] = Effect.fn(
      "BotConnectionOwnerResolver.resolve",
    )(
      function* (input) {
        const { threadId } = input;
        const caller = Option.getOrUndefined(yield* Effect.serviceOption(McpInvocationContext));
        const replayRunId = input.approvalReplay === true ? input.runId : undefined;
        if (input.approvalReplay === true && (caller || !replayRunId)) return yield* unavailable();
        if (caller && (caller.client || caller.thread?.threadId !== threadId))
          return yield* unavailable();
        const shell = yield* threads.getThreadShell(threadId);
        const child =
          input.subagent ||
          caller?.thread?.subagent ||
          shell?.lineage.relationshipToParent === "subagent" ||
          shell?.delegatedFrom;
        if (isMemberThread(threadId)) {
          const [session] = yield* sql<{ agentId: TaskAgentId; groupId: string }>`
        SELECT s.agent_id AS "agentId", s.group_id AS "groupId" FROM bot_group_sessions s
        JOIN bot_groups g ON g.id = s.group_id AND g.chat_thread_id = s.room_thread_id
        JOIN bot_group_members m ON m.group_id = s.group_id AND m.agent_id = s.agent_id
        WHERE s.thread_id = ${threadId}`;
          if (!session) return yield* unavailable();
          return { kind: "bot-group-member-peer", ...session } as const;
        }

        const group = isGroupThread(threadId);
        const external = threadId.startsWith("bot-ext:");
        // Most provider sessions are ordinary chats. Resolve those in one indexed lookup
        // without reading any conversation messages or task details.
        const [registration] = yield* sql<
          (BotRow | { agentId: null }) & { worker: number; spawned: number }
        >`
          SELECT ${fields},
            EXISTS(SELECT 1 FROM task_agent_runs r JOIN bots worker ON worker.agent_id = r.agent_id
              WHERE r.thread_id = current.id) AS worker,
            EXISTS(SELECT 1 FROM bot_senders WHERE thread_id = current.id) AS spawned
          FROM (SELECT ${threadId} AS id) current
          LEFT JOIN bots b ON b.thread_id = current.id
          LEFT JOIN task_agents a ON a.id = b.agent_id`;
        if (!registration) return yield* unavailable();
        const direct = registration.agentId === null ? undefined : registration;
        if (!direct && !registration.worker && !group && !external) {
          if (registration.spawned || (shell && (yield* hasBotAncestor(shell))))
            return { kind: "spawned-child" } as const;
          return { kind: "ordinary-chat" } as const;
        }
        if (child) return { kind: "spawned-child" } as const;
        if (!shell || shell.id !== threadId || shell.linkOrigin) return yield* unavailable();

        // A stored write belongs to its recorded run even when another turn is now active.
        // New calls and tool discovery still require exactly one active run.
        const { runs } = yield* threads.getThreadRecords(
          threadId,
          ["runs"],
          replayRunId
            ? { runIds: [replayRunId] }
            : { runStatuses: ["preparing", "starting", "running", "waiting"] },
        );
        const matching = replayRunId
          ? runs.filter((run) => run.id === replayRunId && run.status !== "queued")
          : runs.filter(isActiveRun);
        const run = matching[0];
        if (
          !run ||
          matching.length !== 1 ||
          run.threadId !== threadId ||
          (caller?.thread && run.providerInstanceId !== caller.thread.providerInstanceId) ||
          (input.runId != null && run.id !== input.runId) ||
          (input.providerInstanceId != null &&
            run.providerInstanceId !== input.providerInstanceId) ||
          (!replayRunId && shell.activeRunId !== null && shell.activeRunId !== run.id)
        )
          return yield* unavailable();
        const origin = yield* turnOrigin(threads, run);
        const message = (yield* threads.getMessagesById(threadId, [origin])).get(origin);
        if (message && (message.threadId !== threadId || message.role !== "user"))
          return yield* unavailable();
        // Continuations have new run ids, but the original message retains the first run id.
        const logicalTurnId = message?.runId ?? origin;
        const isReadOnlyTurn =
          input.isReadOnlyTurn === true ||
          shell.interactionMode === "plan" ||
          isWelcome(origin) ||
          isPeerRequest(origin) ||
          (shell.pendingBackgroundTasks?.some((pending) => pending.kind === "subagent") === true &&
            (yield* botTurnRefusal(threads, threadId, "bot_app_invoke")) !== null);

        if (external || origin.startsWith("bot-inbound:")) {
          if (
            !origin.startsWith("bot-inbound:") ||
            !message ||
            message.createdBy !== "agent" ||
            message.creationSource !== "server" ||
            !message.runId ||
            (origin === run.userMessageId && message.runId !== run.id)
          )
            return yield* unavailable();
          return yield* inboundForTurn(threadId, origin, message.runId, shell, isReadOnlyTurn);
        }

        // An @mention from a person has an ordinary message id and a user-authored message.
        const [mention] = yield* sql<{ originThreadId: ThreadId; targetAgentId: TaskAgentId }>`
      SELECT origin_thread_id AS "originThreadId", agent_id AS "targetAgentId" FROM bot_mentions
      WHERE bot_thread_id = ${threadId}
        AND (message_id = ${origin} OR retry_message_id = ${origin} OR run_id = ${run.id})`;
        if (mention) return { kind: "peer-or-mention", ...mention } as const;
        const task =
          registration.worker && !group && origin.startsWith(taskMessagePrefix)
            ? yield* taskForTurn(threadId, origin, replayRunId != null)
            : undefined;
        if (direct && task && task.agentId !== direct.agentId) return yield* unavailable();
        const bot = direct ?? task;
        if (bot && (isPeerRequest(origin) || message?.senderThreadId || message?.linkedSender)) {
          return {
            kind: "peer-or-mention",
            originThreadId: message?.senderThreadId ?? message?.linkedSender?.threadId ?? threadId,
            targetAgentId: bot.agentId,
          } as const;
        }
        if (group || isPresidentBrief(origin))
          return yield* groupForTurn(threadId, origin, logicalTurnId, shell, isReadOnlyTurn);
        if (!bot) return { kind: "spawned-child" } as const;
        const turn = {
          agentId: bot.agentId,
          projectId: bot.projectId,
          logicalTurnId,
          archived: bot.archived !== 0 || !currentChat(shell, bot),
          runtimeMode: shell.runtimeMode,
          isReadOnlyTurn,
        };
        if (task) {
          return {
            ...turn,
            kind: "bot-task",
            taskProjectId: task.taskProjectId,
            taskId: task.taskId,
            runId: task.runId,
            isSharedGroupTask: [task.source, task.root].some(
              (id) => id !== null && isGroupThread(id),
            ),
            provenanceVerified:
              task.verified === 1 &&
              message?.createdBy === "agent" &&
              message.creationSource === "server",
          } as const;
        }
        if (message?.scheduledTaskId || origin.startsWith("scheduled-task-message:")) {
          const [schedule] = yield* sql<{ agentId: TaskAgentId }>`
        SELECT b.agent_id AS "agentId" FROM scheduled_tasks t
        JOIN bots b ON b.thread_id = t.thread_id AND b.project_id = t.project_id
        LEFT JOIN bot_schedule_senders s ON s.task_id = t.task_id
        WHERE t.task_id = ${message?.scheduledTaskId ?? null} AND t.thread_id = ${threadId}
          AND ((s.task_id IS NULL AND t.created_by = 'user') OR s.bot_thread_id = b.thread_id)`;
          return {
            ...turn,
            kind: "bot-routine",
            scheduleOwnerAgentId: schedule?.agentId ?? null,
          } as const;
        }
        return {
          ...turn,
          kind: "bot-chat",
          isWelcomeTurn: isWelcome(origin),
          isReadOnlyTurn:
            isReadOnlyTurn ||
            message?.createdBy !== "user" ||
            message.notification !== undefined ||
            message.delegatedCompletion !== undefined,
        } as const;
      },
      Effect.mapError((cause) =>
        isTaskError(cause)
          ? cause
          : new TaskError({
              message: "Couldn't resolve the bot connection owner.",
              code: "CALLER_DENIED",
              cause,
            }),
      ),
    );

    return BotConnectionOwnerResolver.of({ resolve, isBotThread });
  },
);

export const layer = Layer.effect(BotConnectionOwnerResolver, makeBotConnectionOwnerResolver());
