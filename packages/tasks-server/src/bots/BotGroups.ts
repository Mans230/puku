import type { ProjectId } from "@t3tools/contracts";
import {
  type BotGroup,
  BotGroupWriteInput,
  type TaskAgentId,
  TaskError,
} from "@t3tools/tasks-contracts/v1";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type * as SqlClient from "effect/sql/SqlClient";

type GroupRow = Omit<BotGroup, "memberIds" | "presidentId"> & {
  readonly agentId: TaskAgentId | null;
  readonly president: number | null;
};
const fail = (message: string) => new TaskError({ message });
const decodeGroup = Schema.decodeEffect(BotGroupWriteInput);
const isTaskError = Schema.is(TaskError);
const asError = (cause: unknown) =>
  isTaskError(cause) ? cause : new TaskError({ message: "Couldn't access bot groups.", cause });

export function makeBotGroups(sql: SqlClient.SqlClient) {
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

  const saveGroup = Effect.fn("BotGroups.saveGroup")(
    function* (input: BotGroupWriteInput) {
      const parsed = yield* decodeGroup(input).pipe(
        Effect.mapError(() => fail("Check the group's name, description and members.")),
      );
      const { id, projectId, name, description, memberIds, presidentId } = parsed;
      if (new Set(memberIds).size !== memberIds.length)
        return yield* fail("Each bot can join the group only once.");
      if (presidentId !== null && !memberIds.includes(presidentId))
        return yield* fail("Choose a president from the group members.");
      const active =
        yield* sql`SELECT b.agent_id FROM bots b JOIN task_agents a ON a.id = b.agent_id
      WHERE b.project_id = ${projectId} AND a.archived_at IS NULL AND a.enabled = 1
        AND ${sql.in("b.agent_id", memberIds)}`;
      if (active.length !== memberIds.length)
        return yield* fail("Choose active bots from the same project.");
      const at = DateTime.formatIso(yield* DateTime.now);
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
      return yield* get(id);
    },
    sql.withTransaction,
    Effect.mapError(asError),
  );

  const removeGroup = (id: string) =>
    sql`DELETE FROM bot_groups WHERE id = ${id}`.pipe(Effect.asVoid, Effect.mapError(asError));

  const peers = Effect.fn("BotGroups.peers")(function* (
    memberId: TaskAgentId,
    projectId: ProjectId,
    groupId: string | null = null,
  ) {
    const groups = yield* list({ memberId, projectId, ...(groupId && { id: groupId }) });
    const bots = yield* sql<{ readonly id: TaskAgentId; readonly name: string }>`
      SELECT b.agent_id AS id, a.name FROM bots b JOIN task_agents a ON a.id = b.agent_id
      WHERE b.project_id = ${projectId} AND a.archived_at IS NULL AND a.enabled = 1
        AND b.agent_id <> ${memberId} ORDER BY a.name, b.agent_id`;
    return {
      bots: groupId ? bots.filter((bot) => groups[0]?.memberIds.includes(bot.id)) : bots,
      groups,
    };
  }, Effect.mapError(asError));

  return { groups: list({}), get, saveGroup, removeGroup, peers };
}
