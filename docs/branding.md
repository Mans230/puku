# Puku branding

Puku is Up.computer (`krl-gr/upcomputer`), itself a fork of upstream T3 Code, with a thin brand on top. Only what users see, plus the identifiers
that cannot change after release, says Puku. Everything internal stays upstream's, so merges
from upstream stay cheap and upstream clients (such as the Swift iOS client) stay compatible.

**Stays upstream:** the `@t3tools/*` package scope, `T3CODE_*` variable names, type, file and
function names, the `t3` npm package and runtime file names, and the pairing and Connect protocol (`/.well-known/t3/environment`,
`urn:t3:...`, JWT `typ` values, the `t3-code` MCP server key (its `serverInfo` name says Puku), the Codex
`clientInfo`, relay stack and resource names).

## After every upstream merge

```sh
node scripts/apply-branding.ts   # rewrites T3 copy that came back in
node scripts/apply-puku.ts       # rewrites Up.computer copy that came back in
node scripts/check-branding.ts   # fails on any other regression; fix those by hand
```

Resolve merge conflicts in rebranded lines by taking upstream's side, then run the codemod. CI runs
the check (`.github/workflows/branding.yml`), and so does the release preflight.

## From Up.computer to Puku

`scripts/apply-puku.ts` turns Up.computer's name, ids, URL schemes, home folder and links into ours;
`--check` lists what it would change. The rules and the files it leaves alone are in
`scripts/lib/puku.ts`. Kept on purpose: licenses and credits, Up.computer's own websites
(`apps/marketing`, `apps/docs`, which we do not deploy), names in code, storage keys, the
`upcomputer` product surface and theme ids, and file names such as `*.upcomputer.ts` and
`upcomputer-*.png`. After it changes English copy, run `gt generate` and move each translation to
its new key, since a key is a hash of the English text.

## Strict by default

check-branding reads every tracked text file, not only the copy pass's folders, and fails on
upstream's names, domains and ids: `T3 Code`, `T3 Connect`, `T3 Chat`, `T3 Tools`, `t3.codes`,
`t3.chat`, `t3.gg`, `t3.tools` (links and email addresses), `pingdotgg/t3code`, `T3CodeDev`,
`com.t3tools`, `~/.t3` (and shadow homes like `~/.codex-t3`), `T3's`, "T3 shows" and "T3 wakes".
In the web and mobile clients and `packages/client-runtime` it also fails on "T3" alone as JSX
text or a whole string (a tag or a sample monogram), and on "T3" as a word anywhere in the web,
mobile and desktop English catalogs ("Searched T3 tools"), which are all UI copy. In the server's,
desktop shell's and packages' source it fails on "T3" as a word in any code line, since errors,
notices and agent text live there, and in all shipped source on `npx t3`, which runs upstream's
package. Tags are stripped first, so `<strong>T3</strong> Code` counts as `T3 Code`. In user docs and copy files it fails on
upstream's app URL schemes `t3code://`, `t3code-dev://` and `t3code-preview://`; ours are
`puku://` and `puku-dev://`.

