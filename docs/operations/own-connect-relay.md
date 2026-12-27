# Run the Puku Connect relay on your own Windows machine

This is the relay half of running Puku Connect yourself. The client half, including every Clerk setting, is in [own-connect-clients.md](./own-connect-clients.md). Read [Connect architecture](../internals/06_t3-connect.md) for how the pieces trust each other. The examples use `example.com`. Substitute your own names throughout.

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
- A standard Windows account for the relay, for example `relay-svc`. It must not be an administrator.

## Domains

You choose two names:

- **Relay host**, for example `relay.example.com`. An `A` record to this machine. If the zone is on Cloudflare, set the record to **DNS only**: the relay is built for exactly one proxy in front of it, which is Caddy.
- **Tunnel zone**, for example `example.com`. Each linked machine gets a generated hostname one level under it, `<name>.example.com`, as a proxied `CNAME` to its tunnel. The first-level form matters: Cloudflare's free certificate covers `*.example.com` and nothing deeper.

**For public registration, reserve a separate registrable domain for computer tunnels.** For example, put the relay and Clerk under `example.com` and computers under `example.net`. The shared-domain examples here are convenient for a private installation. A nested zone such as `computers.example.com` still shares the browser's [site](https://developer.mozilla.org/en-US/docs/Glossary/Site) with `clerk.example.com`. Each linked computer can serve a web app. A sibling site can set [parent-domain cookies](https://developer.mozilla.org/en-US/docs/Web/HTTP/Guides/Cookies). Host-only cookies and the same-origin policy still apply. Desktop and Android use tokens for computer requests, but sign-in and the hosted web app involve browsers.

Before linking machines, set `RELAY_TUNNEL_ZONE_NAME` and `RELAY_TUNNEL_ZONE_ID` to the dedicated zone and scope the DNS permission below to that zone. For an existing installation, plan a maintenance window. Keep access to the old zone through cleanup, unlink the existing computers, then switch the zone and link the computers again. Test approval, reconnect and revocation on a single computer first. Existing links will need new hostnames. The relay and Clerk origins can stay where they are.

The relay creates one record per linked machine and removes only records it stored itself and tunnels whose names carry its own prefix. Before it changes or deletes a record it reads it from Cloudflare and goes on only if it is a `CNAME` to a `cfargotunnel.com` target. Any other record at a generated name is left as it is and the operation fails. Its token can still edit every record in that zone, so treat the token as a key to the zone.

## Cloudflare

1. **Zone.** The tunnel zone must be active on Cloudflare (its nameservers point to Cloudflare). Copy the **Zone ID** and **Account ID** from the zone's Overview page.
2. **Zero Trust.** Open Zero Trust once in the dashboard and finish its setup with the Free plan and a team name. Tunnels are managed there. Cloudflare may ask for a payment method even for the Free plan. Whether the tunnel API works before this step was not tested on a live account. The live check below tells you.
3. **API token.** My Profile, API Tokens, Create Token, Create Custom Token:

   | Scope   | Permission        | Access | Resources            |
   | ------- | ----------------- | ------ | -------------------- |
   | Account | Cloudflare Tunnel | Edit   | Only your account    |
   | Zone    | DNS               | Edit   | Only the tunnel zone |

   Nothing else. No Workers, R2, Access or account-wide DNS permission is needed. Limit the token to this machine's public IP address under Client IP Address Filtering if the address is fixed. These two permissions are the smallest set that covers the calls the relay makes: create, list, read, configure, disconnect and delete a tunnel, read its connector token, and list, read, create, update and delete DNS records in the zone.

4. **Check it.** With the settings file in place (below), run the live check from `infra/relay` in the checkout, in an elevated terminal. It makes each of those calls once on a throwaway tunnel and record named `upcomputer-livecheck-...` and `livecheck-...`, then deletes both:

   ```powershell
   node --env-file=C:\ProgramData\UpComputerRelay\relay.env scripts/cloudflare-live-check.ts --confirm
   ```

   Every line must say `PASS`. A `403` means a missing permission or a token scoped to another account or zone.

## Where things go

