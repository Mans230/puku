# Run the UpComputer Connect relay on your own Windows machine

This is the relay half of running UpComputer Connect yourself. The client half, including every Clerk setting, is in [own-connect-clients.md](./own-connect-clients.md). Read [Connect architecture](../internals/06_t3-connect.md) for how the pieces trust each other. The examples use `example.com`. Substitute your own names throughout.

The relay is the same code as the Cloudflare Worker deploy, started by `infra/relay/src/nodeHost/bin.ts` as an ordinary Node process. It listens on loopback behind your reverse proxy and keeps everything in one data folder.

| Part            | What runs it here                                                                 |
| --------------- | --------------------------------------------------------------------------------- |
| Sign-in         | Clerk. The relay checks Clerk session tokens and CLI OAuth tokens.                |
| Relay           | A Node process on `127.0.0.1:8787`, behind Caddy with HTTPS.                      |
| Database        | Embedded PostgreSQL (PGlite) in the data folder. No database server to install.   |
| Tunnels         | Cloudflare Tunnel and one DNS record per linked machine, made with your token.    |
| Queues and jobs | Inside the relay process, stored in the same database, so they survive a restart. |
| Logs            | Files in the data folder. Nothing is sent to a log service.                       |

Push notifications, account email, app telemetry and the chat link are off. A phone still connects and works. It just gets no notification while the app is closed.

## What you need

- This checkout with dependencies installed (`vp i`), and the Node version the repository pins. The proof runs used Node 24.21.
- A reverse proxy with a certificate. The examples use Caddy.
- The Clerk instance the apps are built with: its secret key and publishable key.
- A Cloudflare account with one zone for the tunnel hostnames.
- A standard Windows account for the relay, for example `relay-svc`. It should not be an administrator.

## Domains

You choose two names:

- **Relay host**, for example `relay.example.com`. An `A` record to this machine. If the zone is on Cloudflare, set the record to **DNS only**: the relay is built for exactly one proxy in front of it, which is Caddy.
- **Tunnel zone**, for example `example.com`. Each linked machine gets a generated hostname one level under it, `<name>.example.com`, as a proxied `CNAME` to its tunnel. The first-level form matters: Cloudflare's free certificate covers `*.example.com` and nothing deeper.

Both can be the same domain. That is the simplest setup and the default in these examples. Understand the cost before choosing it: every linked machine then serves its web app on a sibling of your other sites. A page on one subdomain can set cookies for the whole domain and is "same site" for the others, so a flaw in any site on that domain is closer to a signed-in session on a linked machine, and the reverse. A second domain used only for tunnels removes that. Set `RELAY_TUNNEL_ZONE_NAME` and `RELAY_TUNNEL_ZONE_ID` to it. Nothing else changes.

The relay creates one record per linked machine and removes only records it stored itself and tunnels whose names carry its own prefix. Its token can still edit every record in that zone, so treat the token as a key to the zone.

## Cloudflare

1. **Zone.** The tunnel zone must be active on Cloudflare (its nameservers point to Cloudflare). Copy the **Zone ID** and **Account ID** from the zone's Overview page.
2. **Zero Trust.** Open Zero Trust once in the dashboard and finish its setup with the Free plan and a team name. Tunnels are managed there. Cloudflare may ask for a payment method even for the Free plan. Whether the tunnel API works before this step was not tested on a live account. The live check below tells you.
3. **API token.** My Profile, API Tokens, Create Token, Create Custom Token:

   | Scope   | Permission        | Access | Resources            |
   | ------- | ----------------- | ------ | -------------------- |
   | Account | Cloudflare Tunnel | Edit   | Only your account    |
   | Zone    | DNS               | Edit   | Only the tunnel zone |

   Nothing else. No Workers, R2, Access or account-wide DNS permission is needed. Limit the token to this machine's public IP address under Client IP Address Filtering if the address is fixed. These two permissions are the smallest set that covers the calls the relay makes: create, list, read, configure, disconnect and delete a tunnel, read its connector token, and list, create, update and delete DNS records in the zone.

4. **Check it.** With the settings file in place (below), run the live check from `infra/relay`. It makes each of those calls once on a throwaway tunnel and record named `upcomputer-livecheck-...` and `livecheck-...`, then deletes both:

   ```powershell
   node --env-file=C:\ProgramData\UpComputerRelay\relay.env scripts/cloudflare-live-check.ts --confirm
   ```

   Every line must say `PASS`. A `403` means a missing permission or a token scoped to another account or zone.

