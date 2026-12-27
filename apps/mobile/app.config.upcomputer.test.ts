import * as NodeFS from "node:fs";
import * as NodeModule from "node:module";

import { afterEach, expect, it, vi } from "vite-plus/test";

// Keep config parsing independent of local env files and build credentials.
vi.mock("../../scripts/lib/public-config.ts", () => ({
  loadRepoEnv: () => ({
    APP_VARIANT: process.env.APP_VARIANT,
    ...Object.fromEntries(
      ["T3CODE_RELAY_URL", "T3CODE_HOSTED_APP_URL", "EXPO_PUBLIC_CLERK_PUBLISHABLE_KEY"]
        .filter((name) => process.env[name])
        .map((name) => [name, process.env[name]]),
    ),
    // app.config.ts copies this into process.env, where undefined would become "undefined".
    ...(process.env.T3CODE_IOS_TEAM_ID
      ? { T3CODE_IOS_TEAM_ID: process.env.T3CODE_IOS_TEAM_ID }
      : {}),
    ...(process.env.T3CODE_MOBILE_BUILD_NUMBER
      ? { T3CODE_MOBILE_BUILD_NUMBER: process.env.T3CODE_MOBILE_BUILD_NUMBER }
      : {}),
    ...(process.env.T3CODE_ANDROID_DISTRIBUTION
      ? { T3CODE_ANDROID_DISTRIBUTION: process.env.T3CODE_ANDROID_DISTRIBUTION }
      : {}),
    ...(process.env.T3CODE_ANDROID_GOOGLE_SERVICES_FILE
      ? { T3CODE_ANDROID_GOOGLE_SERVICES_FILE: process.env.T3CODE_ANDROID_GOOGLE_SERVICES_FILE }
      : {}),
  }),
}));

afterEach(() => {
  vi.unstubAllEnvs();
});

async function loadConfig(variant: string | undefined) {
  vi.resetModules();
  vi.stubEnv("APP_VARIANT", variant);
  return (await import("./app.config.ts")).default;
}

it("keeps production Connect hosts on HTTPS with system roots while allowing private pairing", async () => {
  vi.stubEnv("T3CODE_RELAY_URL", "https://RELAY.example.com:8443/");
  vi.stubEnv("T3CODE_HOSTED_APP_URL", "https://app.example.com");
  vi.stubEnv("EXPO_PUBLIC_CLERK_PUBLISHABLE_KEY", `pk_test_${btoa("auth.example.com$")}`);
  const config = await loadConfig("production");
  expect(config.extra?.relay).toEqual({ url: "https://relay.example.com:8443" });
  expect(config.extra?.eas?.observe?.endpointUrl).toBe(
    "https://relay.example.com:8443/v1/mobile/observe",
  );
  const plugin = config.plugins?.find(
    (item) => Array.isArray(item) && item[0] === "./plugins/withAndroidNetworkSecurityConfig.cjs",
  );
  if (!Array.isArray(plugin)) throw new Error("Missing network security configuration");
  expect(plugin[1].managedTunnelZone).toBeUndefined();
  const { networkSecurityConfig } = NodeModule.createRequire(import.meta.url)(
    "./plugins/withAndroidNetworkSecurityConfig.cjs",
  ) as { networkSecurityConfig: (hosts: string[]) => string };
  const xml = networkSecurityConfig(plugin[1].managedHosts);
  const [base, managed] = xml.split("</base-config>");
  expect(base).toContain('cleartextTrafficPermitted="true"');
  expect(base).toContain('<certificates src="user"');
  expect(managed).toContain('cleartextTrafficPermitted="false"');
  expect(managed).toContain('<certificates src="system"');
  expect(managed).not.toContain('src="user"');
  for (const host of ["relay.example.com", "app.example.com", "auth.example.com"]) {
    expect(managed).toContain(`<domain includeSubdomains="false">${host}</domain>`);
  }
  expect(networkSecurityConfig([])).not.toContain("<domain-config");
  expect(() => networkSecurityConfig(["invalid&host"])).toThrow(/hostname/);
});

it("keeps Android WebSocket handshakes on the authorized endpoint before React loads", () => {
  const { installWebSocketPolicy } = NodeModule.createRequire(import.meta.url)(
    "./plugins/withAndroidNetworkSecurityConfig.cjs",
  ) as { installWebSocketPolicy: (application: string) => string };
  const template = "    super.onCreate()\n    loadReactNative(this)\n";
  const application = installWebSocketPolicy(template);
  expect(application).toContain("WebSocketModule.setCustomClientBuilder");
  expect(application).toContain("builder.followRedirects(false).followSslRedirects(false)");
  expect(application.indexOf("followRedirects")).toBeLessThan(
    application.indexOf("loadReactNative(this)"),
  );
  expect(installWebSocketPolicy(application)).toBe(application);
  const windowsApplication = application.replaceAll("\n", "\r\n");
  expect(installWebSocketPolicy(windowsApplication)).toBe(windowsApplication);
  expect(() => installWebSocketPolicy("super.onCreate()")).toThrow(/loadReactNative/);
  expect(() =>
    installWebSocketPolicy("WebSocketModule.setCustomClientBuilder {}\n" + template),
  ).toThrow(/existing WebSocket client policy/);
});