It does not read `.repos/`, `node_modules`, lockfiles, binary files or generated code. It skips
tests (nothing ships from them, and a test that pins T3 copy mirrors a source line that is
checked) and comment-only lines (they describe upstream code as upstream wrote it, which also
keeps them out of merge conflicts; in a patch, the patched line's comment). Markdown and JSON have
no comments, so every line counts there; HTML and SVG comments are skipped. The copy pass still
runs over its folders' tests, so `apply-branding` keeps them in step with the source.

Every place where T3 text may stay is in `scripts/lib/branding-exceptions.ts`: a file or folder,
usually narrowed to a line pattern, with a one-line reason. A folder without a pattern is only
for material Puku never ships (maintainer docs, evals, upstream's trial Nitro app), never
a whole app or package. The copy pass honors the same list. Entries marked `todo` are user-facing
T3 text that waits for a decision; the check counts them on success. An exception that no longer
excuses anything fails the check, so the list stays current.

When a sync brings a new hit, fix user-facing copy (by a copy rule in `scripts/lib/branding.ts`
if it will come back, otherwise by hand) and add an exception only for what stays upstream's on
purpose.

## Identity that must not change

Installed apps auto-update into the next build and keep their permissions, sign-in and data only
while these values stay exactly as Puku first shipped them. The single source is
`packages/shared/src/upcomputerIdentity.ts`; `scripts/upcomputer-identity.test.ts` asserts the
literals against it and against the electron-builder config.

| Identity                | Value                                                                                         | Set in                                                                                                                                                                                            |
| ----------------------- | --------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| App id, AppUserModelID  | `com.zekohost.puku` (dev `.dev`)                                                              | `upcomputerIdentity.ts`, `apps/desktop/src/app/DesktopEnvironment.ts`, `scripts/build-desktop-artifact.ts`, `apps/desktop/scripts/electron-launcher.mjs`                                          |
| Product name            | `Puku`, nightly `Puku (Nightly)`                                                              | `apps/desktop/package.json`, `scripts/build-desktop-artifact.ts`, `DesktopEnvironment.ts` (`APP_BASE_NAME`)                                                                                       |
| URL schemes             | `puku`, `puku-dev`                                                                            | `apps/desktop/src/electron/ElectronProtocol.ts`, `apps/server/src/httpCors.ts`, `packages/shared/src/codexAuthHandoff.ts`, `packages/shared/src/providerAuthReturnUrl.ts`, build config, launcher |
| Home directory          | `~/.puku`, worktrees `.puku`                                                                  | `apps/desktop/src/app/DesktopStatePaths.ts`, `apps/server/src/os-jank.ts`, `packages/shared/src/devHome.ts`, `scripts/dev-runner.ts`, `.gitignore`                                                |
| Electron profile folder | `Puku`, dev `Puku (Dev)`                                                                      | `apps/desktop/src/app/DesktopUserData.ts`                                                                                                                                                         |
| Local test build        | `com.zekohost.puku.localtest`, `Puku Local Test`, `~/.puku-local-test`                        | `apps/desktop/src/app/UpcomputerStartupEnvironment.ts`, `DesktopEnvironment.ts`, `DesktopUserData.ts`, build config                                                                               |
| Demo build (`-demo.N`)  | `com.zekohost.puku.demo`, `Puku Demo` (menu bar `Puku`), `~/.puku-demo`                       | `apps/desktop/src/app/UpcomputerStartupEnvironment.ts`, `DesktopEnvironment.ts`, `DesktopUserData.ts`, build config                                                                               |
| Linux names             | executable and WM class `puku`, entry `com.zekohost.puku.desktop`                             | `apps/desktop/src/app/DesktopEarlyElectronStartup.ts`, build config                                                                                                                               |
| Linux AppStream         | `.deb` metainfo `com.zekohost.puku.metainfo.xml`, not upstream's `com.t3tools.t3code`         | `apps/desktop/resources/linux/`, `scripts/build-desktop-artifact.ts`                                                                                                                              |
| Package name            | `puku` (NSIS name, updater cache)                                                             | `scripts/build-desktop-artifact.ts`                                                                                                                                                               |
| Update feed             | GitHub releases of `Mans230/puku`, stable tags `core-vX.Y.Z`, channels `latest` and `nightly` | `.github/workflows/release.yml`, `scripts/build-desktop-artifact.ts` (`GITHUB_REPOSITORY`), `scripts/resolve-previous-release-tag.ts`                                                             |
| Signing                 | none yet: Windows builds are unsigned, Android uses our own key                               | `.github/workflows/release.yml`, `scripts/build-desktop-artifact.ts`                                                                                                                              |
| Telemetry               | no PostHog project, so nothing is sent                                                        | `apps/server/src/telemetry/AnalyticsService.ts` (the check pins its hash)                                                                                                                         |
| Hosted app URL          | `https://app.zekohost.com`                                                                    | `packages/shared/src/connectAuth.ts`                                                                                                                                                              |
| Prompt links            | `puku://new`, `https://app.zekohost.com/new`                                                  | `packages/shared/src/promptLinks.ts`, `apps/web/src/components/promptLinks/`                                                                                                                      |
| Worktree branch prefix  | `puku/`                                                                                       | `packages/shared/src/git.ts`, `packages/contracts/src/settings.ts`                                                                                                                                |
| Release links           | `Mans230/puku` releases, `core-v` tags                                                        | `apps/web/src/components/desktopUpdate.logic.ts`                                                                                                                                                  |
| CLI archives            | `Mans230/puku` (not published yet, fails closed)                                              | `packages/shared/src/cliRelease.ts`                                                                                                                                                               |

## iPhone and Android app

`apps/mobile` is upstream's Expo app, in our pnpm workspace. iOS and Android both carry
Puku's identity. `apps/mobile/app.config.upcomputer.ts` applies it to upstream's
finished Expo config (`app.config.ts` calls it on its last line), and
`apps/mobile/app.config.upcomputer.test.ts` fails if a T3 id, host or upstream artwork reaches
the config.

| Identity                 | Value                                                                                               |
| ------------------------ | --------------------------------------------------------------------------------------------------- |
| Bundle id                | `com.zekohost.puku.mobile`, `.dev`, `.preview`; not the desktop's id                                |
| Android package          | the same as the bundle id per variant                                                               |
| Android artwork          | `apps/mobile/assets/upcomputer/`: launcher icon is the Puku face on amber; dev blue, preview violet |
| Android launch splash    | the face, and the name from `plugins/withUpcomputerAndroidSplashBranding.cjs`                       |
| iOS launch, Welcome mark | `ios-splash.png`, `welcome-mark.png` there: the face on a disc where upstream's 3D "T3" sits        |
| Extensions and app group | `<bundle id>.widgets` (widgets and Live Activities), `<bundle id>.sharing`, `group.<bundle id>`     |
| Display name             | `Puku`, `Puku Dev`, `Puku Preview`                                                                  |
| URL schemes              | `puku`, `puku-dev`, `puku-preview`                                                                  |
| Connect                  | relay and Clerk from the same public config as desktop (`T3CODE_RELAY_URL`, `T3CODE_CLERK_*`)       |
| Apple team               | `T3CODE_IOS_TEAM_ID`; unset builds have no team                                                     |

Bundle ids are fixed once an App Store or TestFlight record exists: confirm them before either.
EAS submit needs our own App Store Connect record first: `eas.json` names no `ascAppId` until then.
Until our domains serve Apple association files, the iOS build has no associated domains
(universal links, passkeys), no Apple sign-in, no EAS project and no over-the-air updates. Push
and Live Activities go through Puku Connect's APNs key. Android likewise has no verified app
links and no Play record. The hosted web build ships empty Android and Apple app associations.
Add Puku's app IDs, approved signing identities and matching mobile link configuration together
before enabling verified links. Android gets FCM
push only from a build given our `google-services.json` through `T3CODE_ANDROID_GOOGLE_SERVICES_FILE`.

## User-visible copy and artwork

- **Copy:** `scripts/apply-branding.ts` rewrites "T3 Code" to "Puku", "T3 Connect" to
  "Puku Connect", a few "T3 thread/server/home" phrases, and the bare "T3" in the HTML
  render tools' and other agent-facing descriptions and errors, and `~/.t3` to `~/.puku`, in the web app, desktop shell, server, shared packages,
  the relay's push text and account deletion email, and the app's native Kotlin and Swift strings
  (phrases only: a bare "T3" in native logs stays). In the relay's copy it also points t3.codes and
  t3.tools links at zekohost.com and their email addresses at support@zekohost.com. Rules and scope
  are in `scripts/lib/branding.ts`, the lines it keeps in `scripts/lib/branding-exceptions.ts`.
  Comments are left as upstream wrote them.
- **Translations:** the phrase rules only match English, so check-branding also compares each web,
  desktop and mobile catalog entry with its English source. An entry that says T3 more often than
  the English ("T3-Team", "équipe T3", "T3 팀") fails the check and is fixed by hand. T3 Chat stays.
- **User docs:** the same pass rewrites `docs/user` and the text in its SVG drawings, plus app.t3.codes to app.zekohost.com and the
  `t3` command to `puku`. "T3 Tools" is left alone, because the right fix is never a rename.
  Upstream's install scripts, package managers, release links and images are edited by hand
  after a sync; the strict check catches their text, but not words inside raster screenshots.
- **CLI command:** the desktop app installs the CLI as `puku`, so the CLI says `puku` too. The
  root command name (`apps/server/src/binCli.ts`) and the PATH lookup behind printed commands
  (`apps/server/src/cli/invocation.ts`) are set by hand and pinned by check-branding. The copy
  pass rewrites `t3` before a subcommand, `--help` or a path everywhere in its scope, and the
  program's name in the CLI's own prose (`apps/server/src/cli/`, not its tests, `binCli.ts` and
  `DesktopCliCommand.ts`). `t3@channel`, the `t3` MCP server and file names stay, and so does the
  `t3 v<version>` that `puku --version` prints, which the SSH setup matches. `npx t3` is not
  rewritten but fails the check, because the right command depends on the message. A WSL distro has no `puku` launcher, so
  its hint keeps `t3`. The web app's Settings row for the command (`CliCommandSettingsRow.tsx`,
  `desktopCliCommand.ts`) says `puku` in its toasts, PATH hint and errors, kept by a web copy rule.
- **Remote access command:** upstream's `t3 up` is `remote` here (`puku remote` for the user). The
  subcommand name is set by hand in `apps/server/src/cli/up.ts` and pinned by check-branding; the
  copy pass rewrites `t3 up` in code and docs. There is no `puku` alias: no release shipped it.
- **Names in code:** `APP_BASE_NAME` in `apps/web/src/branding.ts` and
  `apps/desktop/src/app/DesktopEnvironment.ts` (window titles, about panel, menus), the sidebar and
  Welcome page (`SidebarChrome.tsx`, `WelcomePage.tsx`), `apps/web/index.html`,
  `apps/web/public/manifest.webmanifest`.
- **Theme name:** upstream's "T3 Chat" color theme is called Berry (`label` in
  `packages/shared/src/themePalettes.ts`, and the iPhone picker's translated name in
  `ThemeAppearanceSection.tsx`). Its stored id stays `t3-chat`, so a saved choice survives.
  check-branding pins both.
