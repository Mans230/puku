# Build Puku Connect clients for your own relay

Use one Clerk instance per stage. The relay, installed apps, CLI and hosted web client for that stage must agree on the instance. Development and production have separate users, keys, OAuth clients and settings. The examples below use `example.com`. Substitute your zone and origins throughout.

## Clerk setup

Select the intended instance before each change. These are the required values for this build. The API paths below are relative to the Clerk Backend API under `/v1`. Only use administrative credentials in a trusted administration tool. Never put them into a client, build variable or command history.

| Setting                           | Development                                                                                                                                                                 | Production                                                                                                                                                                                            | Where to configure                                                                                                                                                                                                  |
| --------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Frontend API and publishable key  | Assigned `https://<instance>.clerk.accounts.dev`, `pk_test_…`                                                                                                               | With primary domain `example.com`, `https://clerk.example.com`, `pk_live_…`                                                                                                                           | Dashboard, Domains and API keys                                                                                                                                                                                     |
| Hosted client                     | `https://app-dev.example.com` or `http://127.0.0.1:5733` for local browser testing                                                                                          | `https://app.example.com` with standard HTTPS port                                                                                                                                                    | Build variable below. Use the actual dev port. Production web sign-in requires the Clerk production domain or a subdomain.                                                                                          |
| Access mode                       | Invite-only (`restricted`)                                                                                                                                                  | Open for public sign-up, Invite-only for private deployments                                                                                                                                          | Dashboard, Access mode. Match the relay admission policy. Review any identifier allowlist in Open mode.                                                                                                             |
| Sign-in                           | Email address with email verification code                                                                                                                                  | Same                                                                                                                                                                                                  | Dashboard, User authentication. Enable email as an identifier and first factor. Google and GitHub are optional. Production social connections require their own provider credentials.                               |
| JWT template                      | Blank template named `t3-relay`, claims `{"aud":"t3-code-relay"}`                                                                                                           | Same                                                                                                                                                                                                  | Dashboard, JWT templates, or Backend API `POST /jwt_templates`. Use Clerk's signing key and default lifetime and skew. Keep the default subject claim. Set relay `CLERK_JWT_AUDIENCE=t3-code-relay`.                |
| Native API                        | Enabled                                                                                                                                                                     | Enabled                                                                                                                                                                                               | Dashboard, Native applications, or the Clerk instance configuration tool. This enables native requests that bypass web CAPTCHA.                                                                                     |
| Android app                       | Package and namespace `com.zekohost.puku.mobile.preview`, SHA-256 of installed preview signer                                                                               | Same if installing preview against production. A store release uses `com.zekohost.puku.mobile` and its own signer.                                                                                    | Dashboard, Native applications, Add Android app, or Clerk native app tool. Register each package and signer you use.                                                                                                |
| Allowlist for mobile SSO redirect | `clerk://com.zekohost.puku.mobile.preview.callback`, `puku-localtest://app/`, `puku-dev://app/`                                                                             | `puku-localtest://app/` and `clerk://com.zekohost.puku.mobile.preview.callback` for this pair of test builds. For regular releases use `puku://app/` and `clerk://com.zekohost.puku.mobile.callback`. | Dashboard, Native applications, or Backend API `POST /redirect_urls` once per URL. Register only builds using this instance.                                                                                        |
| Electron `allowed_origins`        | `puku-localtest://app`, `puku-dev://app`                                                                                                                                    | `puku-localtest://app` for this Windows build, `puku://app` for installed releases                                                                                                                    | Backend API only, `GET /instance` then `PATCH /instance`. Merge the exact origins into the existing array. Never replace other entries or add wildcards.                                                            |
| CLI OAuth application             | Public, authorization code with S256 PKCE, redirect URI `http://127.0.0.1:34338/callback`, scopes `openid profile email offline_access`, device authorization grant enabled | Same, with a separate public client ID                                                                                                                                                                | Dashboard, OAuth applications, or Backend API `POST /oauth_applications`, `public: true`, `device_authorization_grant_enabled: true`. Keep the Account Portal device verification page available. No client secret. |

The hosted browser uses normal web origin checks. If production subdomain restrictions are enabled, include `app.example.com` in `allowed_subdomains`. The Android SDK handles the native callback. Expo's separate hosted-auth callback is unused by the native AuthView. Development Android uses `com.zekohost.puku.mobile.dev` and `clerk://com.zekohost.puku.mobile.dev.callback`.