## Settings file

Copy [`infra/relay/windows/relay.env.example`](../../infra/relay/windows/relay.env.example) to a folder outside the repository, for example `C:\ProgramData\UpComputerRelay\relay.env`, and fill it in. It holds the Clerk key and the Cloudflare token, so never commit it, and close its folder to everyone but the relay's account, SYSTEM and administrators. From an elevated PowerShell:

```powershell
icacls C:\ProgramData\UpComputerRelay /inheritance:r /grant:r "relay-svc:(OI)(CI)M" "SYSTEM:(OI)(CI)F" "Administrators:(OI)(CI)F"
```

A new folder under `C:\ProgramData` can otherwise be read by every local account. The same command covers the data folder when it sits inside this one, including the small request files the `stop` and `backup` commands leave there.

| Name                                               | Required | Meaning                                                                                                                                      |
| -------------------------------------------------- | -------- | -------------------------------------------------------------------------------------------------------------------------------------------- |
| `RELAY_PUBLIC_ORIGIN`                              | Yes      | The relay's public HTTPS origin, with no path. Must equal the `T3CODE_RELAY_URL` the apps are built with. Tokens and proofs are bound to it. |
| `RELAY_DATA_DIR`                                   | Yes      | The data folder.                                                                                                                             |
| `RELAY_WINDOWS_ACCOUNT`                            | Yes      | The Windows account the relay runs as, by name or SID. The relay keeps its private folders open to this account, SYSTEM and Administrators.  |
| `CLERK_SECRET_KEY`, `CLERK_PUBLISHABLE_KEY`        | Yes      | From the same Clerk instance as the apps.                                                                                                    |
| `RELAY_ALLOWED_EMAILS`, `RELAY_ALLOWED_USER_IDS`   | One      | Who may use the relay. With neither, nobody can sign in.                                                                                     |
| `RELAY_ALLOW_ALL_USERS`                            | No       | `true` admits every account of the Clerk instance. Default `false`.                                                                          |
| `CLOUDFLARE_API_TOKEN`, `CLOUDFLARE_ACCOUNT_ID`    | Yes      | The token above and the account it belongs to.                                                                                               |
| `RELAY_TUNNEL_ZONE_NAME`, `RELAY_TUNNEL_ZONE_ID`   | Yes      | The tunnel zone. Without all four Cloudflare values the relay starts but cannot link a machine.                                              |
| `RELAY_TUNNEL_CLEANUP_MODE`                        | No       | `off` (default), `dry-run` or `enabled`. `enabled` removes tunnels no linked machine uses.                                                   |
| `RELAY_TUNNEL_NAMESPACE`                           | No       | Prefix of tunnel and host names. Default `prod`. Do not change it once a machine is linked.                                                  |
| `RELAY_LISTEN_HOST`, `RELAY_LISTEN_PORT`           | No       | Default `127.0.0.1` and `8787`. Only loopback addresses are accepted.                                                                        |
| `RELAY_TRUSTED_PROXY_HOPS`                         | No       | Reverse proxies in front of the relay. Default `1`.                                                                                          |
| `RELAY_AUTH_FAILURES_PER_MINUTE`                   | No       | Rejected sign-ins one address may send in a minute. Default `20`. `0` turns the limit off.                                                   |
| `RELAY_PUBLIC_DOCS`                                | No       | `true` serves the API description at `/docs` and `/openapi.json`. Default `false`: they answer 404.                                          |
| `CLERK_JWT_AUDIENCE`                               | No       | Default `t3-code-relay`, the audience of the `t3-relay` JWT template.                                                                        |
| `RELAY_LOG_MAX_FILE_MB`, `RELAY_LOG_KEEP_FILES`    | No       | Default `10` and `5`.                                                                                                                        |
| `RELAY_BACKUP_INTERVAL_HOURS`, `RELAY_BACKUP_KEEP` | No       | Default `24` and `14`. `0` hours turns scheduled backups off.                                                                                |
| `APNS_*`, `FCM_SERVICE_ACCOUNT`, `WEB_PUSH_*`      | No       | Notifications. Off unless set. Same names and meaning as the Worker deploy.                                                                  |

Allowed users and Clerk's own access mode are two separate locks. Keep Clerk on Invite-only and list your address here as well: someone who gets an account in the Clerk instance still cannot use the relay. An address counts only if Clerk has verified it. A change to the list needs a relay restart. A removed account keeps working until its current relay token runs out, at most 30 minutes, and machines it linked stay linked until you unlink them.

