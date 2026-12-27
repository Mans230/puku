import { assert, it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as Identity from "@t3tools/shared/upcomputerIdentity";

import {
  createBuildConfig,
  resolveDesktopPackageName,
  resolveDesktopProductName,
  resolveMacMenuBarInfoPlistStrings,
} from "./build-desktop-artifact.ts";

// Installed apps auto-update into the next build and keep their macOS
// permissions only while these values stay exactly as Puku first shipped them.
// The literals are copied on purpose: do not derive them from the module.
const SHIPPED = {
  appId: "com.zekohost.puku",
  localTestAppId: "com.zekohost.puku.localtest",
  productName: "Puku",
  nightlyProductName: "Puku (Nightly)",
  localTestProductName: "Puku Local Test",
  schemes: ["puku", "puku-dev"],
  homeDirectory: ".puku",
  localTestHomeDirectory: ".puku-local-test",
  executableName: "puku",
  userDataDirectory: "Puku",
  developmentUserDataDirectory: "Puku (Dev)",
  updateRepository: "Mans230/puku",
} as const;

// macOS also registers http and https so the app can be the default web
// browser (product flag `defaultBrowser`). Local builds keep this entry; only
// the app's own schemes stay off them.
const MAC_WEB_BROWSER_PROTOCOL = {
  name: "Web site URL",
  schemes: ["http", "https"],
  role: "Viewer",
} as const;

const releaseEnvironment = Layer.mergeAll(
  NodeServices.layer,
  ConfigProvider.layer(
    ConfigProvider.fromEnv({ env: { GITHUB_REPOSITORY: SHIPPED.updateRepository } }),
  ),
);

it("keeps Windows test installers separate from the release", () => {
  assert.equal(resolveDesktopPackageName("win", "0.0.45"), SHIPPED.executableName);
  assert.equal(
    resolveDesktopPackageName("win", "0.0.45-localtest.1"),
    "com-zekohost-puku-localtest",
  );
  assert.notEqual(resolveDesktopPackageName("win", "0.0.45-demo.1"), SHIPPED.executableName);
  assert.equal(resolveDesktopPackageName("mac", "0.0.45-localtest.1"), SHIPPED.executableName);
});

it("keeps the SHIPPED identity constants", () => {
  assert.equal(Identity.UPCOMPUTER_APP_ID, SHIPPED.appId);
  assert.equal(Identity.UPCOMPUTER_LOCAL_TEST_APP_ID, SHIPPED.localTestAppId);
  assert.equal(Identity.UPCOMPUTER_DESKTOP_PRODUCT_NAME, SHIPPED.productName);
  assert.equal(Identity.UPCOMPUTER_NIGHTLY_DESKTOP_PRODUCT_NAME, SHIPPED.nightlyProductName);
  assert.equal(Identity.UPCOMPUTER_LOCAL_TEST_APP_NAME, SHIPPED.localTestProductName);
  assert.deepStrictEqual(
    [Identity.UPCOMPUTER_PROTOCOL_SCHEME, Identity.UPCOMPUTER_DEVELOPMENT_PROTOCOL_SCHEME],
    SHIPPED.schemes,
  );
  assert.equal(Identity.UPCOMPUTER_HOME_DIRECTORY_NAME, SHIPPED.homeDirectory);
  assert.equal(Identity.UPCOMPUTER_LOCAL_TEST_HOME_DIRECTORY_NAME, SHIPPED.localTestHomeDirectory);
  assert.equal(Identity.UPCOMPUTER_EXECUTABLE_NAME, SHIPPED.executableName);
  assert.equal(Identity.UPCOMPUTER_USER_DATA_DIR_NAME, SHIPPED.userDataDirectory);
  assert.equal(
    Identity.UPCOMPUTER_DEVELOPMENT_USER_DATA_DIR_NAME,
    SHIPPED.developmentUserDataDirectory,
  );
  assert.equal(Identity.UPCOMPUTER_UPDATE_REPOSITORY, SHIPPED.updateRepository);
});

it("names packaged builds as SHIPPED did", () => {
  assert.equal(resolveDesktopProductName("0.0.46"), SHIPPED.productName);
  assert.equal(resolveDesktopProductName("0.0.46-nightly.20261005.1"), SHIPPED.nightlyProductName);
  assert.equal(resolveDesktopProductName("0.0.46-localtest.1"), SHIPPED.localTestProductName);
  assert.equal(resolveDesktopProductName("0.0.46-demo.1"), "Puku Demo");
});

it.effect("packages releases with the SHIPPED app id, schemes and update feed", () =>
  Effect.gen(function* () {
    for (const [platform, target] of [
      ["mac", "dmg"],
      ["linux", "AppImage"],
      ["win", "nsis"],
    ] as const) {
      const config = yield* createBuildConfig(
        platform,
        target,
        "0.0.46",
        false,
        false,
        undefined,
        undefined,
      );
      assert.equal(config.appId, SHIPPED.appId);
      assert.equal(config.productName, SHIPPED.productName);
      assert.deepStrictEqual(config.publish, [
        { provider: "github", owner: "Mans230", repo: "puku", releaseType: "release" },
      ]);
    }

    const mac = yield* createBuildConfig(
      "mac",
      "dmg",
      "0.0.46",
      false,
      false,
      undefined,
      undefined,
    );
    assert.deepStrictEqual((mac.mac as Record<string, unknown>).protocols, [
      { name: "Puku", schemes: SHIPPED.schemes },
      MAC_WEB_BROWSER_PROTOCOL,
    ]);
    const linux = yield* createBuildConfig(
      "linux",
      "AppImage",
      "0.0.46",
      false,
      false,
      undefined,
      undefined,
    );
    const linuxConfig = linux.linux as Record<string, unknown>;
    assert.equal(linuxConfig.executableName, SHIPPED.executableName);
    assert.deepStrictEqual(linuxConfig.protocols, [{ name: "Puku", schemes: SHIPPED.schemes }]);

    const nightly = yield* createBuildConfig(
      "mac",
      "dmg",
      "0.0.46-nightly.20261005.1",
      false,
      false,
      undefined,
      undefined,
    );
    assert.equal(nightly.appId, SHIPPED.appId);
    assert.deepStrictEqual(nightly.publish, [
      {
        provider: "github",
        owner: "Mans230",
        repo: "puku",
        releaseType: "prerelease",
        channel: "nightly",
      },
    ]);
  }).pipe(Effect.provide(releaseEnvironment)),
);

it.effect(
  "keeps local test and demo builds off the release bundle id, schemes and update feed",
  () =>
    Effect.gen(function* () {
      for (const [version, appId, productName, menuBarStrings] of [
        ["0.0.46-localtest.1", SHIPPED.localTestAppId, SHIPPED.localTestProductName, undefined],
        // Only the localized name changes: Electron finds its helpers by the raw CFBundleName.
        ["0.0.46-demo.1", "com.zekohost.puku.demo", "Puku Demo", '"CFBundleName" = "Puku";\n'],
      ] as const) {
        const config = yield* createBuildConfig(
          "mac",
          "dmg",
          version,
          false,
          false,
          undefined,
          undefined,
        );
        assert.equal(config.appId, appId);
        assert.equal(config.productName, productName);
        // Null, not absent: electron-builder would infer a GitHub feed from a token otherwise.
        assert.isNull(config.publish);
        assert.deepStrictEqual((config.mac as Record<string, unknown>).protocols, [
          MAC_WEB_BROWSER_PROTOCOL,
        ]);
        assert.equal(resolveMacMenuBarInfoPlistStrings(version), menuBarStrings);
        assert.equal(
          (config.extraResources as ReadonlyArray<{ to: string }>).some(
            (resource) => resource.to === "en.lproj",
          ),
          menuBarStrings !== undefined,
        );
      }
      assert.isUndefined(resolveMacMenuBarInfoPlistStrings("0.0.46"));
      assert.isUndefined(resolveMacMenuBarInfoPlistStrings("0.0.46-nightly.20261005.1"));
    }).pipe(Effect.provide(releaseEnvironment)),
);
