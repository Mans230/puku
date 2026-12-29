import { EnvironmentId, PositiveInt, ProjectId } from "@t3tools/contracts";
import { sharedMemoryProjectName } from "@t3tools/tasks-client/sharedMemory/sharedMemorySettings";
import { expect, it } from "vite-plus/test";

import { sharedMemoryHeading } from "./sharedMemoryHeading";

it("tells one topic apart in two projects, in a removed one and everywhere", () => {
  const environmentId = EnvironmentId.make("computer");
  const projects = ["shop", "blog"].map((id) => ({
    environmentId,
    id: ProjectId.make(id),
    title: `The ${id}`,
  }));
  const heading = (projectId: string | null) => {
    const fact = {
      projectId: projectId === null ? null : ProjectId.make(projectId),
      subjectKey: "density",
      versionNumber: PositiveInt.make(2),
    };
    const scope = sharedMemoryProjectName(projects, environmentId, fact) ?? "Global";
    return sharedMemoryHeading("Designs", scope, fact);
  };
  expect(["shop", "blog", "removed", null].map(heading)).toEqual([
    "Designs · The shop · density · v2",
    "Designs · The blog · density · v2",
    "Designs · removed · density · v2",
    "Designs · Global · density · v2",
  ]);
});
