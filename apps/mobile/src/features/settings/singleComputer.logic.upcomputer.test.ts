import { EnvironmentId } from "@t3tools/contracts";
import { expect, it } from "vite-plus/test";

import { chosenComputer } from "./singleComputer.logic";

it("never picks a computer for the person when several are in view", () => {
  const laptop = { environmentId: EnvironmentId.make("laptop") };
  const server = { environmentId: EnvironmentId.make("server") };
  expect(chosenComputer([], laptop.environmentId)).toBeUndefined();
  expect(chosenComputer([laptop], null)).toBe(laptop);
  expect(chosenComputer([laptop, server], null)).toBeUndefined();
  expect(chosenComputer([laptop, server], server.environmentId)).toBe(server);
  // The filter moved away from the picked computer: use the only one left, or ask again.
  expect(chosenComputer([laptop], server.environmentId)).toBe(laptop);
  const desktop = { environmentId: EnvironmentId.make("desktop") };
  expect(chosenComputer([laptop, desktop], server.environmentId)).toBeUndefined();
});