The relay runs as a standard account on a machine that also runs other things, so three places are kept apart. The scripts and the relay itself refuse to continue when one of them is more open than this table says:

| Place                                      | Holds                                 | Administrators and SYSTEM | The relay's account | Everyone else |
| ------------------------------------------ | ------------------------------------- | ------------------------- | ------------------- | ------------- |
| `C:\Program Files\UpComputerRelay`         | A copy of the relay's code, and Node. | Full                      | Read                | Read          |
| `C:\ProgramData\UpComputerRelay\relay.env` | The settings, with both secrets.      | Full                      | Read                | Nothing       |
| `C:\ProgramData\UpComputerRelay\data`      | Database, keys, logs, backups.        | Full                      | Read and change     | Nothing       |

The relay's account can change only its data. It cannot change its settings, its code or Node, so someone who takes over the relay process cannot make an administrator run their code later, for example through the startup script. The relay does not run from the checkout: a checkout is edited all the time, and a standard account cannot read a folder in your profile anyway.

Do these steps in this order, from an elevated PowerShell. The folders are closed while they are still empty, and the secrets are written only after that.

1. **Account.** Create the standard account and give it the "Log on as a batch job" right (`secpol.msc`, Local Policies, User Rights Assignment):

   ```powershell
   New-LocalUser -Name relay-svc -Password (Read-Host -AsSecureString "Password") -PasswordNeverExpires -UserMayNotChangePassword
   Add-LocalGroupMember -Group Users -Member relay-svc
   ```

2. **Folders.** This creates the settings folder and the data folder, closes them, checks the result the way the relay does at every start, and prints the final access lists. It refuses a folder that already has files in it:

   ```powershell
   cd <checkout>\infra\relay\windows
   .\new-relay-folders.ps1 -User relay-svc
   ```

3. **Settings.** Only now write the secrets. Copy the example into the closed folder and fill it in. The file inherits the folder's access:

   ```powershell
   Copy-Item .\relay.env.example C:\ProgramData\UpComputerRelay\relay.env
   notepad C:\ProgramData\UpComputerRelay\relay.env
   ```

4. **Copy.** This copies what the relay loads, and the Node that is running the command, to a folder under `C:\Program Files`, where only administrators can change files. Nothing is downloaded. It refuses when the checkout has uncommitted changes in the copied packages, so the copy matches a commit (noted in `app\COPIED-FROM.txt`), and it ends by loading the relay from the copy:

   ```powershell
   cd <checkout>\infra\relay
   node scripts/make-relay-copy.ts "C:\Program Files\UpComputerRelay"
   ```

5. **Check.** From the copy. It prints what is set, never a secret, and ends with `File access: closed to other accounts`:

   ```powershell
   cd "C:\Program Files\UpComputerRelay\app\infra\relay"
   ..\..\..\node\node.exe --env-file=C:\ProgramData\UpComputerRelay\relay.env src/nodeHost/bin.ts check
   ```

Every later command in this guide is run from that folder of the copy, with that Node.

When a check finds a problem it prints one line per problem with the command that fixes it, for example `close-relay-path.ps1 -Path ... -Account ... -RelayAccess Read`. That script replaces the access list of the one folder or file it is given. Read the path before you run it. Nothing is ever closed automatically except a data folder the relay creates itself, so a mistyped path cannot close someone else's files.

## Settings