Electron serves its renderer on its own scheme even when proxying Vite. Its SSO URL ends in a slash and its origin has no slash. A configured Windows localtest registers its dedicated scheme at startup so it can coexist with Alpha. Start it once before testing OAuth. A localtest without Connect still uses the original renderer and claims no scheme. Changing the renderer origin gives the configured test build separate browser storage from an older unconfigured localtest.

On Clerk Hobby, expect seven-day sessions, up to three social connections and no production passkeys. Leave passkeys disabled. The desktop CSP and Clerk SDK use the Frontend API hostname encoded in the publishable key. No Android relying-party override or associated domain is required here.

References include [JWT templates](https://clerk.com/docs/guides/sessions/jwt-templates), [access modes](https://clerk.com/docs/guides/secure/restricting-access), [Electron redirects](https://clerk.com/docs/guides/configure/auth-strategies/oauth-deep-links), [production Electron](https://clerk.com/docs/guides/development/deployment/electron), [Android callbacks](https://clerk.com/docs/android/reference/native-mobile/auth), [device grant](https://clerk.com/docs/guides/configure/auth-strategies/oauth/device-authorization-grant), [Backend API](https://clerk.com/docs/reference/backend-api) and [plan limits](https://clerk.com/articles/clerk-pricing-explained).

### Android signing fingerprint

The preview workflow produces an APK for signing outside CI. Use the final signed APK that will be installed. With Android SDK Build Tools on PATH, this PowerShell command outputs only the public certificate fingerprint.

```powershell
apksigner verify --print-certs .\signed-preview.apk | Select-String 'certificate SHA-256 digest:'
```

Alternatively run `keytool -list -v -keystore .\preview.jks -alias preview | Select-String 'SHA256:'` with your actual path and alias. Enter the password at the prompt. Register the SHA-256 fingerprint, using colon-separated byte pairs if requested. For Play App Signing use the app signing certificate in Play Console. The upload certificate and CI debug certificate may differ. See [Clerk Android registration](https://clerk.com/docs/reference/android/passkeys).

### DNS for production

Development uses Clerk-managed DNS. For production, use the exact names and targets shown under [Clerk Dashboard, Domains](https://clerk.com/docs/guides/development/deployment/production). A typical root-domain setup has these five **DNS-only CNAMEs** in Cloudflare. The mail token varies per instance.

| Name relative to the zone | Typical target                 | Purpose        |
| ------------------------- | ------------------------------ | -------------- |
| `clerk`                   | `frontend-api.clerk.services`  | Frontend API   |
| `accounts`                | `accounts.clerk.services`      | Account Portal |
| `clkmail`                 | `mail.<token>.clerk.services`  | Email          |
| `clk._domainkey`          | `dkim1.<token>.clerk.services` | DKIM           |
| `clk2._domainkey`         | `dkim2.<token>.clerk.services` | DKIM           |

Verify DNS and certificates in Clerk. The hosted app and relay are separate HTTPS services. Keep environment tunnel hosts on their own registrable domain to isolate cookies. Never send the Clerk CNAMEs to the app server.

Production Android builds require HTTPS with system trust for the configured relay, hosted app and Clerk API. The Puku build for `relay.zekohost.com` extends this policy to `zekohost.com` and all of its subdomains, including newly linked computers. When moving the tunnel zone, update `managedTunnelZone` in [the Android configuration](../../apps/mobile/app.config.upcomputer.ts) and ship that build before moving traffic. For a custom relay, set this to the actual zone used for computer tunnels. The app cannot infer that zone from the relay URL. Keep private HTTP or private CA pairings outside these managed domains.

Point Connect at the final address. The Windows and Android clients reject API redirects. When a reverse proxy handles a WebSocket upgrade, forward it directly to the target. Android rejects redirect responses during the handshake, including for preview tunnels. Browser callbacks for interactive sign-in are separate.

## Build from the repository root

Install dependencies with the pinned Node and Vite+ versions. Set all five public values in PowerShell, replacing the example origins and identifiers. The equivalent `PUKU_` names take precedence within a source. Build inputs resolve from the process, root `.env.local`, then root `.env`. Leave all five unset in all sources to build without Connect.

```powershell
$env:T3CODE_RELAY_URL = 'https://relay.example.com'
$env:T3CODE_CLERK_PUBLISHABLE_KEY = '<publishable key>'
$env:T3CODE_CLERK_JWT_TEMPLATE = 't3-relay'
$env:T3CODE_CLERK_CLI_OAUTH_CLIENT_ID = '<public OAuth client ID>'
$env:T3CODE_HOSTED_APP_URL = 'https://app.example.com'
```

Use absolute origins without a path. Keep `VITE_HTTP_URL`, `VITE_WS_URL` and `VITE_HOSTED_APP_CHANNEL` unset. Omit the hosted override to use the default, `https://app.zekohost.com`. The CLI can also override the embedded hosted URL at runtime.

### Hosted browser

```powershell
$env:T3CODE_WEB_SOURCEMAP = '0'
vp run --filter @t3tools/web build
```

Serve the contents of `apps/web/dist` at the hosted origin. Caddy needs static files and a single-page fallback. An example for the service owner follows.

```caddyfile
app.example.com {
    root * C:/sites/connect
    try_files {path} /index.html
    file_server
}
```

The normal web build recognizes the configured origin. Preserve query strings and browser fragments, including on direct visits to `/connect` and `/approve-agent`. No local Puku server runs on this host. Do not log approval query strings. If adding CSP, allow the Clerk Frontend API for scripts and connections, Cloudflare challenges for scripts and frames, and HTTPS and WSS to the relay and environment endpoints.

### Windows and CLI

```powershell
$env:T3CODE_DESKTOP_VERSION = '0.1.0-localtest.1'
vp run dist:desktop:win:x64
```

This builds the renderer, Electron and bundled server together. Rebuild when changing any value. Do not reuse stale bundles with `--skip-build`. For the standalone server and CLI run `vp run --filter t3 build` in the same environment.

### Android

Set the same five names as GitHub **repository variables** under Settings, Secrets and variables, Actions, Variables. Either prefix works. The Puku Android workflow checks that all five are set before prebuild. It stops when any value is missing, so an APK never ships without Connect by accident. The phone needs the relay, JWT template and publishable key for sign-in and the hosted origin for links. The CLI client ID stays out of the phone bundle.

### Before changing release workflows

The [Puku APK workflow](../../.github/workflows/bot-teams-android.yml) reads the five public values above. The [Android release](../../.github/workflows/mobile-android-release.yml) and [core release](../../.github/workflows/release.yml) workflows separately derive the relay address from `RELAY_DOMAIN` or `RELAY_API_ZONE_NAME` and use unprefixed Clerk variables. The core workflow also reads tracing outputs from a deployed Cloudflare Worker stack when Connect is configured. A standalone Windows relay does not provide those outputs. Verify the resolved client settings and tracing setup before switching workflows. Keep relay service credentials out of client builds.

## Verification after deployment

1. Confirm the hosted paths return the app shell. Check the Clerk Frontend API's `/.well-known/oauth-authorization-server` for `/oauth/authorize`, `/oauth/token` and `/oauth/device_authorization`. Test `puku connect login` locally and in a headless session. Keep codes, URLs with credentials and tokens private.
2. Sign in on Windows and check **Settings → Sharing & access**. On a fresh setup, sign-in can link the computer and publish agent activity automatically. Check the approval and publishing settings, then verify the tunnel comes online. The client requests a Clerk template token and uses `/v1/client/environment-link-challenges` and `/v1/client/environment-links`.
3. On the final signed Android app, sign in with the same account over mobile data. Check `GET /v1/environments`, DPoP exchange at `POST /v1/client/dpop-token`, then `/v1/environments/:environmentId/status` and `/connect` under that environment. Redeem the one-time bootstrap directly on the advertised HTTPS endpoint and open its WSS session. Approve the device on Windows if required.
4. The relay must accept both Clerk template JWTs and CLI OAuth access tokens, allow the owner, and handle browser CORS preflights including Authorization and DPoP. Preserve the environment's `/.well-known/t3/environment`, HTTP API and WebSocket upgrade. Keep the normal tunnel provisioning and recovery endpoints available. See [Connect architecture](../internals/06_t3-connect.md).
5. Leave an unsent composer draft, end the Clerk session and sign back into the same account. Expect a session-ended message and a sign-in action. Direct pairings remain. Connect-only routes disappear from the signed-out client and are rediscovered from the relay. The host link persists. Drafts are stored locally by account, so test on the same device, profile and app origin. Confirm that another account cannot see the previous account's draft.