Check the file without starting anything. It prints what is set and never prints a secret:

```powershell
cd <checkout>\infra\relay
node --env-file=C:\ProgramData\UpComputerRelay\relay.env src/nodeHost/bin.ts check
```

## Reverse proxy

The relay speaks plain HTTP on loopback and trusts its one peer to be the proxy. The Caddy site is:

```caddyfile
relay.example.com {
    reverse_proxy 127.0.0.1:8787
}
```

- Caddy adds the caller's address to `X-Forwarded-For` and discards what an untrusted caller sent. The relay takes the entry its `RELAY_TRUSTED_PROXY_HOPS` proxies added, so rate limits apply per caller and a caller cannot pick its own address. If you put another proxy in front of Caddy, such as Cloudflare's, raise the number to match and tell Caddy to trust that proxy. A wrong number either merges every caller into one rate limit or lets callers choose their address.
- The relay ignores the `Host` header and builds every URL from `RELAY_PUBLIC_ORIGIN`, so proofs are checked against the public address whatever the proxy forwards.
- A request whose credentials the relay rejects counts against its caller's address. After `RELAY_AUTH_FAILURES_PER_MINUTE` of them in a minute, requests with credentials from that address get `429` until the minute ends. Requests without credentials, such as incoming webhooks and `/health`, are not affected. An IPv6 caller is counted by its /64. People behind one shared address share the count, so one misbehaving device there can lock the others out for up to a minute.
- A bearer token that is not in one of the forms Clerk issues is refused without a call to Clerk. If Clerk ever changes its token format, sign-in fails until the relay is updated.
- Do not log query strings or the `Authorization` and `DPoP` headers in the proxy.
- Port 8787 must stay closed to the network. The relay refuses to listen on anything but loopback.

## Start and stop

Try it in a terminal first. `Ctrl+C` stops it:

```powershell
cd <checkout>\infra\relay\windows
.\run-relay.ps1 -EnvFile C:\ProgramData\UpComputerRelay\relay.env
```

`run-relay.ps1` starts the relay and starts it again if it fails, waiting a little longer after each quick failure, up to a minute. Stop it cleanly from another terminal. It finishes open requests, and the script ends with it:

```powershell
.\stop-relay.ps1 -EnvFile C:\ProgramData\UpComputerRelay\relay.env
```

To start with Windows, register the startup task once from an elevated PowerShell. It first creates the private data folders and closes them to everyone but the relay's account, SYSTEM and Administrators, then registers a task that runs `run-relay.ps1` as the account you name, signed in or not, with no stored password. It refuses to continue if `RELAY_WINDOWS_ACCOUNT` in the settings file names another account:

```powershell
.\install-startup-task.ps1 -EnvFile C:\ProgramData\UpComputerRelay\relay.env -User relay-svc
Start-ScheduledTask -TaskName UpComputerRelay
```

The account needs the "Log on as a batch job" right, read access to the checkout and to Node, and write access to the data folder and to the folder with the settings file (the `icacls` command above gives both). Remove the task with `Unregister-ScheduledTask -TaskName UpComputerRelay`.

Use `stop-relay.ps1` to stop, not End in Task Scheduler. End, a Windows shutdown and a crash all kill the process without warning. The relay is built to survive that: queued work is in the database and runs after the next start. A hard kill in the middle of queued work is tested. A power cut is not, so keep the backups.

Only one relay can use a data folder. A second one refuses to start.

## Data folder

