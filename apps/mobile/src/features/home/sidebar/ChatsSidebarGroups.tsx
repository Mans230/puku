import type { EnvironmentId, ScopedProjectRef } from "@t3tools/contracts";

import { BotsStripSection } from "../../bots/BotsStripSection";
import type { BotSection } from "../../bots/botState";
import { SidebarComputersGroup, type SidebarComputer } from "./SidebarPickGroups";

/**
 * The top header above the virtualized Projects and Threads list:
 * Computers (when 2+ computers exist) and the unified 4-across Bots & Groups strip.
 */
export function ChatsSidebarGroups(props: {
  readonly computers: ReadonlyArray<SidebarComputer>;
  readonly selectedEnvironmentId: EnvironmentId | null;
  readonly onEnvironmentChange: (environmentId: EnvironmentId | null) => void;
  readonly botSections: ReadonlyArray<BotSection>;
  readonly selectedThreadKey: string | null;
  readonly botProjectRefs: ReadonlyArray<ScopedProjectRef> | null;
  readonly query: string;
}) {
  return (
    <>
      <SidebarComputersGroup
        computers={props.computers}
        selectedEnvironmentId={props.selectedEnvironmentId}
        onSelect={props.onEnvironmentChange}
      />
      <BotsStripSection
        sections={props.botSections}
        projectRefs={props.botProjectRefs}
        query={props.query}
        selectedThreadKey={props.selectedThreadKey}
      />
    </>
  );
}
