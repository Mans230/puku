import { RegistryContext, useAtomValue } from "@effect/atom-react";
import { PrimaryConnectionTarget } from "@t3tools/client-runtime/connection";
import { createEnvironmentThreadShellAtoms } from "@t3tools/client-runtime/state/threads";
import {
  EnvironmentId,
  ProjectId,
  ProviderInstanceId,
  RuntimeRequestId,
  ThreadId,
  type OrchestrationV2ThreadShell,
} from "@t3tools/contracts";
import { TaskAgentId, type Bot } from "@t3tools/tasks-contracts/v1";
import * as Option from "effect/Option";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import { act, createElement, useLayoutEffect } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, onTestFinished, vi } from "vite-plus/test";

import {
  v2Now,
  v2ShellSnapshot,
  v2ThreadShell,
} from "../../../../../packages/client-runtime/src/state/orchestrationV2TestFixtures";
import { botRowStatusAtom, groupTurnsAtom } from "./botState";
import {
  changeBotForm,
  forgetBotForm,
  syncBotForm,
  useBotFormChanges,
  useBotFormValues,
  useBotTextField,
  type BotFormChanges,
} from "./botFormStore";

it("releases a reverted phone edit before another setting is saved", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const key = "test.settings";
  const saved = {
    agent: {
      id: TaskAgentId.make("bot:ivy"),
      name: "Ivy",
      config: {
        instructions: "Review it.",
        modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "test" },
      },
    },
    projectId: ProjectId.make("project"),
  } as Bot;
  const root = createRoot(document.createElement("div"));
  const states: BotFormChanges[] = [];
  const names: ReturnType<typeof useBotTextField>[] = [];
  function Sheet() {
    const edits = useBotFormChanges(key);
    const form = useBotFormValues(key);
    const field = useBotTextField(form.name ?? "", (name) => changeBotForm(key, { name }));
    useLayoutEffect(() => {
      names.push(field);
    }, [field]);
    useLayoutEffect(() => {
      states.push(edits);
    }, [edits]);
    return null;
  }
  try {
    await act(() => root.render(createElement(Sheet)));
    await act(() => syncBotForm(key, saved));
    await act(() => changeBotForm(key, { memoryMode: "agent" }));
    await act(() => names.at(-1)!.onChangeText("Ivy "));
    expect(names.at(-1)?.value).toBe("Ivy ");
    expect(states.at(-1)).toEqual({ memoryMode: "agent" });
    await act(() => names.at(-1)!.onChangeText(names.at(-1)!.value + "Two"));
    expect(names.at(-1)?.value).toBe("Ivy Two");
    expect(states.at(-1)?.name).toBe("Ivy Two");
    await act(() => names.at(-1)!.onChangeText("Ivy"));
    expect(states.at(-1)).toEqual({ memoryMode: "agent" });
    await act(() => changeBotForm(key, { instructions: "  Review it.\n" }));
    await act(() => syncBotForm(key, { ...saved, memoryMode: "agent" }));
    expect(states.at(-1)).toEqual({});
    await act(() => syncBotForm(key, { ...saved, agent: { ...saved.agent, name: "Desktop" } }));
    expect(names.at(-1)?.value).toBe("Desktop");
    await act(() => changeBotForm(key, { name: "Still typing" }));
    await act(() => syncBotForm(key, saved));
    expect(states.at(-1)).toEqual({ name: "Still typing" });
  } finally {
    await act(() => root.unmount());
    forgetBotForm(key);
    vi.unstubAllGlobals();
  }
});

