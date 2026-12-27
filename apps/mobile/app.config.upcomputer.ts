import type { ExpoConfig } from "expo/config";

import { clerkFrontendApiHostnameFromPublishableKey } from "../../packages/shared/src/relayAuth.ts";
import { normalizeSecureRelayUrl } from "../../packages/shared/src/relayUrl.ts";
import { rebrandLine } from "../../scripts/lib/branding.ts";
import {
  UPCOMPUTER_APP_SCHEMES,
  type UpcomputerAppVariant,
} from "./src/lib/upcomputerAppSchemes.ts";

/**
 * Puku's identity on top of upstream's finished Expo config, so
 * app.config.ts keeps upstream's text. See docs/branding.md.
 */

type AppVariant = UpcomputerAppVariant;

const UPSTREAM_BUNDLE_IDENTIFIER = "com.t3tools.t3code";
// Fixed for good once people install the app: Android and the stores update by this id.
// Kept apart from the desktop's com.zekohost.puku so an iPhone app running
// on a Mac never shares the desktop app's bundle id, keychain or URL scheme.
export const UPCOMPUTER_MOBILE_BUNDLE_IDENTIFIER = "com.zekohost.puku.mobile";

// The Android launcher icon is the Puku face on a full-bleed colour: amber in production, blue in dev
// and violet in preview, so the builds stand apart on a phone.
const ANDROID_SHARED_ASSETS = {
  monochrome: "./assets/upcomputer/android-icon-monochrome.png",
  notificationIcon: "./assets/upcomputer/android-notification-icon.png",
  notificationColor: "#322F2F",
} as const;

const ANDROID_VARIANT_ASSETS: Record<
  AppVariant,
  {
    readonly foreground: string;
    readonly background: string;
    readonly backgroundColor: string;
    readonly splashIcon: string;
    readonly splashIconDark: string;
  }
> = {
  development: {
    foreground: "./assets/upcomputer/android-icon-foreground-white.png",
    background: "./assets/upcomputer/android-icon-background-dev.png",
    backgroundColor: "#2F6BF2",
    splashIcon: "./assets/upcomputer/android-splash-icon-dev.png",
    splashIconDark: "./assets/upcomputer/android-splash-icon-dev.png",
  },
  preview: {
    foreground: "./assets/upcomputer/android-icon-foreground-white.png",
    background: "./assets/upcomputer/android-icon-background-preview.png",
    backgroundColor: "#6E5BD3",
    splashIcon: "./assets/upcomputer/android-splash-icon-preview.png",
    splashIconDark: "./assets/upcomputer/android-splash-icon-preview.png",
  },
  production: {
    foreground: "./assets/upcomputer/android-icon-foreground.png",
    background: "./assets/upcomputer/android-icon-background.png",
    backgroundColor: "#FFC53D",
    splashIcon: "./assets/upcomputer/android-splash-icon.png",
    splashIconDark: "./assets/upcomputer/android-splash-icon-dark.png",
  },
};

function rebrand(value: unknown): unknown {
  if (typeof value === "string") {
    return rebrandLine(value).replaceAll(
      UPSTREAM_BUNDLE_IDENTIFIER,
      UPCOMPUTER_MOBILE_BUNDLE_IDENTIFIER,
    );
  }
  if (Array.isArray(value)) return value.map(rebrand);
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, rebrand(item)]));
  }
  return value;
}

// The GitHub APK updates itself through modules/t3-apk-updater. Google Play forbids that and the
// REQUEST_INSTALL_PACKAGES permission for it: a Play build sets T3CODE_ANDROID_DISTRIBUTION=play,
// which strips both permissions (the module then reports itself unsupported) and should use
// Play's In-App Updates instead.
const APK_SELF_UPDATE_PERMISSIONS = [
  "android.permission.REQUEST_INSTALL_PACKAGES",
  "android.permission.UPDATE_PACKAGES_WITHOUT_USER_ACTION",
];

