import type { ProjectId } from "@t3tools/contracts";
import {
  type BotGroup,
  type BotGroupMessage,
  BotIntro,
  BotGroupWriteInput,
  type TaskAgentId,
  TaskError,
} from "@t3tools/tasks-contracts/v1";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type * as SqlClient from "effect/sql/SqlClient";
import type { TaskRepository } from "../persistence/TaskRepository.ts";

type GroupRow = Omit<BotGroup, "memberIds" | "presidentId"> & {
  readonly agentId: TaskAgentId | null;
  readonly president: number | null;
};
const fail = (message: string, code?: string) =>
  new TaskError({ message, ...(code === undefined ? {} : { code }) });
const decodeGroup = Schema.decodeEffect(BotGroupWriteInput);
const decodeIntro = Schema.decodeUnknownOption(Schema.fromJsonString(BotIntro));
/** How many characters of its capabilities each member adds to a group's peer list. */
const PEER_CAPABILITIES = 500;
const isTaskError = Schema.is(TaskError);
const asError = (cause: unknown) =>
  isTaskError(cause) ? cause : new TaskError({ message: "Couldn't access bot groups.", cause });

export function makeBotGroups(sql: SqlClient.SqlClient, repository: TaskRepository["Service"]) {
  const list = Effect.fn("BotGroups.list")(function* (filter: {
    readonly id?: string;
    readonly memberId?: TaskAgentId;
    readonly projectId?: ProjectId;
  }) {
    const rows = yield* sql<GroupRow>`
      SELECT g.id, g.project_id AS "projectId", g.name, g.description,
        g.created_at AS "createdAt", g.updated_at AS "updatedAt",
        m.agent_id AS "agentId", m.president
      FROM bot_groups g LEFT JOIN bot_group_members m ON m.group_id = g.id
      WHERE 1 = 1
        ${filter?.id ? sql`AND g.id = ${filter.id}` : sql``}
        ${filter?.projectId ? sql`AND g.project_id = ${filter.projectId}` : sql``}
        ${
          filter?.memberId
            ? sql`AND g.id IN (SELECT group_id FROM bot_group_members
          WHERE agent_id = ${filter.memberId})`
            : sql``
        }
      ORDER BY g.name COLLATE NOCASE, g.id, m.position`;
    const groups = new Map<string, BotGroup>();
    for (const { agentId, president, ...row } of rows) {
      const current = groups.get(row.id);
      groups.set(row.id, {
        ...row,
        memberIds: agentId === null ? [] : [...(current?.memberIds ?? []), agentId],
        presidentId: president === 1 ? agentId : (current?.presidentId ?? null),
      });
    }
    return [...groups.values()];
  }, Effect.mapError(asError));

  const get = Effect.fn("BotGroups.get")(function* (id: string) {
    const [group] = yield* list({ id });
    if (!group || group.id !== id) return yield* fail("This bot group no longer exists.");
    return group;
  });

  // Only dispatches explicitly addressed to this group belong in its history. A late reply can
  // belong to a much older dispatch, so apply the limit after merging the two timelines.
  const groupFeed = Effect.fn("BotGroups.groupFeed")(function* (id: string) {
    const group = yield* get(id);
    const entries = yield* sql<BotGroupMessage>`
      WITH turns AS MATERIALIZED (
        SELECT d.rowid AS position, d.message_id, d.thread_id, d.sender_id, d.recipient_id,
          COALESCE(d.created_at, m.created_at, u.created_at) AS sent_at,
          r.status, r.run_id, r.completed_at,
          CASE WHEN r.status = 'completed' THEN (
            SELECT a.message_id FROM orchestration_v2_projection_messages a
            WHERE a.thread_id = d.thread_id AND a.run_id = r.run_id
              AND a.role = 'assistant' AND a.streaming = 0
              AND length(trim(json_extract(a.payload_json, '$.text'))) > 0
              AND NOT EXISTS (
                SELECT 1 FROM orchestration_v2_projection_turn_items i
                WHERE i.run_id = r.run_id AND i.type = 'assistant_message'
                  AND json_extract(i.payload_json, '$.messageId') = a.message_id
                  AND (i.parent_item_id IS NOT NULL OR json_extract(i.payload_json, '$.delivery') = 'async'
                    OR json_extract(i.payload_json, '$.phase') IN ('commentary', 'partial_answer')))
            ORDER BY a.created_at DESC, a.updated_at DESC, a.rowid DESC LIMIT 1
          ) END AS answer
        FROM bot_dispatches d
        JOIN orchestration_v2_projection_messages u ON u.message_id = d.message_id
          AND u.thread_id = d.thread_id AND u.role = 'user'
        LEFT JOIN bot_mentions m ON m.message_id = d.message_id AND m.bot_thread_id = d.thread_id
        JOIN orchestration_v2_projection_runs r ON r.thread_id = d.thread_id
          AND r.run_id = (
            -- A mention follows its continuations. A brief has none, so find the run answering now.
            WITH RECURSIVE answering(run_id, depth) AS (
              SELECT COALESCE(m.run_id, u.run_id), 0
              UNION ALL
              SELECT next.run_id, answering.depth + 1 FROM answering
              JOIN orchestration_v2_projection_runs stopped ON stopped.run_id = answering.run_id
                AND stopped.status <> 'completed'
              JOIN orchestration_v2_projection_runs next ON next.thread_id = d.thread_id
                AND answering.run_id IN (
                  json_extract(next.payload_json, '$.restartContinuationOfRunId'),
                  json_extract(next.payload_json, '$.usageLimitContinuationOfRunId'),
                  json_extract(next.payload_json, '$.manualContinuationOfRunId'))
              WHERE answering.depth < 20
            )
            SELECT run_id FROM answering ORDER BY depth DESC LIMIT 1)
        WHERE d.group_id = ${id} AND d.project_id = ${group.projectId} AND d.sent = 1
        ORDER BY d.rowid DESC LIMIT 200
      ), latest AS (
        SELECT *, 0 AS reply, sent_at AS at FROM turns
        UNION ALL
        SELECT *, 1 AS reply, COALESCE(completed_at, sent_at) AS at FROM turns WHERE answer IS NOT NULL
        ORDER BY at DESC, position DESC, reply DESC LIMIT 100
      )
      SELECT t.message_id AS "messageId", t.thread_id AS "threadId", t.at AS "createdAt",
        CASE WHEN reply THEN 'reply' WHEN sender_id IS NULL THEN 'brief' ELSE 'message' END AS kind,
        CASE WHEN reply THEN recipient_id ELSE sender_id END AS "senderId",
        CASE WHEN reply THEN sender_id ELSE recipient_id END AS "recipientId",
        substr(json_extract(body.payload_json, '$.text'), 1, 20000) AS text,
        CASE WHEN answer IS NOT NULL THEN 'done'
          WHEN t.status = 'queued' THEN 'queued'
          WHEN t.status = 'waiting' OR (t.status = 'running' AND EXISTS (
            SELECT 1 FROM orchestration_v2_projection_runtime_requests q
            JOIN orchestration_v2_projection_nodes n ON n.node_id = q.node_id
            WHERE q.thread_id = t.thread_id AND q.status = 'pending' AND n.run_id = t.run_id
              AND q.kind NOT IN ('dynamic_tool_call', 'auth_refresh')
          )) THEN 'needs-input'
          WHEN t.status IN ('preparing', 'starting', 'running') THEN 'working'
          ELSE 'failed' END AS status
      FROM latest t JOIN orchestration_v2_projection_messages body
        ON body.message_id = CASE WHEN reply THEN answer ELSE t.message_id END
      ORDER BY at, position, reply`;
    return entries.map((entry) =>
      entry.kind === "reply"
        ? entry
        : {
            ...entry,
            text: entry.text.replace(/^[^\n]*\n\n/u, ""),
          },
    );
  }, Effect.mapError(asError));

  const saveGroup = Effect.fn("BotGroups.saveGroup")(
    function* (input: BotGroupWriteInput) {
      const parsed = yield* decodeGroup(input).pipe(
        Effect.mapError(() => fail("Check the group's name, description and members.")),
      );
      const { id, projectId, name, description, memberIds, presidentId, expectedUpdatedAt } =
        parsed;
      if (new Set(memberIds).size !== memberIds.length)
        return yield* fail("Each bot can join the group only once.");
      if (presidentId !== null && !memberIds.includes(presidentId))
        return yield* fail("Choose a president from the group members.");
      const [stored] = yield* sql<{ readonly updatedAt: string }>`
        SELECT updated_at AS "updatedAt" FROM bot_groups WHERE id = ${id}`;
      if (expectedUpdatedAt === null && stored)
        return yield* fail("This group already exists. Reload it to edit it.", "bot_group_exists");
      if (expectedUpdatedAt != null && !stored)
        return yield* fail(
          "This group was deleted while you were editing. Save it as a new group to keep your changes.",
          "bot_group_deleted",
        );
      if (expectedUpdatedAt != null && stored?.updatedAt !== expectedUpdatedAt)
        return yield* fail(
          "This group changed while you were editing. Reload it, then save again.",
          "bot_group_changed",
        );
      const allowed =
        yield* sql`SELECT b.agent_id FROM bots b JOIN task_agents a ON a.id = b.agent_id
      WHERE b.project_id = ${projectId} AND ${sql.in("b.agent_id", memberIds)}
        AND ((a.archived_at IS NULL AND a.enabled = 1) OR EXISTS (
          SELECT 1 FROM bot_group_members m WHERE m.group_id = ${id} AND m.agent_id = b.agent_id))`;
      if (allowed.length !== memberIds.length)
        return yield* fail("Choose active bots from the same project.");
      // Editors compare updatedAt, so two writes in one millisecond must still differ.
      const at = DateTime.formatIso(
        DateTime.makeUnsafe(
          Math.max(
            DateTime.toEpochMillis(yield* DateTime.now),
            stored ? Date.parse(stored.updatedAt) + 1 : 0,
          ),
        ),
      );
      const saved = yield* sql`INSERT INTO bot_groups
      (id, project_id, name, description, created_at, updated_at)
      VALUES (${id}, ${projectId}, ${name}, ${description.trim()}, ${at}, ${at})
      ON CONFLICT(id) DO UPDATE SET name = excluded.name, description = excluded.description,
        updated_at = excluded.updated_at WHERE project_id = excluded.project_id RETURNING id`;
      if (saved.length === 0) return yield* fail("A group cannot change projects.");
      yield* sql`DELETE FROM bot_group_members WHERE group_id = ${id}`;
      const members = memberIds.map((agentId, position) => ({
        group_id: id,
        agent_id: agentId,
        position,
        president: agentId === presidentId ? 1 : 0,
      }));
      const [first, ...others] = members;
      if (!first) return yield* fail("Choose at least one group member.");
      yield* sql`INSERT INTO bot_group_members ${sql.insert([first, ...others])}`;
      yield* repository.announceAgentsChanged();
      return yield* get(id);
    },
    (effect) => repository.withChangeTransaction(effect),
    Effect.mapError(asError),
  );

  const removeGroup = Effect.fn("BotGroups.removeGroup")(
    function* (id: string) {
      const removed = yield* sql`DELETE FROM bot_groups WHERE id = ${id} RETURNING id`;
      if (removed.length > 0) yield* repository.announceAgentsChanged();
    },
    (effect) => repository.withChangeTransaction(effect),
    Effect.mapError(asError),
  );

  const peers = Effect.fn("BotGroups.peers")(function* (
    memberId: TaskAgentId,
    projectId: ProjectId,
    groupId: string | null = null,
  ) {
    const groups = yield* list({ memberId, projectId, ...(groupId && { id: groupId }) });
    const rows = yield* sql<{
      readonly id: TaskAgentId;
      readonly name: string;
      readonly intro: string | null;
    }>`
      SELECT b.agent_id AS id, a.name, b.intro_json AS intro
      FROM bots b JOIN task_agents a ON a.id = b.agent_id
      WHERE b.project_id = ${projectId} AND a.archived_at IS NULL AND a.enabled = 1
        AND b.agent_id <> ${memberId} ORDER BY a.name, b.agent_id`;
    const shown = groupId ? rows.filter((bot) => groups[0]?.memberIds.includes(bot.id)) : rows;
    return {
      // Every bot of a project can be listed here, so capabilities come only with a group.
      bots: shown.map(({ id, name, intro }) => {
        const said = Option.getOrNull(decodeIntro(intro));
        if (said === null) return { id, name };
        let left = PEER_CAPABILITIES;
        return {
          id,
          name,
          headline: said.headline,
          ...(groupId && {
            capabilities: said.capabilities.filter((item) => (left -= item.length) >= 0),
          }),
        };
      }),
      groups,
    };
  }, Effect.mapError(asError));

  return { groups: list({}), get, groupFeed, saveGroup, removeGroup, peers };
}