it("keeps streaming ticks out of bot rows and group refreshes without losing requests", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  onTestFinished(() => {
    vi.unstubAllGlobals();
  });
  const registry = AtomRegistry.make();
  onTestFinished(() => registry.dispose());
  const environmentId = EnvironmentId.make("computer");
  const snapshot = Atom.make(v2ShellSnapshot);
  const target = new PrimaryConnectionTarget({
    environmentId,
    label: "Computer",
    httpBaseUrl: "https://example.test",
    wsBaseUrl: "wss://example.test",
  });
  const shells = createEnvironmentThreadShellAtoms({
    catalogValueAtom: Atom.make({
      isReady: true,
      entries: new Map([[environmentId, { target, profile: Option.none(), enabled: true }]]),
    }),
    connectionPhaseAtom: () => Atom.make("connected" as const),
    snapshotAtom: () => snapshot,
    shellStateAtom: () => Atom.make({ status: "live" as const, removedAt: new Map() }),
    threadFamilyAtom: () => Atom.make(AsyncResult.initial()),
    hiddenThreadTagsAtom: () => Atom.make(null),
    threadGroupsEnabledAtom: () => Atom.make(true),
  });
  const chat: OrchestrationV2ThreadShell = {
    ...v2ThreadShell,
    status: "running",
    activityRunStatus: "running",
    itemCount: 1,
  };
  const task = { ...v2ThreadShell, id: ThreadId.make("background") };
  const other = { ...chat, id: ThreadId.make("unrelated") };
  const idle = Array.from({ length: 125 }, (_, index) => ({
    ...v2ThreadShell,
    id: ThreadId.make(`idle-${index}`),
  }));
  const member = { threadId: chat.id, activeTaskRunThreadIds: [task.id] };
  const publish = (...threads: OrchestrationV2ThreadShell[]) =>
    registry.set(snapshot, { ...v2ShellSnapshot, threads: [...threads, ...idle] });
  publish(chat, task, other);

  const row = botRowStatusAtom(environmentId, member, shells.threadShellAtom);
  const turns = groupTurnsAtom(environmentId, [member], shells.quietThreadShellAtom);
  const allChanged = vi.fn();
  const rowChanged = vi.fn();
  const turnsChanged = vi.fn();
  onTestFinished(registry.subscribe(shells.threadShellsAtom, allChanged));
  onTestFinished(registry.subscribe(row, rowChanged));
  onTestFinished(registry.subscribe(turns, turnsChanged));
  expect(registry.get(row)?.kind).toBe("working");

  // Measure commits with the same React bindings the app uses. Each tick has its own update,
  // so automatic batching can't hide a render. This measures subscriptions, not phone frame time.
  const wholeListCommits = vi.fn();
  const statusCommits = vi.fn();
  function WholeList() {
    const list = useAtomValue(shells.threadShellsAtom);
    useLayoutEffect(() => {
      wholeListCommits(list);
    });
    return null;
  }
  function BotStatus() {
    const status = useAtomValue(row);
    useLayoutEffect(() => {
      statusCommits(status);
    });
    return null;
  }
  const root = createRoot(document.createElement("div"));
  using _root = { [Symbol.dispose]: () => act(() => root.unmount()) };
  await act(async () =>
    root.render(
      createElement(
        RegistryContext,
        { value: registry },
        createElement(WholeList),
        createElement(BotStatus),
      ),
    ),
  );
  wholeListCommits.mockClear();
  statusCommits.mockClear();
  for (let itemCount = 2; itemCount <= 101; itemCount++) {
    await act(async () => publish({ ...chat, itemCount }, task, { ...other, itemCount }));
  }
  expect(allChanged).toHaveBeenCalledTimes(100);
  expect(rowChanged).not.toHaveBeenCalled();
  expect(turnsChanged).not.toHaveBeenCalled();
  expect(wholeListCommits).toHaveBeenCalledTimes(100);
  expect(statusCommits).not.toHaveBeenCalled();

  const approval = {
    id: RuntimeRequestId.make("approval"),
    kind: "command",
    createdAt: v2Now,
  } as const;
  const waiting = { ...task, pendingRuntimeRequest: approval };
  await act(async () => publish(chat, waiting, other));
  expect(wholeListCommits).toHaveBeenCalledTimes(101);
  expect(statusCommits).toHaveBeenCalledTimes(1);
  expect(registry.get(row)?.detail).toBe("chatTaskApproval");
  expect(turnsChanged).not.toHaveBeenCalled();
  await act(async () => publish(chat, waiting, { ...other, pendingRuntimeRequest: approval }));
  expect(rowChanged).toHaveBeenCalledTimes(1);
  await act(async () => publish({ ...chat, pendingRuntimeRequest: approval }, task, other));
  expect(turnsChanged).toHaveBeenCalledTimes(1);
  await act(async () =>
    publish({ ...chat, pendingRuntimeRequest: { ...approval, kind: "user_input" } }, task, other),
  );
  expect(turnsChanged).toHaveBeenCalledTimes(2);
  expect(registry.get(row)?.kind).toBe("input");
});