function androidSelfUpdatePermissions(
  android: NonNullable<ExpoConfig["android"]>,
  env: Readonly<Record<string, string | undefined>>,
): Pick<NonNullable<ExpoConfig["android"]>, "permissions" | "blockedPermissions"> {
  const distribution = env.T3CODE_ANDROID_DISTRIBUTION?.trim() || "github";
  if (distribution !== "github" && distribution !== "play") {
    throw new Error("T3CODE_ANDROID_DISTRIBUTION must be github or play.");
  }
  return distribution === "play"
    ? {
        blockedPermissions: [...(android.blockedPermissions ?? []), ...APK_SELF_UPDATE_PERMISSIONS],
      }
    : { permissions: [...(android.permissions ?? []), ...APK_SELF_UPDATE_PERMISSIONS] };
}

type Plugin = NonNullable<ExpoConfig["plugins"]>[number];

// The Android launch splash: the app's page colour, the icon's face alone, and the name at the
// bottom. The name is Android's branding image, which our own plugin adds.
const ANDROID_SPLASH_BACKGROUND = { light: "#FCFCFC", dark: "#0A0A0A" } as const;
const ANDROID_SPLASH_BRANDING_PLUGIN: Plugin = [
  "./plugins/withUpcomputerAndroidSplashBranding.cjs",
  {
    image: "./assets/upcomputer/android-splash-branding.png",
    darkImage: "./assets/upcomputer/android-splash-branding-dark.png",
  },
];

const IOS_SPLASH_IMAGE = "./assets/upcomputer/ios-splash.png";

// Our Clerk instance has no Apple sign-in.
// Secure store's default Face ID text names the Xcode target, "Upcomputer".
// The Android notification, shortcut and splash artwork replaces upstream's.
function pluginOptions(variant: AppVariant): Record<string, Record<string, unknown>> {
  const android = ANDROID_VARIANT_ASSETS[variant];
  return {
    "@clerk/expo": { appleSignIn: false },
    "expo-notifications": {
      icon: ANDROID_SHARED_ASSETS.notificationIcon,
      color: ANDROID_SHARED_ASSETS.notificationColor,
    },
    "expo-quick-actions": {
      androidIcons: {
        shortcut_icon: {
          foregroundImage: android.foreground,
          backgroundImage: android.background,
          backgroundColor: android.backgroundColor,
        },
      },
    },
    "expo-secure-store": {
      faceIDPermission: "Allow Puku to access your Face ID biometric data.",
    },
    // The Android images are the full 288dp canvas, with the face at 64dp in the middle.
    // On iOS the Welcome animation starts from the launch image, so ours keeps upstream's
    // 640 x 380 frame with the disc where Welcome draws its mark, on a plain background.
    "expo-splash-screen": {
      android: {
        backgroundColor: ANDROID_SPLASH_BACKGROUND.light,
        image: android.splashIcon,
        imageWidth: 288,
        dark: { backgroundColor: ANDROID_SPLASH_BACKGROUND.dark, image: android.splashIconDark },
      },
      ios: {
        image: IOS_SPLASH_IMAGE,
        resizeMode: "contain",
        enableFullScreenImage_legacy: true,
        dark: { image: IOS_SPLASH_IMAGE, backgroundColor: "#000000" },
      },
    },
  };
}

// Mods run in reverse plugin order, and expo-splash-screen rewrites the whole splash style, so
// the branding plugin sits right before it.
function withPluginOptions(
  plugin: Plugin,
  options: Record<string, Record<string, unknown>>,
): ReadonlyArray<Plugin> {
  const [name, upstream] = (Array.isArray(plugin) ? plugin : [plugin]) as [
    string,
    Record<string, unknown> | undefined,
  ];
  const overrides = options[name];
  const configured: Plugin = overrides ? [name, { ...upstream, ...overrides }] : plugin;
  return name === "expo-splash-screen"
    ? [ANDROID_SPLASH_BRANDING_PLUGIN, configured]
    : [configured];
}

