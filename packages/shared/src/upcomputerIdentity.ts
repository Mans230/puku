/**
 * The Puku product identity.
 *
 * Installed apps update into later builds and keep their permissions, sign-in
 * and data only while these values stay as released. `scripts/check-branding.ts`
 * fails when one of them, or a place that should read them, goes back to the
 * upstream value after a merge. See `docs/branding.md`.
 */

/** User-visible product name. Nightly and dev windows append a stage label. */
export const UPCOMPUTER_PRODUCT_NAME = "Puku";

/** macOS bundle id, Windows AppUserModelID and electron-builder `appId`. */
export const UPCOMPUTER_APP_ID = "com.zekohost.puku";

/** Packaged stable product name; also the macOS keychain and app bundle name. */
export const UPCOMPUTER_DESKTOP_PRODUCT_NAME = "Puku";
export const UPCOMPUTER_NIGHTLY_DESKTOP_PRODUCT_NAME = "Puku (Nightly)";

/** Electron profile folders under the OS app-data directory. */
export const UPCOMPUTER_USER_DATA_DIR_NAME = "Puku";
export const UPCOMPUTER_DEVELOPMENT_USER_DATA_DIR_NAME = "Puku (Dev)";

export const UPCOMPUTER_PROTOCOL_SCHEME = "puku";
export const UPCOMPUTER_DEVELOPMENT_PROTOCOL_SCHEME = "puku-dev";

/** Packaged executable, npm-style package name and electron-updater cache name. */
export const UPCOMPUTER_EXECUTABLE_NAME = "puku";
export const UPCOMPUTER_PUBLISHER_NAME = "Puku";

/** Base data directory under the user's home; worktrees use the same name locally. */
export const UPCOMPUTER_HOME_DIRECTORY_NAME = ".puku";

/** GitHub repository whose releases carry our updates. Upstream's builds lack our bots and Connect. */
export const UPCOMPUTER_UPDATE_REPOSITORY = "Mans230/puku";
export const UPCOMPUTER_RELEASES_URL = `https://github.com/${UPCOMPUTER_UPDATE_REPOSITORY}/releases`;
export const UPCOMPUTER_SITE_URL = "https://github.com/Mans230/puku";
/**
 * Where a person installs a build of an update track by hand. A build never switches its own
 * track, so the update track setting points here. The Nightly link lists nightly prereleases only.
 */
const UPCOMPUTER_STABLE_DOWNLOAD_URL = UPCOMPUTER_RELEASES_URL;
const UPCOMPUTER_NIGHTLY_DOWNLOAD_URL = `${UPCOMPUTER_RELEASES_URL}?q=nightly`;

export function upcomputerTrackDownloadUrl(channel: "latest" | "nightly"): string {
  return channel === "nightly" ? UPCOMPUTER_NIGHTLY_DOWNLOAD_URL : UPCOMPUTER_STABLE_DOWNLOAD_URL;
}
/** The hosted web app; prompt links point here so any browser can open them. */
export const UPCOMPUTER_HOSTED_APP_URL = "https://app.zekohost.com";
export const UPCOMPUTER_SUPPORT_EMAIL = "support@zekohost.com";

/**
 * A packaged, opt-in local QA build (`X.Y.Z-localtest.N`). It never shares
 * the release's state, bundle id or update feed.
 */
export const UPCOMPUTER_LOCAL_TEST_APP_NAME = "Puku Local Test";
export const UPCOMPUTER_LOCAL_TEST_APP_ID = "com.zekohost.puku.localtest";
export const UPCOMPUTER_LOCAL_TEST_HOME_DIRECTORY_NAME = ".puku-local-test";
/** Renderer and sign-in callback scheme of a local test build that carries Connect. */
export const UPCOMPUTER_LOCAL_TEST_PROTOCOL_SCHEME = "puku-localtest";

function isUpcomputerLocalTestVersion(version: string): boolean {
  return /^\d+\.\d+\.\d+-localtest\.\d+$/.test(version);
}

/**
 * A packaged demo build (`X.Y.Z-demo.N`) for showing the app with made-up
 * data. Like the local test build it has its own state, bundle id and no
 * update feed, so it can run next to the release and Local Test.
 */
const UPCOMPUTER_DEMO_APP_NAME = "Puku Demo";
const UPCOMPUTER_DEMO_APP_ID = "com.zekohost.puku.demo";
const UPCOMPUTER_DEMO_HOME_DIRECTORY_NAME = ".puku-demo";

function isUpcomputerDemoVersion(version: string): boolean {
  return /^\d+\.\d+\.\d+-demo\.\d+$/.test(version);
}

/**
 * The separate identity of a local build (local test or demo): app and
 * Electron profile name, bundle id and home directory. `undefined` for
 * release, nightly and dev builds, which keep the main identity.
 */
export interface UpcomputerLocalBuildIdentity {
  readonly appName: string;
  /** macOS menu bar and app menu name; only the demo drops its suffix, for recordings. */
  readonly menuBarName: string;
  readonly appId: string;
  readonly homeDirectoryName: string;
}

export function resolveUpcomputerLocalBuildIdentity(
  version: string,
): UpcomputerLocalBuildIdentity | undefined {
  if (isUpcomputerLocalTestVersion(version)) {
    return {
      appName: UPCOMPUTER_LOCAL_TEST_APP_NAME,
      menuBarName: UPCOMPUTER_LOCAL_TEST_APP_NAME,
      appId: UPCOMPUTER_LOCAL_TEST_APP_ID,
      homeDirectoryName: UPCOMPUTER_LOCAL_TEST_HOME_DIRECTORY_NAME,
    };
  }
  if (isUpcomputerDemoVersion(version)) {
    return {
      appName: UPCOMPUTER_DEMO_APP_NAME,
      menuBarName: UPCOMPUTER_PRODUCT_NAME,
      appId: UPCOMPUTER_DEMO_APP_ID,
      homeDirectoryName: UPCOMPUTER_DEMO_HOME_DIRECTORY_NAME,
    };
  }
  return undefined;
}

/** What kind of build reports product telemetry, so test traffic can be told from users. */
export type UpcomputerBuildKind = "dev" | "localtest" | "rc" | "nightly" | "stable";

/**
 * Derived from the packaged app version alone. Unpackaged runs are dev builds
 * whatever version their package.json carries; demo builds count as local
 * builds, preview builds as nightly ones, and any other prerelease as an rc.
 */
export function resolveUpcomputerBuildKind(input: {
  readonly packaged: boolean;
  readonly version: string;
}): UpcomputerBuildKind {
  if (!input.packaged) return "dev";
  if (resolveUpcomputerLocalBuildIdentity(input.version)) return "localtest";
  if (/^[^-+]+-(?:nightly|preview)\.\d{8}\.\d+$/.test(input.version)) return "nightly";
  if (/^\d+\.\d+\.\d+$/.test(input.version)) return "stable";
  return "rc";
}
