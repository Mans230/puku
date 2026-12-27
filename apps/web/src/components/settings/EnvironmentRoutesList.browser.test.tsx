import {
  BearerConnectionProfile,
  BearerConnectionTarget,
  type ConnectionCatalogEntry,
  type ConnectionRoute,
  RelayConnectionTarget,
  mergeLearnedRoutes,
} from "@t3tools/client-runtime/connection";
import { EnvironmentId } from "@t3tools/contracts";
import * as Option from "effect/Option";
import { expect, it, vi } from "vite-plus/test";

const commands = vi.hoisted(() => ({
  confirm: vi.fn(async () => false),
  pair: vi.fn(async () => ({ _tag: "Success" })),
}));
vi.mock(import("~/confirmDialog"), async (importOriginal) => ({
  ...(await importOriginal()),
  requestConfirmDialog: commands.confirm,
}));

vi.mock(import("~/state/session"), async (importOriginal) => ({
  ...(await importOriginal()),
  usePreparedConnection: (() =>
    Option.some({
      target: RELAY.target,
      descriptor: { capabilities: { sessionKeyPairing: true, accessTokenRenewal: true } },
    })) as never,
}));

vi.mock(import("~/state/use-atom-command"), async (importOriginal) => ({
  ...(await importOriginal()),
  useAtomCommand: ((_: unknown, name: string) =>
    name === "Pair directly" ? commands.pair : async () => ({ _tag: "Success" })) as never,
}));

import { render } from "../../../test/render";
import type { EnvironmentPresentation } from "~/state/environments";
import { EnvironmentRoutesList } from "./EnvironmentRoutesList";

const ENVIRONMENT_ID = EnvironmentId.make("environment-1");
const RELAY: ConnectionRoute = {
  target: new RelayConnectionTarget({ environmentId: ENVIRONMENT_ID, label: "Desk" }),
  profile: Option.none(),
};

function direct(id: string, httpBaseUrl: string): ConnectionRoute {
  return {
    target: new BearerConnectionTarget({
      environmentId: ENVIRONMENT_ID,
      label: "Desk",
      connectionId: id,
    }),
    profile: Option.some(
      new BearerConnectionProfile({
        connectionId: id,
        environmentId: ENVIRONMENT_ID,
        label: "Desk",
        httpBaseUrl,
        wsBaseUrl: httpBaseUrl.replace(/^http/, "ws"),
      }),
    ),
  };
}

const LAN = direct("lan", "http://192.168.1.10:3773/");

function routesList(routes: ReadonlyArray<ConnectionRoute>, connected = false) {
  const [first, ...rest] = routes;
  const entry: ConnectionCatalogEntry = {
    target: first!.target,
    profile: first!.profile,
    alternateRoutes: rest,
    enabled: true,
  };
  const environment: EnvironmentPresentation = {
    environmentId: ENVIRONMENT_ID,
    label: "Desk",
    displayUrl: null,
    relayManaged: false,
    pinned: false,
    entry,
    connection: { phase: connected ? "connected" : "available", error: null, traceId: null },
    serverConfig: null,
    refusedRouteIds: [],
  };
  return <EnvironmentRoutesList environment={environment} onAddRoute={() => undefined} />;
}

it("does not offer to remove the only route a found-automatically route depends on", async () => {
  const paired: ConnectionCatalogEntry = {
    target: LAN.target,
    profile: LAN.profile,
    alternateRoutes: [],
    enabled: true,
  };
  const learned = mergeLearnedRoutes({
    entry: paired,
    activeRoute: LAN,
    reported: [{ httpBaseUrl: "https://desk.tail1234.ts.net/", kind: "tailnet" }],
    allowInsecure: true,
  })!;
  await using screen = await render(routesList(learned));
  await expect.element(screen.getByText(/found automatically/)).toBeVisible();

  expect(screen.getByRole("button", { name: "Remove LAN route" }).elements()).toHaveLength(0);
});

it("asks before pairing a discovered HTTP route and leaves it unpaired on cancel", async () => {
  const learned = mergeLearnedRoutes({
    entry: { ...RELAY, enabled: true },
    activeRoute: RELAY,
    reported: [{ httpBaseUrl: "http://192.168.1.10:3773/", kind: "lan" }],
    allowInsecure: true,
  })!;
  await using screen = await render(routesList(learned, true));
  await expect.element(screen.getByText(/unencrypted HTTP route/)).toBeVisible();
  const button = screen.getByRole("button", { name: "Pair directly" });
  await button.click();
  expect(commands.confirm).toHaveBeenCalledWith(expect.stringContaining("192.168.1.10"), {
    initialFocus: "cancel",
  });
  expect(commands.pair).not.toHaveBeenCalled();
  commands.confirm.mockResolvedValueOnce(true);
  await button.click();
  expect(commands.pair).toHaveBeenCalledOnce();
});