export function applyUpcomputerAppConfig(
  config: ExpoConfig,
  variant: AppVariant,
  env: Readonly<Record<string, string | undefined>>,
): ExpoConfig {
  const { owner: _owner, ...upstream } = config;
  const branded = rebrand(upstream) as Omit<ExpoConfig, "owner">;
  // Universal links and passkeys need our domains' association files (later phase).
  // The upstream Icon Composer projects carry the T3 mark; the PNG icon applies.
  const {
    associatedDomains: _associatedDomains,
    appleTeamId: _appleTeamId,
    icon: _icon,
    ...ios
  } = branded.ios ?? {};
  // App links need our domain's assetlinks.json for our package and signing key (later phase).
  // A Firebase file (T3CODE_ANDROID_GOOGLE_SERVICES_FILE) is ours: only upstream's EAS
  // workflows set it to theirs, and they do not run here.
  const {
    intentFilters: _intentFilters,
    adaptiveIcon: _adaptiveIcon,
    ...android
  } = branded.android ?? {};
  // The EAS project and its update channel belong to upstream.
  const { projectId: _projectId, ...eas } = (branded.extra?.eas ?? {}) as Record<string, unknown>;
  const appleTeamId = env.T3CODE_IOS_TEAM_ID?.trim();
  // Release workflows pass one increasing number for both stores (.github/scripts/mobile-build-version.cjs).
  const buildNumber = env.T3CODE_MOBILE_BUILD_NUMBER?.trim();
  if (buildNumber && !/^[1-9][0-9]*$/.test(buildNumber)) {
    throw new Error("T3CODE_MOBILE_BUILD_NUMBER must be a positive integer.");
  }
  const options = pluginOptions(variant);
  const hostedAppUrl = env.T3CODE_HOSTED_APP_URL?.trim();
  if (variant === "production") {
    const managedHosts = new Set<string>();
    const relayUrl: unknown = config.extra?.relay?.url;
    const relayHost = typeof relayUrl === "string" ? new URL(relayUrl).hostname : null;
    if (relayHost) managedHosts.add(relayHost);
    if (hostedAppUrl) {
      const origin = normalizeSecureRelayUrl(hostedAppUrl);
      if (!origin)
        throw new Error("T3CODE_HOSTED_APP_URL must be an HTTPS origin without credentials.");
      managedHosts.add(new URL(origin).hostname);
    }
    const key: unknown = config.extra?.clerk?.publishableKey;
    if (typeof key === "string" && key.trim()) {
      managedHosts.add(clerkFrontendApiHostnameFromPublishableKey(key.trim()));
    }
    // Puku allocates a different hostname for every computer. Only apply the zone we
    // operate. A custom relay's tunnel domain cannot be inferred from its hostname.
    options["./plugins/withAndroidNetworkSecurityConfig.cjs"] = {
      managedHosts: [...managedHosts],
      ...(relayHost === "relay.zekohost.com" ? { managedTunnelZone: "zekohost.com" } : {}),
    };
  }

  return {
    ...branded,
    scheme: UPCOMPUTER_APP_SCHEMES[variant],
    updates: { enabled: false },
    ios: {
      ...ios,
      ...(appleTeamId ? { appleTeamId } : {}),
      ...(buildNumber ? { buildNumber } : {}),
    },
    android: {
      ...android,
      ...(buildNumber ? { versionCode: Number(buildNumber) } : {}),
      ...androidSelfUpdatePermissions(android, env),
      adaptiveIcon: {
        foregroundImage: ANDROID_VARIANT_ASSETS[variant].foreground,
        backgroundImage: ANDROID_VARIANT_ASSETS[variant].background,
        backgroundColor: ANDROID_VARIANT_ASSETS[variant].backgroundColor,
        monochromeImage: ANDROID_SHARED_ASSETS.monochrome,
      },
    },
    plugins: branded.plugins?.flatMap((plugin) => withPluginOptions(plugin, options)),
    // Public identifiers are opaque. Branding must never rewrite a JWT template or hostname.
    extra: {
      ...branded.extra,
      clerk: config.extra?.clerk,
      relay: config.extra?.relay,
      ...(hostedAppUrl ? { hostedAppUrl } : {}),
      eas,
    },
  };
}