- **Repository links:** the GitHub star prompt (`GitHubStarPrompt.tsx`), the startup error
  page's issue and reinstall links (`apps/web/src/lib/bootError.ts`), the Puku Connect
  troubleshooting link (`packages/contracts/src/environmentHttp.ts`) and that guide's "Report a
  problem" link point at Mans230/puku and are pinned by check-branding, as are
  the hosted-app name in the policy and triage client text (app.zekohost.com). Upstream's copies point at pingdotgg/t3code, so a sync that takes their side
  would have our users star and file issues on T3 Code. Triage (`puku triage` and Triage an
  issue) clones Mans230/puku at our release tag
  (`core-v<version>`, or `v<version>` for nightlies and older releases, in
  `apps/server/src/triage/TriageService.ts`), and the playbook (`triagePrompt.ts`, kept
  byte-identical to `.github/triage/PLAYBOOK.md`) searches and files issues there with our
  `.github/ISSUE_TEMPLATE/via-triage.yml`. The suggested command is `puku triage` (`bootError.ts`,
  `useStartTriage.ts`), and the stale service launcher hint (`apps/server/src/cloud/servicePreflight.ts`)
  says to update the desktop app instead of running T3 Code's installer. check-branding pins all of
  these; upstream's versions use pingdotgg/t3code, `v<version>` tags and `npx t3`. The strict
  scan also fails on `pingdotgg` alone in the apps' and packages' `src` (upstream's org split from
  its repo, as the extracted AppImage update check in `DesktopUpdates.ts` once had it); only the
  audio.cpp downloads are excepted. The phone app links (`MOBILE_APP_URL` for the Welcome page's QR
  code, the Settings phone row) point at our GitHub releases.
