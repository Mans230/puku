import * as Context from "effect/Context";
import * as Effect from "effect/Effect";

import { BotDriverError, type BotConnectorDriver } from "./types.ts";

export class BotDriverRegistry extends Context.Service<
  BotDriverRegistry,
  {
    readonly registerDriver: (driver: BotConnectorDriver) => void;
    readonly get: (id: string) => BotConnectorDriver | undefined;
    readonly list: () => ReadonlyArray<BotConnectorDriver>;
    readonly require: (id: string) => Effect.Effect<BotConnectorDriver, BotDriverError>;
  }
>()("@t3tools/tasks-server/botConnections/drivers/registry/BotDriverRegistry") {}

export function makeBotDriverRegistry(
  drivers: ReadonlyArray<BotConnectorDriver>,
): BotDriverRegistry["Service"] {
  const byId = new Map<string, BotConnectorDriver>();
  const registerDriver = (driver: BotConnectorDriver) => {
    if (byId.has(driver.id)) {
      throw new Error(`Bot connector driver '${driver.id}' is registered more than once.`);
    }
    byId.set(driver.id, driver);
  };
  for (const driver of drivers) registerDriver(driver);

  return BotDriverRegistry.of({
    registerDriver,
    get: (id) => byId.get(id),
    list: () => [...byId.values()],
    require: Effect.fn("BotDriverRegistry.require")(function* (id: string) {
      const driver = byId.get(id);
      if (driver === undefined) {
        return yield* new BotDriverError({
          code: "DRIVER_NOT_FOUND",
          message: "No bot connector driver is registered for this connection.",
          retryable: false,
        });
      }
      return driver;
    }),
  });
}
