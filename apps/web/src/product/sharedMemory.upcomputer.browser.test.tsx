import "~/index.css";
import { RegistryContext } from "@effect/atom-react";
import { EnvironmentId } from "@t3tools/contracts";
import {
  SHARED_MEMORY_RPC_METHODS,
  type SharedMemoryForgetInput,
  type SharedMemoryListInput,
  type SharedMemorySaveInput,
  TaskError,
} from "@t3tools/tasks-contracts/v1";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import { AtomRegistry } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import { SharedMemorySettingsContent } from "../../../../packages/tasks-web/src/sharedMemory/SharedMemorySettingsPage.tsx";
import { installBotServer } from "../../test/fakeBotServer";
import { render } from "../../test/render";
import { environmentProjects } from "../state/projects";

const now = "2026-12-29T12:00:00.000Z";
const version = {
  id: "fact",
  slot: "design_taste",
  subjectKey: "density",
  projectId: null,
  value: "Prefers dense layouts",
  versionNumber: 2,
  validFrom: now,
  validTo: null,
  isCurrent: true,
  status: "active",
};

const installServer = (
  status: () => Effect.Effect<unknown, TaskError>,
  methods: Readonly<Record<string, (input: never) => unknown>> = {},
) =>
  installBotServer([], {
    methods: {
      [SHARED_MEMORY_RPC_METHODS.status]: status,
      [SHARED_MEMORY_RPC_METHODS.list]: () =>
        Effect.succeed({ items: [{ current: version, historyCount: 1 }] }),
      [SHARED_MEMORY_RPC_METHODS.history]: () =>
        Effect.succeed({ versions: [{ ...version, id: "older", value: "Prefers airy layouts" }] }),
      [SHARED_MEMORY_RPC_METHODS.extractNow]: () =>
        Effect.succeed({ processedThreads: 2, changesApplied: 1, unsupportedThreads: 1 }),
      [SHARED_MEMORY_RPC_METHODS.subscribe]: () => Stream.never,
      ...methods,
    },
  });

const settings = {
  settings: { enabled: true, autoLearn: true, includeOrdinaryChats: false },
  totalCurrent: 1,
  lastError: "The provider is offline",
};

it("shows no switches until the computer answers, and recovers from a failed load", async () => {
  let answer: Effect.Effect<unknown, TaskError> = Effect.never;
  using _ = installServer(() => answer);
  const page = (id: string) => (
    <SharedMemorySettingsContent key={id} environmentId={EnvironmentId.make(id)} canWrite />
  );
  await using screen = await render(page("memory-loading"));
  await expect.element(screen.getByText("Loading…")).toBeVisible();
  expect(screen.getByRole("switch").elements()).toHaveLength(0);

  answer = Effect.fail(new TaskError({ message: "Offline" }));
  await screen.rerender(page("memory-failing"));
  await expect.element(screen.getByRole("alert")).toBeVisible();
  expect(screen.getByRole("switch").elements()).toHaveLength(0);

  answer = Effect.succeed(settings);
  await userEvent.click(screen.getByRole("button", { name: "Try again" }));
  await expect
    .element(screen.getByRole("switch", { name: "Enable across all bots and chats" }))
    .toBeChecked();
  await expect
    .element(screen.getByRole("switch", { name: "Include ordinary chats" }))
    .not.toBeChecked();
  await expect.element(screen.getByRole("alert")).not.toBeInTheDocument();
});

it("says what learning did and shows a fact's earlier versions", async () => {
  using _ = installServer(() => Effect.succeed(settings));
  await using screen = await render(
    <SharedMemorySettingsContent environmentId={EnvironmentId.make("memory-learning")} canWrite />,
  );
  await expect
    .element(screen.getByText("Last problem while learning: The provider is offline"))
    .toBeVisible();
  await userEvent.click(screen.getByRole("button", { name: "Learn now" }));
  await expect
    .element(
      screen.getByText(
        "Read 2 chats. Updated 1 memory. 1 chat uses a provider that Puku can't learn from yet.",
      ),
    )
    .toBeVisible();
  await userEvent.click(screen.getByRole("button", { name: "History (1)" }));
  await expect.element(screen.getByText("Prefers airy layouts")).toBeVisible();
});