it("protects new Puku tunnel hostnames without guessing a custom relay's domain", async () => {
  vi.stubEnv("T3CODE_RELAY_URL", "https://relay.zekohost.com");
  vi.stubEnv("T3CODE_HOSTED_APP_URL", "https://zekohost.com");
  const config = await loadConfig("production");
  const plugin = config.plugins?.find(
    (item) => Array.isArray(item) && item[0] === "./plugins/withAndroidNetworkSecurityConfig.cjs",
  );
  if (!Array.isArray(plugin)) throw new Error("Missing network security configuration");
  const { networkSecurityConfig } = NodeModule.createRequire(import.meta.url)(
    "./plugins/withAndroidNetworkSecurityConfig.cjs",
  ) as { networkSecurityConfig: (hosts: string[], zone?: string) => string };
  const xml = networkSecurityConfig(plugin[1].managedHosts, plugin[1].managedTunnelZone);
  const managed = xml.split("</base-config>")[1];
  expect(managed).toContain('<domain includeSubdomains="true">zekohost.com</domain>');
  expect(xml.match(/>zekohost\.com<\/domain>/g)).toHaveLength(1);
  expect(managed).toContain('cleartextTrafficPermitted="false"');
  expect(managed).toContain('src="system"');
  expect(managed).not.toContain('src="user"');
  expect(() => networkSecurityConfig([], "bad&zone")).toThrow(/hostname/);
});

it.each([
  "http://relay.example.com",
  "https://person@relay.example.com",
  "https://relay.example.com/path",
])("never sends native crash reports to an invalid Connect endpoint (%s)", async (url) => {
  vi.stubEnv("T3CODE_RELAY_URL", url);
  await expect(loadConfig("production")).rejects.toThrow(/T3CODE_RELAY_URL/);
  const config = await loadConfig("development");
  expect(config.extra?.relay.url).toBeNull();
  expect(config.extra?.eas?.observe?.endpointUrl).toBe("https://observe.invalid");
});

it("rejects an insecure hosted sign-in origin in a production build", async () => {
  vi.stubEnv("T3CODE_HOSTED_APP_URL", "http://app.example.com");
  await expect(loadConfig("production")).rejects.toThrow(/T3CODE_HOSTED_APP_URL/);
});

