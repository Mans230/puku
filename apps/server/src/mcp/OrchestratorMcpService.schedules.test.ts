import { expect, it } from "@effect/vitest";
import { EnvironmentId, ProjectId, ProviderInstanceId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";

import * as McpToolkitSupport from "../../testkit/McpToolkitSupport.ts";
import { descriptorOf } from "../peer/PeerLinks.testkit.ts";
import * as Schedules from "../scheduledTasks/ScheduledTaskService.ts";
import type { McpInvocationScope } from "./McpInvocationContext.ts";
import * as Mcp from "./OrchestratorMcpService.ts";

const environment = descriptorOf("schedule-test", "Schedule test");

const layerCore = McpToolkitSupport.makeMcpTestBaseLayer({
  prefix: "t3-mcp-schedules-test-",
  name: "mcp-schedules-test",
  environmentDescriptor: environment,
});

const client: McpInvocationScope = {
  environmentId: EnvironmentId.make("schedule-test"),
  requestNamespace: "client",
  thread: undefined,
  client: { sessionId: "client", label: "Test", access: "full-access" },
  capabilities: new Set(["orchestration"]),
  issuedAt: 1,
};

const fixture = Effect.gen(function* () {
  const schedules = yield* Schedules.ScheduledTaskService;
  const { task } = yield* schedules.upsert({
    title: "Scheduled review",
    prompt: "Review",
    projectId: ProjectId.make("project"),
    schedule: { type: "interval", everyMs: 60_000 },
    enabled: true,
    workspaceStrategy: { type: "root" },
    modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "test" },
    runtimeMode: "full-access",
    interactionMode: "default",
  });
  return { schedules, id: task.id };
});

it.effect(
  "routine summaries expose activity and trigger metadata without tokens or gate commands",
  () =>
    Effect.gen(function* () {
      const { schedules, id } = yield* fixture;
      const saved = (yield* schedules.list()).tasks[0]!;
      const listing = Schedules.ScheduledTaskService.of({
        ...schedules,
        list: () =>
          schedules.list().pipe(
            Effect.map((list) => ({
              ...list,
              tasks: [
                {
                  ...saved,
                  schedule: { type: "webhook" as const, signature: null },
                  webhook: {
                    path: "/private",
                    url: "https://example.com/private",
                    hasSecret: true,
                  },
                  destination: "bot_task" as const,
                  runCount: 3,
                  lastRunAt: saved.createdAt,
                  lastRunError: "Could not start.",
                },
                {
                  ...saved,
                  schedule: { type: "monitor" as const, everyMs: 60000 },
                  gateScript: "private-script",
                },
              ],
            })),
          ),
      });
      const result = yield* Mcp.OrchestratorMcpService.pipe(
        Effect.flatMap((mcp) => mcp.listScheduledTasks(client, {})),
        Effect.provide(Mcp.layer),
        Effect.provideService(Schedules.ScheduledTaskService, listing),
      );
      expect(result.tasks[0]).toMatchObject({
        scheduledTaskId: id,
        destination: "bot_task",
        runCount: 3,
        lastRunAt: saved.createdAt,
        lastRunError: "Could not start.",
        webhookSignature: "set",
      });
      expect(result.tasks[1]).toMatchObject({
        destination: "thread",
        schedule: { type: "monitor", everyMs: 60000 },
        hasGateScript: true,
      });
      for (const task of result.tasks) {
        expect(task).not.toHaveProperty("gateScript");
        expect(task).not.toHaveProperty("webhookUrl");
        expect(task).not.toHaveProperty("prompt");
      }
    }).pipe(Effect.provide(layerCore)),
);

it.effect("an MCP edit cannot recreate a concurrently deleted schedule", () =>
  Effect.gen(function* () {
    const { schedules, id } = yield* fixture;
    const editing = Schedules.ScheduledTaskService.of({
      ...schedules,
      list: () => schedules.list().pipe(Effect.tap(() => schedules.delete({ id }))),
    });
    const result = yield* Mcp.OrchestratorMcpService.pipe(
      Effect.flatMap((mcp) =>
        mcp.updateScheduledTask(client, { scheduledTaskId: id, enabled: false }),
      ),
      Effect.provide(Mcp.layer),
      Effect.provideService(Schedules.ScheduledTaskService, editing),
      Effect.result,
    );
    expect((yield* schedules.list()).tasks).toEqual([]);
    expect(result._tag).toBe("Failure");
  }).pipe(Effect.provide(layerCore)),
);
