import { assert, test } from "vite-plus/test";

import { BOT_CONNECTOR_CATALOG, getConnectorCatalogEntry } from "./catalog.ts";
import { BOT_CONNECTOR_DRIVER_IDS } from "./types.ts";

const slotPattern = /^[a-z0-9][a-z0-9-]*$/;

test("the catalog covers every driver exactly once with unique ids", () => {
  const ids = BOT_CONNECTOR_CATALOG.map((entry) => entry.id);
  assert.equal(ids.length, 10);
  assert.equal(new Set(ids).size, ids.length);
  assert.deepStrictEqual([...ids].sort(), [...BOT_CONNECTOR_DRIVER_IDS].sort());
});

test("every catalog entry carries complete display metadata", () => {
  for (const entry of BOT_CONNECTOR_CATALOG) {
    assert.isString(entry.id);
    assert.isAbove(entry.name.trim().length, 0, entry.id);
    assert.isAbove(entry.description.trim().length, 0, entry.id);
    assert.include(["app", "mcp", "http"], entry.kind, entry.id);
    assert.isAbove(entry.authModes.length, 0, entry.id);
    assert.isAbove(entry.defaultOperations.length, 0, entry.id);
    assert.equal(entry.docsSlug, entry.id);
    assert.isBoolean(entry.supportsInbound);
    assert.isBoolean(entry.supportsOutbound);
    assert.isBoolean(entry.supportsToolDiscovery);
  }
  const slugs = BOT_CONNECTOR_CATALOG.map((entry) => entry.docsSlug);
  assert.equal(new Set(slugs).size, slugs.length);
});

test("auth modes are limited to the supported modes", () => {
  const supported = new Set(["token", "oauth", "basic", "api-key", "none"]);
  for (const entry of BOT_CONNECTOR_CATALOG) {
    for (const mode of entry.authModes) {
      assert.isTrue(supported.has(mode), `${entry.id}: ${mode}`);
    }
    assert.equal(new Set(entry.authModes).size, entry.authModes.length, entry.id);
  }
});

test("every catalog entry declares well-formed, unique credential slots", () => {
  for (const entry of BOT_CONNECTOR_CATALOG) {
    assert.isArray(entry.credentialSlots, entry.id);
    const slots = entry.credentialSlots.map((slot) => slot.slot);
    assert.equal(new Set(slots).size, slots.length, entry.id);
    for (const slot of entry.credentialSlots) {
      assert.match(slot.slot, slotPattern, entry.id);
      assert.isAbove(slot.label.trim().length, 0, `${entry.id}:${slot.slot}`);
      assert.isAbove(slot.description.trim().length, 0, `${entry.id}:${slot.slot}`);
      assert.isBoolean(slot.required);
      assert.isBoolean(slot.secret);
    }
  }
});

test("app connectors require at least one credential and some secret slot", () => {
  for (const entry of BOT_CONNECTOR_CATALOG) {
    if (entry.kind !== "app") continue;
    assert.isTrue(
      entry.credentialSlots.some((slot) => slot.required),
      `${entry.id} needs a required slot`,
    );
    assert.isTrue(
      entry.credentialSlots.some((slot) => slot.required && slot.secret),
      `${entry.id} needs a required secret slot`,
    );
  }
});

test("inbound connectors authenticate with a secret credential or inbound-only support", () => {
  for (const entry of BOT_CONNECTOR_CATALOG) {
    if (!entry.supportsInbound) continue;
    assert.isTrue(entry.supportsOutbound, entry.id);
    assert.isTrue(
      entry.credentialSlots.some((slot) => slot.secret),
      `${entry.id} needs a secret slot for inbound verification`,
    );
  }
});

test("lookup returns the catalog entry for every known id", () => {
  for (const entry of BOT_CONNECTOR_CATALOG) {
    assert.strictEqual(getConnectorCatalogEntry(entry.id), entry);
  }
});

test("lookup returns undefined for unknown or differently cased ids", () => {
  assert.isUndefined(getConnectorCatalogEntry("slack-bot"));
  assert.isUndefined(getConnectorCatalogEntry(""));
  assert.isUndefined(getConnectorCatalogEntry("SLACK"));
  assert.isUndefined(getConnectorCatalogEntry("custom"));
});

test("custom connectors are the only non-app kinds and do not require credentials", () => {
  const httpEntry = getConnectorCatalogEntry("custom-http");
  const mcpEntry = getConnectorCatalogEntry("custom-mcp");
  assert.equal(httpEntry?.kind, "http");
  assert.equal(mcpEntry?.kind, "mcp");
  assert.equal(httpEntry?.supportsToolDiscovery, false);
  assert.equal(mcpEntry?.supportsToolDiscovery, true);
  for (const entry of BOT_CONNECTOR_CATALOG) {
    if (entry.kind === "app") continue;
    assert.isFalse(entry.supportsInbound, entry.id);
    assert.isTrue(entry.supportsOutbound, entry.id);
    assert.isTrue(entry.authModes.includes("none"), entry.id);
    assert.isTrue(
      entry.credentialSlots.every((slot) => !slot.required),
      entry.id,
    );
  }
});