// iOS and Android both carry Puku's identity; the Android package matches the iOS bundle id.
// Dev and preview builds have a blue or violet icon with a white face, so they stand apart on a phone.
it.each([
  [undefined, "com.zekohost.puku.mobile", "puku", "Puku", "", ""],
  ["development", "com.zekohost.puku.mobile.dev", "puku-dev", "Puku Dev", "-dev", "-white"],
  [
    "preview",
    "com.zekohost.puku.mobile.preview",
    "puku-preview",
    "Puku Preview",
    "-preview",
    "-white",
  ],
  ["production", "com.zekohost.puku.mobile", "puku", "Puku", "", ""],
])(
  "uses the Puku identity for APP_VARIANT=%j",
  async (value, identifier, scheme, name, art, arrow) => {
    const config = await loadConfig(value);
    expect(config.ios?.bundleIdentifier).toBe(identifier);
    expect(config.scheme).toBe(scheme);
    expect(config.name).toBe(name);
    expect(config.ios?.entitlements?.["keychain-access-groups"]).toEqual([
      `$(AppIdentifierPrefix)${identifier}`,
    ]);
    const pluginOptions = (name: string) =>
      (
        config.plugins?.find((plugin) => Array.isArray(plugin) && plugin[0] === name) as
          | [string, Record<string, unknown>]
          | undefined
      )?.[1];
    expect(pluginOptions("expo-widgets")).toMatchObject({
      bundleIdentifier: `${identifier}.widgets`,
      groupIdentifier: `group.${identifier}`,
      enablePushNotifications: true,
    });
    expect(pluginOptions("expo-sharing")?.ios).toMatchObject({
      extensionBundleIdentifier: `${identifier}.sharing`,
      appGroupId: `group.${identifier}`,
    });
    expect(pluginOptions("@clerk/expo")).toMatchObject({ appleSignIn: false });
    expect(pluginOptions("expo-secure-store")?.faceIDPermission).toMatch(/^Allow Puku /);
    // Universal links and passkeys wait for our domains' association files.
    expect(config.ios?.associatedDomains).toBeUndefined();
    expect(config.updates).toEqual({ enabled: false });
    // Puku Connect delivers APNs pushes and Live Activities.
    expect(config.extra?.agentAwarenessPushEnabled).toBeUndefined();
    expect(config.extra?.eas?.projectId).toBeUndefined();
    expect(config.android?.package).toBe(identifier);
    // App links wait for our domain's assetlinks.json.
    expect(config.android?.intentFilters).toBeUndefined();
    const launcherLayers = {
      foregroundImage: `./assets/upcomputer/android-icon-foreground${arrow}.png`,
      backgroundImage: `./assets/upcomputer/android-icon-background${art}.png`,
    };
    expect(config.android?.adaptiveIcon).toMatchObject({
      ...launcherLayers,
      monochromeImage: "./assets/upcomputer/android-icon-monochrome.png",
    });
    expect(pluginOptions("expo-quick-actions")?.androidIcons).toMatchObject({
      shortcut_icon: launcherLayers,
    });
    expect(pluginOptions("expo-notifications")?.icon).toBe(
      "./assets/upcomputer/android-notification-icon.png",
    );
    // The Android splash is the arrow in the variant's colour, and the name as the branding image.
    expect(pluginOptions("expo-splash-screen")?.android).toMatchObject({
      backgroundColor: "#FCFCFC",
      image: `./assets/upcomputer/android-splash-icon${art}.png`,
      dark: {
        backgroundColor: "#0A0A0A",
        image: `./assets/upcomputer/android-splash-icon${art || "-dark"}.png`,
      },
    });
    const pluginNames = config.plugins?.map((plugin) =>
      Array.isArray(plugin) ? plugin[0] : plugin,
    );
    // It must come before expo-splash-screen, which rewrites the splash style.
    expect(pluginNames?.indexOf("./plugins/withUpcomputerAndroidSplashBranding.cjs")).toBe(
      (pluginNames?.indexOf("expo-splash-screen") ?? 0) - 1,
    );
    const ourAssets = JSON.stringify(config).match(/\.\/assets\/upcomputer\/[^"]+/g) ?? [];
    expect(
      ourAssets.filter((asset) => !NodeFS.existsSync(new URL(asset, import.meta.url))),
    ).toEqual([]);
    expect(pluginOptions("expo-splash-screen")?.ios).toMatchObject({
      image: "./assets/upcomputer/ios-splash.png",
      dark: { image: "./assets/upcomputer/ios-splash.png" },
    });
    // Upstream's artwork lives in assets/android-*, assets/splash/ (the 3D "T3" launch image)
    // and assets/welcome-motion/; ours in assets/upcomputer/.
    expect(JSON.stringify(config)).not.toMatch(
      /t3\.codes|t3tools|pingdotgg|u\.expo\.dev|ARK85ZXQ4Z|T3 Code|\.icon"|assets\/(?:android-|splash\/|welcome)/,
    );
  },
);

it("uses the Firebase file from T3CODE_ANDROID_GOOGLE_SERVICES_FILE and none otherwise", async () => {
  expect((await loadConfig("production")).android?.googleServicesFile).toBeUndefined();
  vi.stubEnv("T3CODE_ANDROID_GOOGLE_SERVICES_FILE", "./google-services.json");
  expect((await loadConfig("production")).android?.googleServicesFile).toBe(
    "./google-services.json",
  );
});

it("signs with the team from T3CODE_IOS_TEAM_ID and with no team otherwise", async () => {
  expect((await loadConfig("development")).ios?.appleTeamId).toBeUndefined();
  vi.stubEnv("T3CODE_IOS_TEAM_ID", "ABCDE12345");
  expect((await loadConfig("development")).ios?.appleTeamId).toBe("ABCDE12345");
});

it("numbers iPhone and Android builds from T3CODE_MOBILE_BUILD_NUMBER", async () => {
  const unnumbered = await loadConfig("production");
  expect([unnumbered.ios?.buildNumber, unnumbered.android?.versionCode]).toEqual([
    undefined,
    undefined,
  ]);
  vi.stubEnv("T3CODE_MOBILE_BUILD_NUMBER", "482970");
  const numbered = await loadConfig("production");
  expect([numbered.ios?.buildNumber, numbered.android?.versionCode]).toEqual(["482970", 482970]);
  vi.stubEnv("T3CODE_MOBILE_BUILD_NUMBER", "48.2");
  await expect(loadConfig("production")).rejects.toThrow(/positive integer/);
});

// Google Play forbids self-updates, so a Play build must not declare the install permissions.
it("declares the APK self-update permissions except in a Play build", async () => {
  const permissions = [
    "android.permission.REQUEST_INSTALL_PACKAGES",
    "android.permission.UPDATE_PACKAGES_WITHOUT_USER_ACTION",
  ];
  const github = await loadConfig("production");
  expect(github.android?.permissions).toEqual(expect.arrayContaining(permissions));
  expect(github.android?.blockedPermissions).not.toEqual(expect.arrayContaining(permissions));
  vi.stubEnv("T3CODE_ANDROID_DISTRIBUTION", "play");
  const play = await loadConfig("production");
  expect(play.android?.permissions ?? []).not.toEqual(expect.arrayContaining(permissions));
  expect(play.android?.blockedPermissions).toEqual(expect.arrayContaining(permissions));
  vi.stubEnv("T3CODE_ANDROID_DISTRIBUTION", "fdroid");
  await expect(loadConfig("production")).rejects.toThrow(/github or play/);
});