- **Artwork:** `assets/prod/upcomputer-*` and `assets/dev/upcomputer-blueprint-*` (nightly
  uses the blueprint too), wired in `scripts/lib/brand-assets.ts`, `DesktopAssets.ts` and the dev
  launcher; `apps/web/public` favicons; the app icon replaces the T3 wordmark in `T3Wordmark.tsx`;
  the DMG backgrounds in `apps/desktop/resources/dmg`. Upstream's files stay in the tree untouched.

## Environment variables

Entry points copy every `PUKU_<NAME>` variable to `T3CODE_<NAME>`, and the `PUKU_` value
wins when both are set. `UPCOMPUTER_<NAME>` works too (`packages/shared/src/upcomputerEnv.ts`). They run in `apps/server/src/bin.ts`
and `runCli` in `binCli.ts` (so product entries get them too), the desktop main process
(`UpcomputerStartupEnvironment.ts`, which the backend inherits), `scripts/dev-runner.ts`, `scripts/build-desktop-artifact.ts`, and the
repository `.env` loader (`scripts/lib/public-config.ts`) used by builds. Common ones:

| Set                              | Same as                              |
| -------------------------------- | ------------------------------------ |
| `PUKU_HOME`                      | `T3CODE_HOME`                        |
| `PUKU_PORT`                      | `T3CODE_PORT`                        |
| `PUKU_TELEMETRY_ENABLED`         | `T3CODE_TELEMETRY_ENABLED`           |
| `PUKU_DISABLE_AUTO_UPDATE`       | `T3CODE_DISABLE_AUTO_UPDATE`         |
| `PUKU_DESKTOP_UPDATE_REPOSITORY` | `T3CODE_DESKTOP_UPDATE_REPOSITORY`   |
| `PUKU_RELAY_URL`, `PUKU_CLERK_*` | `T3CODE_RELAY_URL`, `T3CODE_CLERK_*` |
| `PUKU_DEV_AUTH_TOKEN`            | `T3CODE_DEV_AUTH_TOKEN`              |

## Release and Connect

- `.github/workflows/release.yml` is Up.computer's release job and stays off here (`bot-teams-android.yml` builds our Android app); upstream's
  `release-desktop.yml` is unused. `deploy-relay.yml` runs only once `RELAY_DOMAIN` or
  `RELAY_API_ZONE_NAME` is set.
- Puku Connect runs upstream's relay as is. See
  [Puku Connect setup](./operations/upcomputer-connect-setup.md).
