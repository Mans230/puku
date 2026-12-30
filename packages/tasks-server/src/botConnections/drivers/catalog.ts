import { BOT_CONNECTOR_CATALOG } from "@t3tools/tasks-contracts/v1";

import type { BotConnectorCatalogEntry } from "./types.ts";

export { BOT_CONNECTOR_CATALOG };

const catalogById: ReadonlyMap<string, BotConnectorCatalogEntry> = new Map(
  BOT_CONNECTOR_CATALOG.map((entry) => [entry.id, entry]),
);

export function getConnectorCatalogEntry(id: string): BotConnectorCatalogEntry | undefined {
  return catalogById.get(id);
}