it("names each fact's project, and lets a person find and forget a retired one", async () => {
  const fact = (id: string, projectId: string | null) => ({
    current: { ...version, id, projectId, value: `Fact ${id}` },
    historyCount: 0,
  });
  const ended = {
    current: {
      ...version,
      id: "ended",
      value: "Prefers airy layouts",
      validTo: now,
      isCurrent: false,
      status: "superseded",
      retirementReason: "Changed their mind",
    },
    historyCount: 1,
  };
  let retired = [ended];
  const forgotten: string[] = [];
  const saved: SharedMemorySaveInput[] = [];
  const environmentId = EnvironmentId.make("memory-projects");
  const projects = AtomRegistry.make({
    initialValues: [
      [environmentProjects.projectsAtom, [{ environmentId, id: "shop", title: "Web shop" }]],
    ],
  });
  // An unused atom gives up its starting value before the page reads it.
  projects.mount(environmentProjects.projectsAtom);
  using _ = installServer(() => Effect.succeed(settings), {
    [SHARED_MEMORY_RPC_METHODS.list]: (input: SharedMemoryListInput) =>
      Effect.sync(() => ({
        items: input.retired
          ? retired
          : [fact("everywhere", null), fact("known", "shop"), fact("removed", "old-project")],
      })),
    [SHARED_MEMORY_RPC_METHODS.save]: (input: SharedMemorySaveInput) =>
      Effect.sync(() => {
        saved.push(input);
        return { changed: true, item: fact("new", input.projectId ?? null) };
      }),
    [SHARED_MEMORY_RPC_METHODS.forget]: ({ id }: SharedMemoryForgetInput) =>
      Effect.sync(() => {
        forgotten.push(id);
        retired = [];
        return { forgotten: true };
      }),
  });
  await using screen = await render(
    <RegistryContext value={projects}>
      <SharedMemorySettingsContent environmentId={environmentId} canWrite />
    </RegistryContext>,
  );
  for (const scope of ["Global", "Web shop", "old-project"])
    await expect.element(screen.getByText(scope, { exact: true })).toBeVisible();
  await expect.element(screen.getByText("Prefers airy layouts")).not.toBeInTheDocument();

  await userEvent.click(screen.getByRole("button", { name: "Retired (1)" }));
  await expect.element(screen.getByText("Prefers airy layouts")).toBeVisible();
  await expect.element(screen.getByText("Retired because: Changed their mind")).toBeVisible();
  await expect
    .element(screen.getByRole("button", { name: "Edit and keep previous versions" }))
    .not.toBeInTheDocument();
  await userEvent.click(screen.getByRole("button", { name: "Forget" }));
  expect(forgotten).toEqual([]);
  await userEvent.click(screen.getByRole("button", { name: "Forget all versions" }));
  await expect.element(screen.getByText(/^No retired memories/)).toBeVisible();
  expect(forgotten).toEqual(["ended"]);
  await userEvent.click(screen.getByRole("button", { name: "Add", exact: true }));
  const scope = screen.getByRole("combobox", { name: "Memory scope" });
  await expect.element(scope).toHaveTextContent("All projects");
  await userEvent.click(scope);
  await userEvent.click(screen.getByRole("option", { name: "This project · Web shop" }));
  await userEvent.fill(
    screen.getByPlaceholder("Topic key (e.g. ui-density, coding-models)"),
    "density",
  );
  await userEvent.fill(screen.getByPlaceholder("What should every bot know?"), "Dense layouts");
  await userEvent.click(screen.getByRole("button", { name: "Save", exact: true }));
  await vi.waitFor(() =>
    expect(saved).toMatchObject([{ subjectKey: "density", projectId: "shop" }]),
  );
});

it("saves an edit against the version it started from, and keeps the text when refused", async () => {
  const saved: SharedMemorySaveInput[] = [];
  using _ = installServer(() => Effect.succeed(settings), {
    [SHARED_MEMORY_RPC_METHODS.save]: (input: SharedMemorySaveInput) =>
      Effect.suspend(() => {
        saved.push(input);
        return Effect.fail(new TaskError({ code: "shared_memory_stale", message: "It changed" }));
      }),
  });
  await using screen = await render(
    <SharedMemorySettingsContent environmentId={EnvironmentId.make("memory-editing")} canWrite />,
  );
  await userEvent.click(screen.getByRole("button", { name: "Edit and keep previous versions" }));
  const value = screen.getByPlaceholder("What should every bot know?");
  await userEvent.fill(value, "Prefers very dense layouts");
  await userEvent.click(screen.getByRole("button", { name: "Save new version" }));
  await vi.waitFor(() =>
    expect(saved).toMatchObject([
      { subjectKey: "density", value: "Prefers very dense layouts", expectedVersionId: "fact" },
    ]),
  );
  await expect.element(value).toHaveValue("Prefers very dense layouts");

  await userEvent.click(screen.getByRole("button", { name: "Cancel" }));
  await userEvent.click(screen.getByRole("button", { name: "Add" }));
  await expect.element(screen.getByText("All projects", { exact: true })).toBeVisible();
  await userEvent.fill(screen.getByPlaceholder(/^Topic key/), "spacing");
  await userEvent.fill(value, "Likes wide margins");
  await userEvent.click(screen.getByRole("button", { name: "Save", exact: true }));
  await vi.waitFor(() => expect(saved).toHaveLength(2));
  expect(saved[1]).not.toHaveProperty("expectedVersionId");
});