| Path                   | What it is                                        |
| ---------------------- | ------------------------------------------------- |
| `db\`                  | The database.                                     |
| `keys\relay-keys.json` | The relay's signing keys, created on first start. |
| `hook-inbox\`          | Webhooks held for machines that are offline.      |
| `logs\relay.log`       | The log, rotated by size.                         |
| `backups\`             | Database backups.                                 |

The relay closes `keys\`, `db\`, `backups\`, `hook-inbox\` and `logs\` to everyone but the account in `RELAY_WINDOWS_ACCOUNT`, SYSTEM and Administrators. It does so at every start and before every backup and restore, before anything is written, and files created inside inherit the same access. So an administrator can copy the key file and the backups, and a restore run from an administrator's terminal leaves a database the relay's account can open. If a start fails with "Could not restrict", the relay's account lost its access to a folder: run this from an elevated terminal, then start again:

```powershell
node --env-file=C:\ProgramData\UpComputerRelay\relay.env src/nodeHost/bin.ts secure
```

Access that someone granted to a single file by hand is not removed by this. Without `RELAY_WINDOWS_ACCOUNT` the relay's account is taken to be whoever runs the command, which locks the service out the first time an administrator runs one.

**Keep a copy of `keys\relay-keys.json` somewhere safe and private.** Every linked machine pinned the public half when it was linked and accepts only requests signed with the private half. If the file is lost, no machine accepts the relay any more and each one has to be unlinked and linked again. Anyone who reads the file can sign requests to your machines as the relay, so store the copy like a password. The database backups do not contain it.

## Backup and restore

The relay writes a backup every `RELAY_BACKUP_INTERVAL_HOURS` and keeps the newest `RELAY_BACKUP_KEEP`. Take one now, running or stopped:

```powershell
node --env-file=C:\ProgramData\UpComputerRelay\relay.env src/nodeHost/bin.ts backup
```

Copy `backups\` and the key file off the machine on your own schedule. A backup holds account IDs, device records with their push tokens and the links to your machines, so keep it private. The Clerk key and the Cloudflare token are only in the settings file.

Restore with the relay stopped, from the relay's account or an administrator's terminal. The current database is moved aside, not deleted:

```powershell
.\windows\stop-relay.ps1 -EnvFile C:\ProgramData\UpComputerRelay\relay.env
node --env-file=C:\ProgramData\UpComputerRelay\relay.env src/nodeHost/bin.ts restore C:\path\to\relay-db-....tar.gz
Start-ScheduledTask -TaskName UpComputerRelay
```

A restore brings back the links as they were at backup time. A machine linked after the backup has to be linked again. A machine unlinked after it reappears in the list until you unlink it again.

## Logs

`logs\relay.log` has one JSON line per event and per request: method, path with IDs replaced, status and duration. It has no caller address, query string, token, key or email address. A filter removes anything shaped like a token, and everything after the `?` of any address, before a line is written. `service.log` next to the settings file has the start and stop times and anything Node itself printed on a crash.

## Update

1. `node ... bin.ts backup`, and copy the backup and the key file away.
2. `.\windows\stop-relay.ps1 -EnvFile ...`
3. Update the checkout to the new version and run `vp i`.
4. `node ... bin.ts check` to confirm the settings still load.
5. `Start-ScheduledTask -TaskName UpComputerRelay`. Database changes that came with the update apply themselves at start.
6. Open `https://relay.example.com/health`. On a phone, open a linked machine.

To go back, stop the relay, check out the earlier version, restore the backup from step 1 and start again.

## Go-live order

1. Clerk: every setting in [own-connect-clients.md](./own-connect-clients.md), with Invite-only access.
2. Cloudflare: zone, Zero Trust, token.
3. Settings file, then `bin.ts check`, then the Cloudflare live check.
4. DNS `A` record for the relay host, DNS only.
5. Caddy site for the relay host. Ports 80 and 443 reach Caddy. Port 8787 reaches nothing.
6. Close the settings folder with the `icacls` command above. Register the startup task, which closes the data folders, and start it. `https://relay.example.com/health` answers, and `https://relay.example.com/docs` answers 404.
7. Copy `keys\relay-keys.json` to a safe place.
8. Restart Windows once and confirm the relay comes back by itself.
9. Build the apps against this relay and run the checks at the end of [own-connect-clients.md](./own-connect-clients.md).

## Why the database is embedded

The relay needs PostgreSQL, because its migrations and queries are written for it. PGlite is PostgreSQL built to run inside the Node process, so the relay's own migrations run unchanged and there is no database service to install, patch, give a password or keep off the network. For one owner and a handful of machines that is the smaller system.

What you give up, compared with a PostgreSQL server on this machine: one process at a time can open the database, there is no `psql` access while the relay runs, backups are whole-database files and not point-in-time, and safety after a power cut rests on PGlite's write-ahead log, which was tested with hard kills but not with a real power cut. The scheduled backups cover that gap.

## What the relay cannot do here

- Notifications need Apple, Google or web push credentials in the settings file. Without them the relay accepts device registrations and sends nothing.
- It does not email anyone. Clerk sends sign-in codes itself.
- It runs as one process on one machine. The embedded database has one writer and uses about 450 MB of memory. If you ever need more than one relay process, that is the point to move to a PostgreSQL server.