| Name                                               | Required | Meaning                                                                                                                                          |
| -------------------------------------------------- | -------- | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| `RELAY_PUBLIC_ORIGIN`                              | Yes      | The relay's public HTTPS origin, with no path. Must equal the `T3CODE_RELAY_URL` the apps are built with. Tokens and proofs are bound to it.     |
| `RELAY_DATA_DIR`                                   | Yes      | The data folder.                                                                                                                                 |
| `RELAY_WINDOWS_ACCOUNT`                            | Yes      | The Windows account the relay runs as, by name or SID. With it set, the relay also checks that this account cannot change the code or Node.      |
| `CLERK_SECRET_KEY`, `CLERK_PUBLISHABLE_KEY`        | Yes      | From the same Clerk instance as the apps. The relay accepts only tokens issued by the instance the publishable key names.                        |
| `RELAY_ALLOWED_USER_IDS`, `RELAY_ALLOWED_EMAILS`   | No       | With RELAY_ALLOW_ALL_USERS off, set at least one list to admit users. Prefer user IDs.                                                           |
| `RELAY_ALLOW_ALL_USERS`                            | No       | `true` admits every account of the Clerk instance. Default `false`.                                                                              |
| `RELAY_OAUTH_CLIENT_IDS`                           | No       | Client IDs of the Clerk OAuth applications whose tokens are accepted: the CLI's. Empty accepts any OAuth application of the instance.            |
| `RELAY_HOST_REQUESTS`                              | No       | `true` opens the routes behind `connect --for <email>`. Default `false`: they answer 404. See below.                                             |
| `CLOUDFLARE_API_TOKEN`, `CLOUDFLARE_ACCOUNT_ID`    | Yes      | The token above and the account it belongs to.                                                                                                   |
| `RELAY_TUNNEL_ZONE_NAME`, `RELAY_TUNNEL_ZONE_ID`   | Yes      | The tunnel zone. Without all four Cloudflare values the relay starts but cannot link a machine.                                                  |
| `RELAY_TUNNEL_CLEANUP_MODE`                        | No       | `off` (default), `dry-run` or `enabled`. `enabled` removes tunnels no linked machine uses.                                                       |
| `RELAY_TUNNEL_NAMESPACE`                           | No       | Prefix of tunnel and host names. Default `prod`. Do not change it once a machine is linked.                                                      |
| `RELAY_LISTEN_HOST`, `RELAY_LISTEN_PORT`           | No       | Default `127.0.0.1` and `8787`. Only loopback addresses are accepted.                                                                            |
| `RELAY_TRUSTED_PROXY_HOPS`                         | No       | Reverse proxies in front of the relay. Default `1`.                                                                                              |
| `RELAY_AUTH_FAILURES_PER_MINUTE`                   | No       | Requests one address may have refused for their credentials in a minute before it is locked out for the rest of it. Default `20`. `0`: no limit. |
| `RELAY_PUBLIC_DOCS`                                | No       | `true` serves the API description at `/docs` and `/openapi.json`. Default `false`: they answer 404.                                              |
| `CLERK_JWT_AUDIENCE`                               | No       | Default `t3-code-relay`, the audience of the `t3-relay` JWT template.                                                                            |
| `RELAY_LOG_MAX_FILE_MB`, `RELAY_LOG_KEEP_FILES`    | No       | Default `10` and `5`.                                                                                                                            |
| `RELAY_BACKUP_INTERVAL_HOURS`, `RELAY_BACKUP_KEEP` | No       | Default `24` and `14`. `0` hours turns scheduled backups off.                                                                                    |
| `APNS_*`, `FCM_SERVICE_ACCOUNT`, `WEB_PUSH_*`      | No       | Notifications. Off unless set. Same names and meaning as the Worker deploy.                                                                      |

### Who may use the relay

Clerk controls who can sign up. The relay separately controls which accounts can use Connect.

