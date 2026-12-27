import { expect, it } from "vite-plus/test";

import { mobileTasksAccess } from "./mobileTasksAccess";

it("keeps lists readable when a connected device loses permission to make changes", () => {
  const full = mobileTasksAccess("enabled", true);
  expect(full).toMatchObject({
    canMutateAgents: true,
    canMutateTasks: true,
    canMutateAutomations: true,
  });
  const reader = mobileTasksAccess("enabled", false);
  expect(reader).toMatchObject({
    canReadAgents: true,
    canReadTasks: true,
    canReadAutomations: true,
    canMutateAgents: false,
    canMutateTasks: false,
    canMutateAutomations: false,
  });
  expect(mobileTasksAccess("enabled", false)).toBe(reader);
  expect(mobileTasksAccess("enabled", true)).toBe(full);
});

it("never turns a missing or pending Tasks capability into permission to edit", () => {
  for (const canOperate of [false, true]) {
    expect(mobileTasksAccess(null, canOperate)).toBeNull();
    for (const state of ["loading", "unavailable"] as const) {
      expect(mobileTasksAccess(state, canOperate)).toMatchObject({
        availability: state,
        canReadTasks: false,
        canMutateAgents: false,
        canMutateTasks: false,
        canMutateAutomations: false,
      });
    }
  }
});