- For a private installation, use Invite-only and list the permitted users on the relay.
- For public sign-up, use [Clerk Open mode](https://clerk.com/docs/guides/secure/restricting-access) and set `RELAY_ALLOW_ALL_USERS=true`. With this switch on, removing an account from the relay's lists cannot revoke its access. Restrict `RELAY_OAUTH_CLIENT_IDS` to the intended CLI client. Verify account isolation with two test accounts before launch. A newly registered account should start with no linked computers.
- For [Google sign-in](https://clerk.com/docs/guides/configure/auth-strategies/social-connections/google), use the production instance's callback and verify Google's audience permits the intended users. Complete a real sign-in from each platform.

List accounts by **user ID** (`RELAY_ALLOWED_USER_IDS`, the `user_...` value on the user's page in the Clerk dashboard). An ID never changes hands, and checking it needs no call to Clerk. An email address (`RELAY_ALLOWED_EMAILS`) is easier to type and counts only if Clerk has verified it, but the relay has to ask Clerk for the account's addresses and remembers the answer for 10 minutes.

To remove someone, take them off the list and restart the relay. From that start on, their sign-in and the relay tokens they already hold are refused, because both are checked against the list on every request. What a restart does not cover:

- With the email list, a change made at Clerk, such as an address removed from an account, takes up to 10 minutes to reach a running relay.
- Deleting or banning an account at Clerk alone does not end the relay tokens it holds, which last up to 30 minutes. Take it off the list as well.
- Machines the account linked stay linked. The account can no longer reach them through the relay. Unlink them on the machine itself to remove the records and tunnels.

On each of your own machines, turn on **Require approval for new devices** in Settings, Sharing & access. A device that signs in to your account then still needs a code you approve on a device you already trust, so a stolen sign-in alone does not reach the machine.

### Host requests are off

`connect --for <email>` lets a machine that is not signed in ask an account to link it. Its routes need no sign-in, so anyone who knows your address could fill your list of waiting requests for days. On this relay they answer 404 unless `RELAY_HOST_REQUESTS=true`. Link a machine by signing in on it (`connect link`). If you turn the routes on, note that a request approved before an account was removed stays usable by that machine for up to 7 days.

### What the relay refuses by itself

- A request with a method other than GET, HEAD, POST, PUT, PATCH, DELETE or OPTIONS gets `405`, and a malformed address gets `400`. No request can stop the process.
- A request whose credentials are rejected counts against its caller's address, wherever the credentials travel: the `Authorization` header or the body of the token exchange. After `RELAY_AUTH_FAILURES_PER_MINUTE` of them in a minute, every request from that address gets `429` until the minute ends, except `/health` and incoming webhooks for linked machines. An IPv6 caller is counted by its /64. People behind one shared address share the count, so one misbehaving device there can lock the others out for up to a minute.
- A bearer token that is not in one of the forms Clerk issues, names another issuer, or names a signing key the relay has not seen is refused without a call to Clerk. The relay reads Clerk's key list again at most once in 10 seconds, so a flood of made-up tokens cannot make it call Clerk for each one, and a key Clerk rotates in is accepted within 10 seconds. If Clerk ever changes its token format, sign-in fails until the relay is updated.

## Reverse proxy

The relay speaks plain HTTP on loopback and trusts its one peer to be the proxy. The Caddy site is:

```caddyfile
relay.example.com {
    reverse_proxy 127.0.0.1:8787
}
```

If Caddy already serves other sites on this machine, add the site next to them: as a block in the same Caddyfile, or as its own file in the folder your Caddyfile imports. Give it the certificate settings your other sites use. When port 80 belongs to another server, such as IIS, Caddy cannot answer the HTTP challenge or redirect HTTP, and the certificate comes through the TLS-ALPN challenge on port 443:

```caddyfile
relay.example.com {
    tls {
        issuer acme {
            disable_http_challenge
        }
    }
    reverse_proxy 127.0.0.1:8787
}
```

Leave the `tls` block out if your global options already say this for every site. There is no `http://` site and no redirect: the apps only ever use the `https://` address. Check the whole configuration before Caddy loads it, then reload:

```powershell
caddy validate --config <your Caddyfile>
caddy reload --config <your Caddyfile>
```

- Caddy adds the caller's address to `X-Forwarded-For` and discards what an untrusted caller sent. The relay takes the entry its `RELAY_TRUSTED_PROXY_HOPS` proxies added, so rate limits apply per caller and a caller cannot pick its own address. If you put another proxy in front of Caddy, such as Cloudflare's, raise the number to match and tell Caddy to trust that proxy. A wrong number either merges every caller into one rate limit or lets callers choose their address.
- The relay ignores the `Host` header and builds every URL from `RELAY_PUBLIC_ORIGIN`, so proofs are checked against the public address whatever the proxy forwards.
- Do not log query strings or the `Authorization` and `DPoP` headers in the proxy.
- Port 8787 must stay closed to the network. The relay refuses to listen on anything but loopback.

## Start and stop

Run these from `C:\Program Files\UpComputerRelay\app\infra\relay\windows`. The scripts use the Node in the copy.

To start with Windows, register the startup task once from an elevated PowerShell:

```powershell
.\install-startup-task.ps1 -EnvFile C:\ProgramData\UpComputerRelay\relay.env -User relay-svc
Start-ScheduledTask -TaskName UpComputerRelay
```

Before it loads the settings into anything, the script checks that `RELAY_WINDOWS_ACCOUNT` names the same account, that the account is not an administrator, and that it cannot change the settings file, its folder, Node or any file of the copy (this takes about half a minute). Then it creates the private data folders and registers a task that runs `run-relay.ps1` as that account, signed in or not, with no stored password. If Windows answers `Access is denied`, it does not let you register such a task for another account: add `-Password (Read-Host -AsSecureString)` with the account's password, which Task Scheduler then keeps. Remove the task with `Unregister-ScheduledTask -TaskName UpComputerRelay`.

`run-relay.ps1` starts the relay and starts it again if it fails, waiting a little longer after each quick failure, up to a minute. At every start the relay checks the access to its settings, data, code and Node again, and refuses to start on a problem. The reason and the fixing command are then in `data\logs\service.log`.

Stop it cleanly. It finishes open requests, and the script ends with it:

```powershell
.\stop-relay.ps1 -EnvFile C:\ProgramData\UpComputerRelay\relay.env
```

Use `stop-relay.ps1` to stop, not End in Task Scheduler. End, a Windows shutdown and a crash all kill the process without warning. The relay is built to survive that: queued work is in the database and runs after the next start. A hard kill in the middle of queued work is tested. A power cut is not, so keep the backups.

To try a configuration in a terminal first, run `.\run-relay.ps1 -EnvFile ...` yourself. `Ctrl+C` stops it. Files the relay creates in the data folder during such a run belong to administrators and stay usable by the relay's account.

Only one relay can use a data folder. A second one refuses to start.

## Data folder

| Path                   | What it is                                             |
| ---------------------- | ------------------------------------------------------ |
| `db\`                  | The database.                                          |
| `keys\relay-keys.json` | The relay's signing keys, created on first start.      |
| `hook-inbox\`          | Webhooks held for machines that are offline.           |
| `logs\relay.log`       | The log, rotated by size.                              |
| `logs\service.log`     | Starts, stops and why a start failed. Kept under 5 MB. |
| `backups\`             | Database backups.                                      |

The relay closes `keys\`, `db\`, `backups\`, `hook-inbox\` and `logs\` to everyone but the account in `RELAY_WINDOWS_ACCOUNT`, SYSTEM and Administrators. It does so at every start and before every backup and restore, before anything is written, and files created inside inherit the same access. So an administrator can copy the key file and the backups, and a restore run from an administrator's terminal leaves a database the relay's account can open. If a start fails with "Could not restrict", the relay's account lost its access to a folder: run this from an elevated terminal, then start again:

```powershell
..\..\..\node\node.exe --env-file=C:\ProgramData\UpComputerRelay\relay.env src/nodeHost/bin.ts secure
```

Access that someone granted to a single file by hand is not removed by this. Without `RELAY_WINDOWS_ACCOUNT` the relay's account is taken to be whoever runs the command, which locks the service out the first time an administrator runs one.

**Keep a copy of `keys\relay-keys.json` somewhere safe and private.** Every linked machine pinned the public half when it was linked and accepts only requests signed with the private half. If the file is lost, no machine accepts the relay any more and each one has to be unlinked and linked again. Anyone who reads the file can sign requests to your machines as the relay, so store the copy like a password. The database backups do not contain it.

## Backup and restore

The relay writes a backup every `RELAY_BACKUP_INTERVAL_HOURS` and keeps the newest `RELAY_BACKUP_KEEP`. Take one now, running or stopped:

```powershell
..\..\..\node\node.exe --env-file=C:\ProgramData\UpComputerRelay\relay.env src/nodeHost/bin.ts backup
```

Copy `backups\` and the key file off the machine on your own schedule. A backup holds account IDs, device records with their push tokens and the links to your machines, so keep it private. The Clerk key and the Cloudflare token are only in the settings file.

Restore with the relay stopped, from an administrator's terminal. The current database is moved aside, not deleted:

```powershell
.\windows\stop-relay.ps1 -EnvFile C:\ProgramData\UpComputerRelay\relay.env
..\..\..\node\node.exe --env-file=C:\ProgramData\UpComputerRelay\relay.env src/nodeHost/bin.ts restore C:\path\to\relay-db-....tar.gz
Start-ScheduledTask -TaskName UpComputerRelay
```

A restore brings back the links as they were at backup time. A machine linked after the backup has to be linked again. A machine unlinked after it reappears in the list until you unlink it again.

## Unlinking

Unlinking a machine ends its access first, then removes its tunnel and DNS record, also while the machine is online. On the machine, unlinking also ends the sessions and pairing links that devices got through the relay. Sessions made another way, such as a pairing code on the local network, stay.

## Logs

`logs\relay.log` has one JSON line per event and per request: method, path with IDs replaced, status and duration. It has no caller address, query string, token, key or email address. A filter removes anything shaped like a token, and everything after the `?` of any address, before a line is written. `logs\service.log` has the start and stop times and anything Node itself printed when a start failed or the process crashed, passed through the same filter. Both sit in the closed `logs\` folder.

## Update

1. `bin.ts backup`, and copy the backup and the key file away.
2. `.\windows\stop-relay.ps1 -EnvFile ...`
3. Update the checkout to the new version and run `vp i`.
4. From `<checkout>\infra\relay`, elevated: `node scripts/make-relay-copy.ts "C:\Program Files\UpComputerRelay" --replace`. It removes the `app` and `node` folders of the copy and makes them again.
5. `bin.ts check` from the copy, to confirm the settings still load and the files are closed.
6. `Start-ScheduledTask -TaskName UpComputerRelay`. Database changes that came with the update apply themselves at start.
7. Open `https://relay.example.com/health`. On a phone, open a linked machine.

To go back, stop the relay, check out the earlier version, make the copy again, restore the backup from step 1 and start.

## Go-live order

1. Configure [the clients](./own-connect-clients.md) and match Clerk's access mode to [the intended relay audience](#who-may-use-the-relay).
2. Cloudflare: zone, Zero Trust, token.
3. The account, the closed folders, the settings file, the copy and `bin.ts check`, in the order of [Where things go](#where-things-go). Then the Cloudflare live check.
4. DNS `A` record for the relay host, DNS only.
5. Caddy site for the relay host, after `caddy validate`. Port 443 reaches Caddy. Port 8787 reaches nothing.
6. Register the startup task and start it. `https://relay.example.com/health` answers, and `https://relay.example.com/docs` answers 404.
7. Copy `keys\relay-keys.json` to a safe place.
8. Restart Windows once and confirm the relay comes back by itself.
9. Build the apps against this relay and run the checks at the end of [own-connect-clients.md](./own-connect-clients.md). Turn on device approval on each machine you link.

## Why the database is embedded

The relay needs PostgreSQL, because its migrations and queries are written for it. PGlite is PostgreSQL built to run inside the Node process, so the relay's own migrations run unchanged and there is no database service to install, patch, give a password or keep off the network. For one owner and a handful of machines that is the smaller system.

What you give up, compared with a PostgreSQL server on this machine: one process at a time can open the database, there is no `psql` access while the relay runs, backups are whole-database files and not point-in-time, and safety after a power cut rests on PGlite's write-ahead log, which was tested with hard kills but not with a real power cut. The scheduled backups cover that gap.

## What the relay cannot do here

- Notifications need Apple, Google or web push credentials in the settings file. Without them the relay accepts device registrations and sends nothing.
- It does not email anyone. Clerk sends sign-in codes itself.
- It runs as one process on one machine. The embedded database has one writer and uses about 450 MB of memory. If you ever need more than one relay process, that is the point to move to a PostgreSQL server.
- A local account on this machine can still keep the relay from starting by taking the name it uses to listen for `stop` and `backup`. The relay then reports that one is already running. It cannot read or change anything that way.
