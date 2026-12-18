# Deploying Travel

The app uses Node 24, Next.js standalone output, and SQLite. One app instance serves a shared database. Only authorized Google accounts can sign in and use it; configure [Google Sign In](#google-sign-in-tra-103) before deploying.

## One-time persistent storage setup

An administrator must run these commands on the Dokku host before deploying. The scoped GitHub deployment key cannot provision storage, so the deployment workflow deliberately does not attempt it.

```sh
sudo install -d -o 1001 -g 1001 -m 750 /var/lib/dokku/data/storage/travel
sudo install -o 1001 -g 1001 -m 640 /dev/null /var/lib/dokku/data/storage/travel/.travel-persistent-storage
sudo dokku storage:mount travel /var/lib/dokku/data/storage/travel:/data
sudo dokku storage:report travel
```

The existing travel app must exist before mounting (it already serves the placeholder). Verify the report contains the /data bind mount. The container runs as uid/gid 1001. The database path is /data/travel.sqlite.

The startup script requires the marker and writable storage. Without them startup fails, keeping a misconfigured deployment from silently writing disposable data. Do not bake the marker or a database into the image.

## Deployment and checks

Every pull request runs these checks from `.github/workflows/check.yml`, and every push to `main` runs them again before deploying:

```sh
pnpm lint
pnpm typecheck
pnpm test
pnpm build
bash scripts/smoke-container.sh
```

The container smoke script needs Docker and Bash. It builds the image with a throwaway [Server Actions key](#server-actions-key-tra-74) and checks that the image carries it, then checks persistent storage across container replacement, rendered pages and Server Actions, sign-in enforcement, trip and destination isolation, photo routes, that only the designated owner reaches AI assistants and only an access token reaches the MCP endpoint, that the image carries the [health check](#startup-and-health-checks-tra-78) Dokku runs, and the refusal to start without the storage marker or the sign-in settings, or with a database it can't open. The Docker image must be tested on a Docker-capable machine or CI; a local Next build alone does not prove the container or host mount works.

- After the checks pass, a push to `main` builds the image, pushes it to GitHub's container registry tagged with its commit SHA, requires a verified [off-host backup](#travel-15-encrypted-off-host-backups-to-windows-11), and then deploys the image to Dokku (`.github/workflows/deploy.yml`). A failed check or backup stops the deployment. Dokku switches traffic only to a release that opens the database and passes its [health check](#startup-and-health-checks-tra-78).
- Retain the existing DOKKU_SSH_KEY and DOKKU_HOST secrets, the TRAVEL_BACKUP_HOST_SSH_KEY and TRAVEL_BACKUP_KNOWN_HOSTS secrets the backup step uses, and the NEXT_SERVER_ACTIONS_ENCRYPTION_KEY secret the image build uses ([Server Actions key](#server-actions-key-tra-74)).
- The image still exposes port 80, preserving the existing domain/proxy setup.
- Keep the proxy request-body limit at least 16 MiB. Next.js permits 16 MiB request bodies, allowing 15 MiB of new photo files per save plus form fields and multipart overhead. Individual files remain limited to 5 MiB. The deployment workflow sets a 20 MiB Nginx limit (`client-max-body-size 20m`) before every deploy; see [Deployment safeguards](#deployment-safeguards-tra-98).
- Keep one web instance: shared SQLite on one server is the v1 deployment model.
- Confirm /api/health returns HTTP 200. Create a temporary trip, restart the app, and verify the trip remains before considering persistence verified.
- The container refuses to start without the Google Sign In settings below, so a deployment without them fails instead of running unprotected.

## Google Sign In (TRA-103)

Travel signs in with Google the same way as Budget and Meals: a hand-written OpenID Connect code flow with PKCE and sessions in Travel's own SQLite database. Only authorized accounts can sign in: the designated initial owner, and people a trip owner shares a trip with ([TRA-104](#trip-sharing-tra-104)). Authorizations and sessions live in the `accounts` and `sessions` tables, so backups include them.

**Deployment order.** TRA-103 deployed on its own on November 10, 2026, and TRA-104 followed the same day. In between, only the owner could sign in.

1. **Identify the initial owner.** Choose the Google account that will own existing trips. Its email is the only authorization created by configuration; nobody gains access by signing in first.

2. **Set up the Google OAuth client.** Travel can use the same Web application client as Budget and Meals or one of its own. In Google Cloud Console (Google Auth Platform → Clients), add this authorized redirect URI to the client:

   ```text
   https://travel.dev.boyersoftware.com/auth/google/callback
   ```

   For local development, add `http://localhost:3000/auth/google/callback`. The consent screen asks only for `openid`, `email` and `profile`; while it is in testing, only its listed test users can sign in. Sharing a client never shares a sign-in: each app has its own sessions and its own host-only cookies, so signing in to one does not sign you in to another.

3. **Configure the server before deploying.** From a root shell on the Dokku host, set the server-only settings. Never put these values in source, image layers, client variables, tickets or logs:

   ```sh
   sudo dokku config:set --no-restart travel \
     GOOGLE_CLIENT_ID='<OAuth client ID>' \
     GOOGLE_CLIENT_SECRET='<OAuth client secret>' \
     TRAVEL_OWNER_EMAIL='<owner Google email>'
   ```

   The server refuses to start, naming what is missing, without both Google settings or with an invalid `TRAVEL_OWNER_EMAIL`, so a deployment without them fails instead of running. Travel builds Google's redirect URI from each request's `Host` and `X-Forwarded-Proto`, so there is no URL setting, but Google refuses one that isn't on the client exactly. Keep the proxy passing both headers; the HTTPS scheme also makes the cookies Secure and `__Host-` prefixed.

4. **Verify after deployment.** Confirm `/api/health` returns HTTP 200 and opening the site goes to the sign-in page. Sign in as the owner and confirm existing trips, prices and photos are intact. Sign in with an unauthorized Google account and confirm the access-denied message and that no session starts. Cancel at Google's account chooser and confirm you return to the sign-in page. Sign out and confirm trips and photo URLs are no longer reachable.

Sessions last 30 days from last use. Signing out deletes that browser's session on the server, and deleting rows from the `sessions` table ends those sessions on their next request. Sign-in failures are logged with their cause only; codes, tokens, secrets and session values are never logged.

## Trip sharing (TRA-104)

Each trip has one owner, and owners share trips with other Google accounts from the trip's **Share** dialog. No new settings are needed, and nothing is emailed. The upgrade to [schema 20](#schema-20-trip-ownership-and-sharing-tra-104) gives every existing trip to the account named by `TRAVEL_OWNER_EMAIL`.

1. **Confirm the designated owner.** Before deploying, confirm that `TRAVEL_OWNER_EMAIL` on the host (`sudo dokku config:get travel TRAVEL_OWNER_EMAIL`) is the Google account that should own every existing trip. The upgrade assigns them once, inside its startup transaction, and never by who signs in first. Ownership can't be transferred afterwards, and changing the setting later authorizes the new email without moving any trip.

2. **Back up.** The deployment workflow takes and verifies its encrypted off-host backup before deploying. Also take an on-host online backup with a unique name (see [Backup](#backup)) as the schema 19 rollback point, and keep it until the upgrade is verified.

3. **Verify after deployment.** Confirm `/api/health` returns HTTP 200. Sign in as the owner and confirm every existing trip, price and photo is intact, with **Share** and the delete button on each trip page. Share one trip with a second Google account you control, sign in as it in another browser, and confirm only that trip is listed, marked **Shared by**, that you can edit it, and that its page has neither **Share** nor delete. As the owner, remove that account in the Share dialog, then confirm the second browser's next reload of the trip's URL shows "This page has moved on." and its list no longer has the trip. Nothing in the trip should have changed.

## Shared destinations (TRA-105)

Each owner's destinations become shared by their trips, one per city, and appear in **Destinations** (see [README](../README.md#destinations)). No new settings are needed. The upgrade to [schema 21](#schema-21-shared-destinations-tra-105) combines each owner's destinations for the same city and clears the values they disagree on, so rehearse it against production data first.

1. **Back up.** The deployment workflow takes and verifies its encrypted off-host backup before deploying. Also take an on-host online backup with a unique name (see [Backup](#backup)) as the schema 20 rollback point, and keep it until the upgrade is verified.

2. **Rehearse.** Away from production, upgrade a copy of the verified production backup with this build, from the repository root, naming the designated owner's email:

   ```sh
   node --input-type=module --eval 'import { createStore } from "./src/lib/store.ts"; createStore(process.argv[1], process.argv[2]).close();' /path/to/copy.sqlite '<owner Google email>'
   ```

   Expect `user_version` 21, one destination per owner and city, as many rows in `trip_stops` as there were destinations, every travel connection, idea, church and photo kept, at most one entry requirements record per destination, and clean `integrity_check` and `foreign_key_check`. Each combined destination has more than one stop; list them with this query on the upgraded copy, and note their amounts, methods and selections, which may need entering again:

   ```sql
   SELECT destinations.city, count(*) AS stops FROM destinations JOIN trip_stops ON trip_stops.destinationId = destinations.id GROUP BY destinations.id HAVING count(*) > 1;
   ```

3. **Verify after deployment.** Confirm `/api/health` returns HTTP 200. Sign in as the owner and confirm each trip lists its destinations in the same order, with the same nights, dates, stay notes and connections, and that **Destinations** lists each city once, with the ideas, photos and churches of every destination combined into it. Re-enter any cleared values the rehearsal found. Sign in as someone a trip is shared with and confirm **Destinations** lists only the destinations of trips shared with them, marked **Shared by** the owner.

## ChatGPT and Claude (TRA-115)

The designated owner, `TRAVEL_OWNER_EMAIL`, can connect ChatGPT and Claude to Travel's MCP endpoint, `https://travel.dev.boyersoftware.com/api/mcp`, to read every trip and propose changes that the owner approves on Travel's own pages (see [README](../README.md#ai-assistants)). No new settings are needed: Travel is its own OAuth authorization server, and the upgrade to [schema 24](#schema-24-chatgpt-and-claude-connections-and-proposals-tra-115) adds its tables.

- **Public endpoints.** Claude and ChatGPT read `/.well-known/oauth-protected-resource` and `/.well-known/oauth-authorization-server`, register at `/api/oauth/register` and get tokens at `/api/oauth/token`, so these answer without a session. Registering grants nothing, and tokens come only from a code the owner's consent produced, or a connection's current refresh token. `/api/mcp` answers only an access token, with a `WWW-Authenticate` challenge otherwise. Keep the proxy passing `Host` and `X-Forwarded-Proto`: the metadata, the `iss` sent back to the assistant, and the approval links are built from them, as Google's redirect URI is.
- **Callbacks.** Travel accepts only Claude's (`https://claude.ai/api/mcp/auth_callback`, or `https://claude.com/api/mcp/auth_callback`) and ChatGPT's (`https://chatgpt.com/connector_platform_oauth_redirect`, or `https://chatgpt.com/connector/oauth/<id>`) OAuth callbacks. If either assistant moves its callback, connecting fails with a registration error until `aiPlatform` in `src/lib/ai-auth.ts` accepts the new one.
- **Logs.** Unexpected MCP and approval failures are logged with their cause; codes, tokens and request bodies never are.
- **Photo downloads (TRA-122).** A proposal that adds photos makes Travel download them from the addresses the assistant gives, over HTTPS on the container's own outbound connection, never through a proxy. The app must reach public websites on port 443; nothing else changes. Travel refuses private, loopback and link-local addresses, including the host's and Dokku's networks and cloud metadata addresses, for the address given, each redirect and each address a name resolves to. Photos it can't download are refused to the assistant, not logged. A proposal's photos stay in the database, beside it, until it is decided or the next proposal or decision after it expires, so backups taken meanwhile hold them.

**Verify after deployment.** Confirm `/api/health` returns HTTP 200 and `/.well-known/oauth-authorization-server` names `https://travel.dev.boyersoftware.com` as its issuer. Signed in as the owner, open **AI assistants** and connect Claude, then ChatGPT, each from its own app; confirm each appears as its own connection. Ask each to list trips, including one the owner doesn't own, and to propose a small change to such a trip; open the link, check the preview, and reject it. Propose again and approve, and confirm the change. Ask one to add a photo from a public image address to a destination's gallery; confirm the proposal's page shows the photo, approve it, and confirm it is in the gallery. Ask for a photo from `https://127.0.0.1/photo.jpg` and confirm it is refused. Sign in as another account and confirm **AI assistants** isn't in the header, `/ai` shows "This page has moved on.", and the Connect page refuses. Revoke one connection and confirm that assistant can no longer read Travel while the other still can.

## Images added by URL (TRA-139)

**Add image by URL** in each photo editor makes Travel download the image at a web address someone signed in gives it, as it downloads ChatGPT's and Claude's photos: on the container's own outbound connection, never through a proxy, refusing private, loopback and link-local addresses for the address given, each redirect and each address a name resolves to. It takes `http://` addresses as well as `https://` ones, so the app must reach public websites on port 80 as well as 443. Nothing is stored until the editor saves, as for any upload, and there is no new setting or schema change. Refusals are answered to the editor, not logged.

**Verify after deployment.** Signed in, open a destination's editor, choose **Add image by URL**, enter a public image's address, choose **Preview** and **Use this image**, save, and confirm the photo is in the gallery. Enter `http://127.0.0.1/photo.jpg` and confirm it is refused.

## Deployment safeguards (TRA-98)

The deployment workflow (`.github/workflows/deploy.yml`) deploys only from `main`, connects only to the verified Dokku host, and sets the request-body limit that photo uploads need.

- **Only `main` deploys.** The job that builds, publishes and deploys the image runs only when the workflow runs from `refs/heads/main`: a push to `main`, or **Run workflow** with `main` selected. Run from any other branch, the workflow runs the checks and skips that job. Runs from other branches also queue separately, so they can't replace a deploy from `main` that is waiting to start.
- **Only the verified host key is trusted.** Both SSH connections to `DOKKU_HOST`, the off-host backup and the Dokku deploy, write the `TRAVEL_BACKUP_KNOWN_HOSTS` secret to `known_hosts` and connect with `StrictHostKeyChecking=yes`. That secret holds the host's own ed25519 key, verified out of band ([off-host backups, step 4](#travel-15-encrypted-off-host-backups-to-windows-11)). The workflow no longer trusts whatever key `ssh-keyscan` returns at deploy time. A missing secret, or a server presenting any other key, stops the deployment before Dokku changes anything. If the host key is ever replaced, read the new key from `/etc/ssh/ssh_host_ed25519_key.pub` on the host itself, verify it, and update the secret; never trust the key a scan returns.
- **Uploads up to 20 MiB.** Before deploying, the workflow runs `dokku nginx:set travel client-max-body-size 20m`, above the 16 MiB a photo save can send and Dokku's 1 MiB default. Each deploy rebuilds the nginx configuration, so new and existing apps both get the limit. Re-running the workflow for an image that's already deployed rebuilds nothing ("No changes detected"); after changing the limit by hand, run `sudo dokku proxy:build-config travel`.

## Startup and health checks (TRA-78)

A release that can't open or upgrade the database fails its deploy, and the running release keeps serving.

- **The container opens the database first.** `scripts/start.mjs` checks the storage and the sign-in settings, then opens the database and runs any schema upgrade before it starts the server. A database the release can't open or upgrade stops the container with the store's error: a newer schema ("This database was created by a newer version of the travel app."), unexpected non-USD amounts, an upgrade that fails, or a file that isn't a database. An upgrade runs in one transaction, so one that fails changes nothing. The server opens the database again on the first request that needs it.
- **Dokku waits for `/api/health`.** `app.json` defines a startup health check on `/api/health`, which Dokku 0.31 and later runs. For `dokku git:from-image` deploys, Dokku reads it from the image's working directory, `/app`, and runs it against the port the app listens on. Dokku switches traffic to the new container only once that path returns HTTP 200. After 5 failed attempts, 5 seconds apart, it stops the new container and keeps the running release, and `git:from-image` fails the deployment workflow. A start takes about a second; the attempts leave room for a slow schema upgrade.
- **The upgrade runs before traffic switches.** The new release upgrades the database while the running release still serves, for the seconds its health check takes. If a release upgrades the database and then fails its health check for another reason, the previous release keeps serving the upgraded database, which it can't open again once restarted: fix forward.
- **Older images have neither check.** Dokku reads `app.json` from the image it deploys, so an image built before this change, as in a [rollback](#rollback), gets Dokku's default check, which only confirms the container is still running after 10 seconds. It is deployed even when it can't open the database.
- **Re-running a failed deploy deploys nothing.** Dokku records each image before deploying it, so re-running the workflow for an image whose deploy failed reports "No changes detected", which the workflow treats as success, while the previous release keeps serving. Once the database is fixed, `sudo dokku ps:rebuild travel` deploys that image again.

## Server Actions key (TRA-74)

Every save calls a Next.js Server Action, which the browser names by an ID that Next.js derives from `NEXT_SERVER_ACTIONS_ENCRYPTION_KEY`. Without that key, each build generates its own, so after every deploy, documentation-only pushes to `main` included, a page opened earlier can't save until it is reloaded. The deployment workflow therefore builds every image with the same key, from the `NEXT_SERVER_ACTIONS_ENCRYPTION_KEY` repository secret, and stops before building if the secret is missing.

1. **Create the key once.** Run `openssl rand -base64 32` and add its output as the GitHub Actions secret `NEXT_SERVER_ACTIONS_ENCRYPTION_KEY` under Settings > Secrets and variables > Actions. Never reuse another app's key.
2. **Keep it.** With the same key, an action keeps its ID in every build, rollbacks included, until its file, name or parameters change; a Next.js upgrade may change it too. A new ID affects pages opened before that deploy once: saving from one says the planner was updated and asks for a reload. Change the key only if it leaks. A new key takes effect with the next push to `main`, not by re-running an earlier deploy.
3. **The image carries the key.** Next.js writes it into the build output, as it did each generated key, so anyone who can pull the image can read it. Travel uses it only for action IDs, which grant no access on their own, and its actions capture no values for Next.js to encrypt.
4. **Other builds need a key too.** `docker build` requires it as a build secret: `NEXT_SERVER_ACTIONS_ENCRYPTION_KEY='<key>' docker build --secret id=NEXT_SERVER_ACTIONS_ENCRYPTION_KEY,env=NEXT_SERVER_ACTIONS_ENCRYPTION_KEY .` The container smoke script builds with a throwaway key and checks that the image carries it.

## Backup

The image contains the online SQLite backup helper. From the host:

```sh
sudo dokku run travel node scripts/backup.mjs /data/travel-backup-2026-10-07.sqlite
```

Use a unique filename every time. The helper refuses overwrite, reads the configured source without creating an empty database, and validates the snapshot.
It writes a temporary snapshot beside the backup, so the storage's disk needs free space for about twice the database, as does the [off-host backup](#travel-15-encrypted-off-host-backups-to-windows-11) for its snapshot and encrypted copy. A backup that fails, as on a full disk, reports SQLite's error, such as `database or disk is full`, and removes its temporary files. Releases built before this change report that failure only as `ENOTEMPTY: directory not empty, rmdir '/data/.offhost-…/.travel-backup-…'`; `dokku run`, the deployment workflow's backup included, runs the deployed release's helper.
Copy successful backups to separate storage; backups on the same disk are insufficient for disk loss.

## Travel 1.5: encrypted off-host backups to Windows 11

GitHub deployment fails closed when a fresh off-host backup cannot be verified. Installing the code does not by itself configure the server, the Windows 11 receiver, or an automatic schedule; repeat these steps for a replacement server, keeping the receiver's key pair, and replace a lost receiver as in [Replacing a lost Windows receiver](#replacing-a-lost-windows-receiver-tra-108).

The production database, including all gallery photos stored as SQLite BLOBs, is backed up online using the existing validated `scripts/backup.mjs`. The server encrypts each snapshot with [age](https://age-encryption.org/), sends only the encrypted file to an always-on Windows 11 computer over Tailscale and OpenSSH, and asks the receiver to independently verify its SHA-256 hash. Temporary plaintext snapshots are removed from the host, and the Windows receiver retains backups from the most recent 30 days.

1. **Windows receiver.** Set up Tailscale on Windows 11 and the Dokku server, and verify they can reach one another over the private tailnet. Disable Tailscale key expiry for both machines; an expired key stops backups and blocks every deployment. Create a dedicated non-administrator Windows account for the backups, install and enable Windows OpenSSH Server, restrict inbound SSH to Tailscale, and configure key-only SSH access. Add the server's key to that account's `authorized_keys` as an ASCII line prefixed with `restrict,from="<server tailnet IP>"`, so it works only from the server and cannot open terminals or tunnels; Windows PowerShell's `>` writes UTF-16, which the SSH server cannot read. While signed in as this account, create `$env:USERPROFILE\travel-backups`, restrict its NTFS permissions, and put `scripts/verify-retain.ps1` there. Windows SSH logins must start in that account's profile directory for the relative path `travel-backups\verify-retain.ps1` to resolve. Install age on Windows and create a recipient/identity key pair with `age-keygen`. Store the **private identity only on Windows** in a protected separate directory, and on the offline copy that step 6 makes. Record its public `age1...` recipient for the server; do not copy the private key to Linux or GitHub.

2. **Production host.** Install `age`, `openssh-client`, `openssl`, `curl`, and `cron`; retain the existing working Dokku app and persistent mount. Join the host to the tailnet with `tailscale up --accept-dns=false --shields-up`, which leaves its DNS settings unchanged and refuses inbound tailnet connections; the host only connects out to Windows. Install `scripts/offhost-backup.sh` as `/usr/local/sbin/travel-offhost-backup` owned by root with mode `700`, and confirm its SHA-256 matches the repository copy. Create a dedicated server-to-Windows SSH private key and its Windows account authorized-key entry. Save that key in a root-only file. Create `/etc/travel-backup.env` owned by root with mode `600`, with exactly these variables:

   ```sh
   TRAVEL_BACKUP_RECIPIENT=age1...your-public-recipient
   TRAVEL_BACKUP_WINDOWS_USER=your-dedicated-windows-user
   TRAVEL_BACKUP_TAILSCALE_IP=100.x.y.z
   TRAVEL_BACKUP_SSH_KEY=/root/.ssh/travel-windows-backup
   ```

   Pin the verified Windows SSH server host key in root-only `/etc/travel-backup-known-hosts`; do not depend on automatically accepting a newly presented host key. Validate the host key out of band, then test SSH and SCP to the Windows backup account. Confirm free disk space and that the Windows system remains online.

3. **Daily scheduling.** Run a manual `sudo /usr/local/sbin/travel-offhost-backup` first. Then add a check named `travel-backup` in [Healthchecks.io](https://healthchecks.io/), with the cron schedule `0 3 * * *` in the `UTC` time zone and a grace time of 1 hour, and turn on an email integration for it that sends to the administrator. Install `/etc/cron.d/travel-backup`, owned by root with mode `600`, with this line, replacing `https://hc-ping.com/<uuid>` with the check's ping URL:

   ```cron
   0 3 * * * root { /usr/local/sbin/travel-offhost-backup; curl -fsS -m 10 --retry 5 -o /dev/null https://hc-ping.com/<uuid>/$?; } >> /var/log/travel-backup.log 2>&1
   ```

   After each run, curl reports the backup's exit status to the check, which records 0 as a success and any other status as a failure. Healthchecks.io emails the administrator within minutes of a failure, and once the grace time has passed when no report arrives, as with cron, the host or its network down. Anyone with the ping URL can report to the check, so it stays in this root-only file on the host, never in the repository, tickets or logs. The deployment workflow's backups don't report to the check; a failed one fails its GitHub run instead.

   The script fails on a missing database, corrupt snapshot, failed encryption, transfer, checksum, or retention operation, and `/var/log/travel-backup.log` says why, as it does when reporting to the check fails. The script never modifies the live database and removes its temporary host files on exit.

   To test the alert, run the line's command, everything after `root`, in a root shell, once as is and once with the Windows PC off the tailnet. The check records a success, then a failure that emails the administrator.

4. **Pre-deployment backup identity.** Create a dedicated `backup-runner` SSH account on the Dokku host, with no password. Restrict its passwordless sudo permission to exactly `/usr/local/sbin/travel-offhost-backup` with no arguments (`backup-runner ALL=(root) NOPASSWD: /usr/local/sbin/travel-offhost-backup ""` in `/etc/sudoers.d/travel-backup-runner`); do not grant broader administrative commands. Give it a new key, separate from the Dokku deployment key, in a root-owned `authorized_keys` entry prefixed with `restrict,command="sudo -n /usr/local/sbin/travel-offhost-backup"`, so the key can only start this backup. Add its SSH private key as the GitHub Actions secret `TRAVEL_BACKUP_HOST_SSH_KEY`, then delete the host's copy. Add the **verified, pinned** Dokku host SSH public key line, read from the host's own `/etc/ssh/ssh_host_ed25519_key.pub`, to `TRAVEL_BACKUP_KNOWN_HOSTS`. GitHub never reveals the `DOKKU_HOST` value that a host name in that line would have to match, so production uses the host pattern `*` (`* ssh-ed25519 AAAA…`); the runner still refuses any server that does not present that key. The Dokku deploy step trusts the same key ([Deployment safeguards](#deployment-safeguards-tra-98)). The deployment workflow uses the existing `DOKKU_HOST` secret and calls the same backup script before deploying. Missing secrets or any backup error stop deployment.

5. **Independent recovery rehearsal.** On Windows, signed in as the backup account so the `$env:USERPROFILE` paths below resolve, select an encrypted backup and decrypt it to an **isolated test file**, never onto a running production database:

   ```powershell
   age -d -i "$env:USERPROFILE\.config\age\travel-identity.txt" -o "$env:TEMP\travel-restore-test.sqlite" "$env:USERPROFILE\travel-backups\<backup-file>.sqlite.age"
   ```

   Open the isolated file read-only with SQLite and verify `PRAGMA integrity_check` returns `ok`, `PRAGMA foreign_key_check` has no rows, and that expected trips, destinations, prices, and photo BLOB rows exist. Delete the isolated test file afterward. For a real restore, use the **stopped-app** restore procedure below; never copy it over an active SQLite database.

6. **Offline copy of the backup key.** Every backup is unreadable without the Windows identity, so keep a copy of it offline, away from the Windows PC. Signed in to Windows as the backup account, copy the identity to a USB drive kept for nothing else, here `E:`:

   ```powershell
   Copy-Item "$env:USERPROFILE\.config\age\travel-identity.txt" "E:\travel-identity.txt"
   ```

   Check the copy on a computer other than the Windows PC, with age installed, using the drive's letter there. This must print exactly `TRAVEL_BACKUP_RECIPIENT` from the host's `/etc/travel-backup.env`:

   ```powershell
   age-keygen -y "E:\travel-identity.txt"
   ```

   Then decrypt a backup with it on that computer: take one encrypted backup from the receiver's `travel-backups` folder, decrypt it to an isolated test file as in step 5, and delete the test file:

   ```powershell
   age -d -i "E:\travel-identity.txt" -o "$env:TEMP\travel-restore-test.sqlite" "<backup-file>.sqlite.age"
   ```

   Store the drive away from the Windows PC, so one fire or theft can't take both, where only the administrator can reach it: whoever holds it can decrypt every backup. Never copy the identity to Linux, GitHub, or any computer but the Windows receiver.

Before activating automatic deployment, test a successful transfer, checksum verification, deliberate Windows-disconnected failure (must block deployment), 30-day pruning, and a successful isolated restore. Deployment is not considered enabled until these tests pass. The host and the Windows receiver remain responsible for retaining the root-only configuration and Windows private decryption identity outside source control.

**Production verification, November 9, 2026.** Production (Ubuntu 24.04, Dokku 0.38.27) sends backups over Tailscale to the Windows 11 receiver. Each of these runs produced an encrypted backup that Windows verified by SHA-256: a manual run, a run with cron's minimal environment and no terminal, the scheduled 03:00 UTC run, and the deployment workflow's exact `backup-runner` SSH call, made from the host to itself. Backup files begin with `age-encryption.org/v1`, the Windows identity's public key equals the configured recipient, and no unencrypted snapshot remained on the host. A dummy backup dated 31 days old was pruned and one dated 29 days old was kept. With the host taken off the tailnet, the backup command run as `backup-runner` through its sudo rule exited with status 255 once the connection timed out, which fails the workflow step before Dokku deploys. An isolated restore decrypted the newest backup on Windows into a temporary folder: `PRAGMA integrity_check` returned `ok`, `PRAGMA foreign_key_check` returned no rows, and the schema 18 copy held the expected 2 trips, 3 destinations, 4 travel legs, 6 ideas, 11 priced rows and 3 destination photos before the folder was deleted. The Windows age identity did not yet have its offline recovery copy; until it does, losing that computer's disk makes every backup unreadable.

## Replacing a lost Windows receiver (TRA-108)

If the Windows receiver or its disk is lost or broken, set up a new receiver with the identity's offline copy ([off-host backups](#travel-15-encrypted-off-host-backups-to-windows-11), step 6) instead of a new key pair. The host's `TRAVEL_BACKUP_RECIPIENT` then stays the same, and the one identity decrypts every backup, from before the loss and after. If it was stolen, whoever has it holds the identity, so the new receiver gets a new key pair and a new offline copy, and the host its new recipient. Until the new receiver works, every nightly backup fails and alerts, and every deployment stops at its backup.

1. **Remove the lost computer.** In the Tailscale admin console, remove it from the tailnet, so its Tailscale key, which never expires, stops working.

2. **Set up the new receiver** as in step 1 of the off-host backups, authorizing the host's existing SSH key (on the host, `sudo ssh-keygen -y -f /root/.ssh/travel-windows-backup` prints its public line). Instead of running `age-keygen`, copy the identity from the offline copy, signed in as the backup account, with the drive as `E:`:

   ```powershell
   New-Item -ItemType Directory -Force "$env:USERPROFILE\.config\age"
   Copy-Item "E:\travel-identity.txt" "$env:USERPROFILE\.config\age\travel-identity.txt"
   age-keygen -y "$env:USERPROFILE\.config\age\travel-identity.txt"
   ```

   The last command must print the host's `TRAVEL_BACKUP_RECIPIENT`. Protect the directory as in step 1, and return the drive to where it is kept.

   If the lost computer was stolen, make a new key pair instead of copying the identity. The second command prints its public `age1...` recipient for step 3:

   ```powershell
   New-Item -ItemType Directory -Force "$env:USERPROFILE\.config\age"
   age-keygen -o "$env:USERPROFILE\.config\age\travel-identity.txt"
   ```

3. **Point the host at it.** In `/etc/travel-backup.env`, set `TRAVEL_BACKUP_WINDOWS_USER` and `TRAVEL_BACKUP_TAILSCALE_IP` to the new receiver's. Leave `TRAVEL_BACKUP_RECIPIENT` as it is, unless the lost computer was stolen: then set it to the new recipient. Replace the lost computer's line in `/etc/travel-backup-known-hosts` with the new receiver's SSH host key, verified out of band as in step 2.

4. **Verify.** Run `sudo /usr/local/sbin/travel-offhost-backup`, then decrypt its backup on the new receiver as in step 5. Unless the lost computer was stolen, older backups, such as any recovered from its disk, decrypt with the same command.

5. **After a theft, replace the offline copy.** Make the new identity's offline copy on another USB drive, as in step 6. Keep the old offline copy only to decrypt backups made before the theft, naming it with `-i` in step 5's command.

## Restore

1. Stop the travel app to prevent new writes.
2. Preserve the current database and its SQLite sidecar files in a dated recovery directory. Do not discard them.
3. Validate the selected backup using SQLite integrity_check.
4. Restore the backup as /var/lib/dokku/data/storage/travel/travel.sqlite, with owner 1001:1001. Move old -wal/-shm sidecars aside while stopped so they cannot be applied to the restored database.
5. Start the app, check /api/health, and verify trips and prices.

Never restore over an actively running database. Test recovery before relying on the backup process.

## Rollback

Prefer fixing forward. Rolling back an image does not reverse a database schema upgrade, and every build since schema 3 refuses to open a database with a newer schema ("This database was created by a newer version of the travel app."). This procedure applies to every schema; the [schema history](#schema-history) adds only what is specific to one.

1. **Back up before a schema upgrade.** The deployment workflow takes a verified off-host backup before every deployment. Before deploying a schema change, also take and verify an on-host online backup with a unique name (see [Backup](#backup)), and keep it until the upgrade is verified. It is the rollback point.
2. **Deploy the previous image.** Keep the persistent mount attached. Deploy the previous known-good image tag using the normal Dokku process; the deployment workflow tags each image with its commit SHA (`ghcr.io/bboyer4806/travel:<commit SHA>`) and deploys it with `dokku git:from-image`. If that build knows the database's schema, nothing else changes. If it doesn't, a build since TRA-78 fails its deploy and the current release keeps serving, while an older build is deployed anyway and every page fails until step 3 ([startup and health checks](#startup-and-health-checks-tra-78)).
3. **Restore only when the schema requires it.** If the previous build refuses the upgraded database, either deploy a build that knows the current schema, or restore the pre-upgrade backup with the stopped-app [restore procedure](#restore) and deploy a build for the backup's schema. Preserve the upgraded database and its -wal/-shm sidecars first. Restoring an older backup loses every change made after it was taken.
4. **Never lower `user_version`** to make an older build open a newer database. An older build does not know the newer data, and on a schema 20 database a schema 19 build has no trip isolation (see [schema 20](#schema-20-trip-ownership-and-sharing-tra-104)).
5. **Verify.** Check /api/health, sign in, and recheck the schema and saved trip details after any rollback or redeployment.

## Schema history

The schema version is SQLite's `user_version`; the current schema is 53, `SCHEMA_VERSION` in `src/lib/store.ts`. At every start, `createStore` in `src/lib/store.ts` upgrades an older database in one transaction, through each version in turn. Each upgrade checks what already exists, so running it again on a database that already has its changes (a replay) keeps saved data. The notes below are in schema order. **Superseded** marks behavior that a later schema replaced; the current behavior is in [README.md](../README.md).

### Schema 1: first shared planner
The first release creates the `trips`, `destinations`, `legs` and `candidates` tables, with prices in integer USD cents for the whole party. Anyone with the URL can view and edit every trip. The schema 1 build sets `user_version` to 1 at every start and does not refuse a newer database, so later upgrades check what already exists as well as the version: redeploying a newer build after a rollback to schema 1 cannot repeat an `ALTER TABLE` or replace saved links.

**Superseded:** builds since [schema 3](#schemas-23-return-cities-itineraries-and-research-links) refuse a newer database, and [schema 19](#schema-19-google-sign-in-accounts-and-sessions) requires Google Sign In.

### Schemas 2–3: return cities, itineraries and research links
The route and research-link update upgrades the database to schema 3. Schema 2 adds an optional return city to trips and an itinerary of stops to travel legs. Schema 3 adds described research links to travel legs and ideas; each existing single link becomes the first of them. Older images cannot show or edit the new return-city, itinerary, or multiple-link fields.

### Schema 4: destination image
The destination-image update upgrades the database to schema 4 with a separate image BLOB table, one image per destination. The persistent database and online backups contain images; no additional storage mount is needed.

**Superseded by [schema 17](#schemas-1718-travel-14-destination-galleries-and-entry-requirements):** an ordered gallery table replaced this one, and each image became its destination's primary photo.

### Schema 5: idea image
Hotel, activity, and restaurant photos upgrade the database to schema 5 with a separate candidate image table, one image per idea. Existing destination images and saved ideas are retained. Candidate images use the same persistent database, upload limits, and backup procedure.

**Superseded by [schema 6](#schema-6-idea-photo-galleries):** each idea has a gallery, and its single image became the main photo.

### Schema 6: idea photo galleries
Photo galleries upgrade the database to schema 6. Each hotel, activity, and restaurant can store up to 10 photos with one main selection. The migration retains the bytes and version of each previous single image and makes it the main photo. Destination images remain unchanged. All gallery photos and main selections are included in the same online backup.

### Schema 7: at-home items
At-home planning upgrades the database to schema 7 with a separate trip-owned item table. Existing trips, travel plans, and photos are retained. At-home notes, prices, and completion states use the same persistent storage and online backups. A schema 5 database upgrades through schemas 6 and 7 in one transaction.

### Schema 8: destination dates and miscellaneous spending
Daily miscellaneous spending upgrades the database to schema 8, adding nullable arrival/departure dates, a daily amount in currency minor units, and a currency to destinations. Existing stay notes remain unchanged; their dates and amounts start unknown. All fields live in the existing persistent SQLite database and online backups.

**Superseded by [schema 15](#schema-15-travel-12-schedule-inputs-and-usd-validation):** the trip start date and each destination's nights calculate the arrival and departure dates, and the dates entered before then are kept in separate legacy columns. Amounts are USD only; the currency column remains for storage compatibility.

### Schema 9: nightly hotel estimates
Nightly hotel estimates upgrade the database to schema 9, adding nullable hotel nightly amounts in currency minor units and their currencies to destinations. Existing destinations begin without a general estimate; selected hotels, dates, miscellaneous settings, and all other data remain intact. These fields and hotel selections use the existing database and online backup.

**Superseded by [schema 15](#schema-15-travel-12-schedule-inputs-and-usd-validation):** amounts are USD only; the currency column remains for storage compatibility.

### Schema 10: activities budgeting method and general amount
Activities budgeting upgrades the database to schema 10, adding an explicit method (defaulting to itemized), a nullable general amount in currency minor units, and a nullable currency per destination. Existing activity ideas and selections continue supplying the budget until a user chooses General budget. The upgrade preserves hotel estimates, dates, miscellaneous settings, and all existing data. These fields use the existing SQLite storage and online backups.

**Superseded by [schema 15](#schema-15-travel-12-schedule-inputs-and-usd-validation):** amounts are USD only; the currency column remains for storage compatibility.

### Schema 11: daily food budgets and explicit restaurant costing
Food budgeting upgrades the database to schema 11, adding a method (defaulting to itemized), a nullable daily amount in currency minor units, and a nullable currency per destination. Existing destinations retain their itemized restaurant calculations, entries, and selections; switching methods does not remove entries or the saved daily estimate. Previous dates, budgets, routes, photos, and at-home items remain intact. The new fields use the existing SQLite storage and online backups.

**Superseded by [schema 15](#schema-15-travel-12-schedule-inputs-and-usd-validation):** amounts are USD only; the currency column remains for storage compatibility.

### Schema 12: destination shopping budgets
Shopping budgets upgrade the database to schema 12, adding a nullable amount in currency minor units and a nullable currency per destination. Existing destinations start with shopping unset, which contributes no cost and preserves their previous budget calculations. Dates, miscellaneous amounts, hotel estimates, activity and food methods, routes, photos, and at-home items remain intact. Shopping fields use the existing SQLite storage and online backups.

**Superseded by [schema 15](#schema-15-travel-12-schedule-inputs-and-usd-validation):** amounts are USD only; the currency column remains for storage compatibility.

### Schema 13: typical weather
Typical weather upgrades the database to schema 13 with nullable Fahrenheit temperatures and optional rainfall, period, and source text on destinations. Existing data and budget calculations remain unchanged. All weather fields are included in the same database and online backups.

### Schema 14: optional destination churches and photos
Church planning upgrades the database to schema 14, adding destination visibility and separate church and church-image tables. On first addition of the visibility column, existing complete date ranges containing Sunday enable the section; otherwise it starts hidden. Replaying the migration preserves saved visibility, churches, Mass times, photos, and main-photo selections. Existing dates, budgets, weather, ideas, routes, and at-home data remain unchanged. Deleting a church removes its photos, and deleting a destination removes its churches and photos.

Church details, visibility, and gallery images use the existing persistent SQLite storage and online backups; no additional mount is needed.

**Superseded by [schema 15](#schema-15-travel-12-schedule-inputs-and-usd-validation):** the saved visibility is a show or hide choice that date changes keep, and new destinations start shown. The dates separately decide whether the section can appear.

**Superseded by [schema 21](#schema-21-shared-destinations-tra-105):** leaving a trip, or the trip being deleted, no longer deletes a destination, so its churches and photos stay. Only deleting a destination that no trip visits (TRA-106) removes them.

### Schema 15: Travel 1.2 schedule inputs and USD validation
Rehearse the upgrade against a copy of production data, including galleries, weather, churches, routes, and all budget source modes. On October 29, 2026, schema 15 was rehearsed against a server-side copy of the verified schema 14 production backup. All nine tables retained their rows and existing fields (original dates retained in legacy columns), and integrity and foreign-key checks passed. Both existing trips had incomplete schedules requiring review; no dates were guessed. Production data stayed on the server.

Schema 15 adds trip startDate, destination nights, and preserved legacy arrival/departure columns. Only consistent complete chains supply a trip start; individually valid non-conflicting date pairs can supply nights. Conflicting or incomplete chains remain visibly incomplete until reviewed. Effective dates are recalculated from the new inputs. Original dates remain stored separately, stay notes are never parsed, and replay preserves subsequent edits. Existing Church visibility choices remain saved, including hidden sections; date eligibility now controls whether a section can appear.

**Superseded by [schema 21](#schema-21-shared-destinations-tra-105):** nights, calculated dates and preserved original dates belong to each trip's stop at a destination.

All currencies must be USD. Startup checks stored currency fields inside the migration transaction and aborts on any unexpected non-USD value without conversion or relabeling. Investigate against the backup and resolve the source information deliberately before deploying; do not bulk relabel amounts. Existing USD cents are unchanged. General hotel rates multiply nights; daily food and miscellaneous use nights with a one-day minimum for zero-night stops. Selected hotel prices and fixed amounts remain whole-stay costs.

### Schema 16: Travel 1.3 idea order and Must do
Rehearse against a copy of the current database before deployment. Schema 16 adds candidate position and Must do fields. Each destination/category list starts in its previous alphabetical order (case-insensitive name, then ID); existing ideas start unmarked. Initialization runs only when each column is first added, so migration replay preserves later changes. New ideas append to their list; priority and ordering never change prices, inclusion, budget methods, galleries, research links, routes, or other trip data.

On November 1, 2026, the upgrade was rehearsed against a copy of the verified schema 15 production backup. All nine tables retained their rows and original values, initial alphabetical ordering was preserved, and replay retained subsequent order and Must do edits. Integrity and foreign-key checks passed. The verified backup is retained on the server and, with explicit approval, in the ignored local backups folder. On November 2, the live schema 16 database passed integrity and foreign-key checks, and all three idea pages rendered saved ordering, applicable Must do flags, and Add actions below the list.

The same SQLite database and online backups preserve both fields.

**Superseded by [schema 51](#schema-51-must-do-for-hotels-tra-181):** hotels can be Must do too.

### Schemas 17–18: Travel 1.4 destination galleries and entry requirements
Rehearse against a copy of the current database before deployment. Schema 17 replaces the single destination-image table with an ordered gallery table. Each old photo retains its bytes and version and becomes its destination's primary photo at position zero. The table-shape check makes replay preserve later photo additions, ordering, and primary choices. Individual photo IDs and the legacy primary-photo route both enforce destination ownership and requested versions.

Schema 18 creates a destination-owned entry-requirements table. Existing destinations start without a record. Manual research, sources, and last checked dates are included in the same SQLite backup; destination and trip deletion cascade to these records. Replaying this migration preserves existing records. Neither migration changes budgets, schedules, routes, candidate/church galleries, or other trip information.

**Superseded by [schema 21](#schema-21-shared-destinations-tra-105):** entry requirements stay with their destination when it leaves a trip or its trip is deleted.

Next.js and its ESLint configuration are pinned to 16.4.5 for this implementation. Explicit output tracing includes Sharp's platform libraries from pnpm's package layout, including the DLLs needed by local Windows standalone previews. The production rehearsal, deployment and release verification were completed on November 4, 2026; see [Travel 1.4 release validation](travel-1.4-validation.md).

### Schema 19: Google Sign In accounts and sessions
Google Sign In upgrades the database to schema 19 with two tables. `accounts` holds each authorized email, the stable Google account identifier bound at that person's first sign-in, their Google display name, and when the email was authorized. `sessions` holds a SHA-256 hash of each browser's session token, its account and its expiry, never the token itself. Trips and all other data are unchanged. Both tables are included in the same online backups, and replaying the migration keeps existing authorizations, bindings and sessions. The startup authorization of `TRAVEL_OWNER_EMAIL` is the only change at upgrade.

Restoring a backup from before this schema also loses authorizations. **A build from before Google Sign In has no sign-in at all: anyone with the URL could again view and edit every trip.** If such a rollback is unavoidable, keep the app stopped until access is otherwise restricted.

### Schema 20: trip ownership and sharing (TRA-104)
Trip sharing upgrades the database to schema 20 in the startup transaction. `trips` gains an `ownerId` referencing `accounts`, and triggers refuse any trip without an owner, because SQLite can't add a required column that references another table. Every existing trip is assigned to the account of `TRAVEL_OWNER_EMAIL`, which startup authorizes first; who signed in first plays no part. A new `trip_shares` table holds one row per trip and account it is shared with, keyed by both, so an email can't be invited twice. Deleting a trip removes its shares. Removing a share deletes only that row: the account stays authorized and the trip is unchanged. Both tables are in the same online backups. A replay finds every trip owned and changes nothing, even if `TRAVEL_OWNER_EMAIL` has changed since.

**Rehearsal, November 10, 2026.** In an isolated environment, the schema 19 build from `main` wrote a production-like database: 2 trips, 3 destinations, 5 connections, 9 ideas, 3 churches, 18 photos, entry requirements, At home items, and the owner's bound account and session. `scripts/backup.mjs` backed it up, and the backup matched the live file. The TRA-104 build then upgraded the live file: every existing table kept its row count, the full snapshot and every photo's bytes and version were unchanged, home budgets were unchanged, every trip belonged to the designated owner, the owner stayed signed in, and `integrity_check` and `foreign_key_check` passed. Replaying the upgrade changed nothing. The schema 19 build refused the upgraded file without modifying it, and after the stopped-app restore of the backup it opened the schema 19 data unchanged, with the owner's session. A rehearsal against a copy of the verified production backup is still required before deployment, as for earlier schemas.

Restoring the pre-upgrade backup loses ownership, shares, accounts authorized by sharing, and every later edit. **Never lower `user_version` to run an older build on a schema 20 database: schema 19 builds have no trip isolation, so every account a trip was shared with could see and change every trip.**

### Schema 21: shared destinations (TRA-105)
Shared destinations upgrade the database to schema 21 in the startup transaction. A destination no longer belongs to one trip: it has an owner (`ownerId`, referencing `accounts`) and a `cityKey`, its saved city name with letter case, extra spaces and Unicode form made uniform, and a unique index allows one destination per owner and city. A new `trip_stops` table holds each trip's visits: the trip, the destination, the position, stay notes, nights, calculated dates and preserved original dates. Travel connections in `legs` now join stops. Triggers refuse a stop at a destination its trip's owner doesn't own, and a destination can't be deleted while a stop visits it. Deleting a trip deletes its stops, connections, shares and At home items, never its destinations; ideas, photos, churches and entry requirements stay with their destination.

Each existing destination becomes a stop with the same ID, so its connections, order, stay notes, nights, dates and page links keep working. Destinations with the same owner, the trip's owner, and the same city key are combined into the one from the oldest trip (by creation time, then position), which keeps its ID and city text:
- Every idea, photo, church and note is kept. Ideas and photos continue in trip order, and the first main photo stays main.
- Each amount and its currency, budgeting method and Church visibility is kept when the destinations agree or only one set it. One they set differently is cleared: the amount is removed, the method returns to itemized, and Church is shown.
- In each idea list, selections (included ideas and the chosen hotel) are kept when only one of the destinations had any, and cleared when more than one did. Must do markers are kept.
- The first typical weather recorded and the first entry requirements with content are kept. Any other weather or entry requirements are added to the notes as text, naming the trip they were recorded in.

Rebuilding tables that others refer to requires SQLite's foreign keys to be off, which is only possible outside a transaction, so startup now turns them off for upgrades and back on after committing. Before committing any upgrade it runs `foreign_key_check`; if a saved item would be left without its trip or destination, startup fails with "This upgrade would leave saved items without the trip or destination they belong to." and nothing changes. A replay finds destinations already shared and changes nothing. The new tables and columns are in the same online backups.

**Rehearsal, November 11, 2026.** In an isolated environment, the schema 20 build from `main` wrote a database with 4 trips for 2 accounts, 9 destinations with 7 distinct owner and city pairs (including one city twice in a trip, one city in two accounts' trips, and `Paris, Texas` beside `Paris, France`), 13 connections, 5 ideas, 2 churches, 5 photos and 2 entry requirements records. `scripts/backup.mjs` backed it up, and the TRA-105 build upgraded the live file: 7 destinations and 9 stops, every connection, idea and church kept, every photo's bytes and version unchanged, 1 entry requirements record with the other's text in the notes, and `integrity_check` and `foreign_key_check` clean. Replaying the upgrade changed nothing. The schema 20 build refused the upgraded file without modifying it, and opened a copy of the backup with its 9 destinations. A rehearsal against a copy of the verified production backup is still required before deployment, as for earlier schemas.

Restoring the pre-upgrade backup separates the destinations again and loses every later edit; values cleared when destinations were combined can only be recovered from that backup. Schema 20 builds expect every destination to belong to one trip and can't read shared destinations.

### Schema 22: destination health and safety (TRA-14)
Health and safety research upgrades the database to schema 22 in the startup transaction with a `destination_health_safety` table that follows `destination_entry_requirements`: at most one record per destination, keyed by its ID, holding the manually recorded advisories, health precautions, local safety guidance, emergency contacts, source links and last checked date as JSON. Existing destinations start without a record, and nothing else changes. Deleting a destination deletes its record; removing a destination from a trip or deleting a trip keeps it. The table is in the same online backups, and a replay keeps saved records.

Restoring the pre-upgrade backup to run a schema 21 build again loses every health and safety record.

### Schema 23: trip tags (TRA-17)
Trip tags upgrade the database to schema 23 in the startup transaction with a `trip_tags` table: one row per trip and tag, keyed by the trip's ID and the tag's `tagKey` (its name with letter case, extra spaces and Unicode form made uniform), holding the name as shown. A tag has no row of its own; it exists while a trip has it. Existing trips start without tags, and nothing else changes. Deleting a trip deletes its tags, and other trips keep theirs. The table is in the same online backups, and a replay keeps saved tags.

Restoring the pre-upgrade backup to run a schema 22 build again loses every tag.

### Schema 24: ChatGPT and Claude connections and proposals (TRA-115)
The ChatGPT and Claude integration upgrades the database to schema 24 in the startup transaction with four tables of its own, changing no trip. `ai_clients` holds each registration and the callbacks it named; `ai_authorization_codes` a hash of each consent's one-use code, with its client, callback and PKCE challenge; `ai_connections` each allowed connection's assistant, times, and hashes of its current access and refresh tokens; and `ai_proposals` each proposal's summary, its changes as validated, its preview, the rows each change makes, its expiry and its decision. Triggers refuse any change to a proposal once it is made, and a second decision. Revoking a connection deletes it with its proposals. The tables are in the same online backups, which therefore hold hashes of live tokens, as they do of sessions. A replay keeps every row.

Restoring the pre-upgrade backup to run a schema 23 build again loses every connection and proposal, and that build has no MCP endpoint, so ChatGPT and Claude must connect again after a later upgrade.

### Schema 25: photos proposed by ChatGPT and Claude (TRA-122)
Photo changes through ChatGPT and Claude upgrade the database to schema 25 in the startup transaction with one more table of the integration's own, changing no trip or photo. `ai_proposal_photos` holds each photo a proposal adds, as Travel downloaded and prepared it, keyed by the proposal and the photo's ID; the proposal's changes name the photo by that ID alone. A trigger refuses any change to a proposal's photos once it is made. Approving a proposal saves its photos in their galleries; deciding it, or the next proposal or decision after it expires, deletes its rows, and revoking its connection deletes them with it. The table is in the same online backups, and a replay keeps every row.

Restoring the pre-upgrade backup to run a schema 24 build again loses every proposal and photo saved since the backup, and that build can't propose photo changes.

### Schema 26: cities chosen from suggestions (TRA-76)
Keeping custom city text intact upgrades the database to schema 26 in the startup transaction, adding `cityFromSuggestion` to `destinations`: 1 when the destination's city is the label of a city suggestion chosen for it, the only city shown shorter, and 0 for any other text. No saved city is known to have come from a suggestion, so every existing destination starts at 0 and shows its full saved city until its city is chosen from a suggestion again in its editor. Nothing else changes. The column is in the same online backups, and a replay keeps saved records.

Restoring the pre-upgrade backup to run a schema 25 build again loses these records, and that build again shortens custom text that looks like a city, region and country, such as `Tokyo, Kyoto, Japan`.

**Superseded:** [schema 27](#schema-27-older-cities-chosen-from-suggestions-tra-129) records each existing city in a suggestion's shape.

### Schema 27: older cities chosen from suggestions (TRA-129)
Showing older cities chosen from suggestions shorter again upgrades the database to schema 27 in the startup transaction, changing only `destinations.cityFromSuggestion`. Schema 26 started every existing destination at 0, so a city chosen from a suggestion before then showed in full. Schema 27 sets it to 1, once, for each destination at 0 whose city has a suggestion's shape: three parts ending in a country's full name, such as `Vienna, State of Vienna, Austria`. Text typed in that shape is recorded too, including any typed at schema 26, such as `Tokyo, Kyoto, Japan`; a country code is not a full name, so `Chicago, Cook County, IL` stays as typed. It runs when upgrading a schema 26 database, or one that schema 26 starts recording in the same upgrade. Nothing else changes, and a replay keeps saved records.

Restoring the pre-upgrade backup to run a schema 26 build again shows those cities in full again.

### Schema 28: restaurant types (TRA-36)
Restaurant types upgrade the database to schema 28 in the startup transaction, adding `restaurantTypesJson` to `candidates`: a restaurant's types as a JSON list, in the order Travel lists them, from `breakfast`, `lunch`, `dinner`, `snack` and `drinks`. Every existing idea starts with `[]`, no types, and a check constraint keeps hotels and activities at `[]`. Nothing else changes. The column is in the same online backups, and a replay keeps saved types.

Restoring the pre-upgrade backup to run a schema 27 build again loses every restaurant's types.

### Schema 29: miscellaneous spending in transit (TRA-26)
Miscellaneous spending in transit upgrades the database to schema 29 in the startup transaction, adding `miscCents` to `legs`: a travel connection's miscellaneous spending on the way, such as airport meals and layover purchases, in USD cents for the whole party, or NULL when not estimated. A check constraint keeps it between 0 and $100,000,000, as it does each connection's `priceCents`. Every existing connection starts at NULL, so no trip's estimate changes. Nothing else changes. The column is in the same online backups, and a replay keeps saved amounts.

Restoring the pre-upgrade backup to run a schema 28 build again loses every connection's miscellaneous spending.

### Schema 30: destination photo focal points (TRA-53)
Adjustable destination photo crops upgrade the database to schema 30 in the startup transaction, adding `focusX` and `focusY` to `destination_images`: the point of each photo, as percentages of its width and height from its top left corner, that stays in view where it is cropped to fit, at the same place in the frame. Check constraints keep each between 0 and 100. Every existing photo starts at 50 and 50, centered, as galleries have always shown it, so no photo looks different until its crop is adjusted. Photo files, versions, order and primary photos are unchanged, and idea and church photos have no focal point. The columns are in the same online backups, and a replay keeps saved focal points.

Restoring the pre-upgrade backup to run a schema 29 build again shows every destination photo centered and loses every adjusted crop.

### Schema 31: destination taglines (TRA-125)
Destination taglines upgrade the database to schema 31 in the startup transaction, adding `tagline` to `destinations`: the line a destination's page shows in capitals above its name, saved as typed, up to 120 characters, which the store checks. Every existing destination starts with an empty tagline, which shows the default A PLACE WORTH KNOWING, so no page looks different until a tagline is entered. Nothing else changes. The column is in the same online backups, and a replay keeps saved taglines.

Restoring the pre-upgrade backup to run a schema 30 build again shows A PLACE WORTH KNOWING on every destination's page and loses every tagline.

### Schema 32: photo thumbnails (TRA-89)
Small photo thumbnails upgrade the database to schema 32 in the startup transaction, adding `thumbnail` to `destination_images`, `candidate_images`, `church_images` and `ai_proposal_photos`: each photo's thumbnail, the whole photo as WebP scaled down only as far as it still covers 480 × 320, which gallery thumbnails and editor previews show. Photos saved from now on are saved with theirs. The upgrade can't decode images, so every existing photo starts with NULL and keeps it: its thumbnail route makes one from the photo for each request, which browsers then keep, and saves nothing. A photo ChatGPT or Claude proposed before the upgrade has none either, so approving its proposal fails, saying to ask the assistant to propose the photos again; such a proposal expires within a day anyway. Photo bytes, versions, order, primary photos and focal points are unchanged, and nothing else changes. The columns are in the same online backups, and a replay keeps saved thumbnails.

Restoring the pre-upgrade backup to run a schema 31 build again loses every thumbnail, and that build's galleries download full photos again.

### Schema 33: trip order (TRA-16)
Arranging trips upgrades the database to schema 33 in the startup transaction with a `trip_order` table: one row per account and trip, keyed by both, holding the trip's position in that account's list on All trips, from 0. The upgrade gives every account a row for each trip it owns or was shared, numbered in the order All trips showed until then, newest trip first, so no list changes. A trip created or shared with an account afterwards has no row until the account next moves a trip, and shows after the trips that have one, in the order the account got them. Ending a share deletes that account's row for the trip, and deleting a trip deletes every row for it. Trips and sharing are unchanged. The table is in the same online backups, and a replay keeps saved orders.

Restoring the pre-upgrade backup to run a schema 32 build again shows every list newest trip first and loses every order people chose.

### Schema 34: trip headline images (TRA-133)
Trip headline images upgrade the database to schema 34 in the startup transaction with a `trip_images` table: at most one row per trip, keyed by its ID, holding the image as WebP, prepared as uploads are, its version, which its address names, and its two crops: `cardFocusX`, `cardFocusY` and `cardZoom` for the top of the trip's card on All trips, and `bannerFocusX`, `bannerFocusY` and `bannerZoom` for the banner on its page. Check constraints keep each focal point between 0 and 100, the percentages of the image's width and height from its top left corner, and each zoom between 1 and 3. The image has no thumbnail. Every existing trip starts without an image, so no card or page looks different, and nothing else changes. Deleting a trip deletes its image. The table is in the same online backups, and a replay keeps saved images.

Restoring the pre-upgrade backup to run a schema 33 build again loses every headline image, and that build shows no trip images.

### Schema 35: trip taglines (TRA-134)
Trip taglines upgrade the database to schema 35 in the startup transaction, adding `tagline` to `trips`: the line a trip's page shows in capitals above its name, saved as typed, up to 120 characters, which the store checks. Every existing trip starts with an empty tagline, which shows the default AN ADVENTURE IN THE MAKING, so no page looks different until a tagline is entered. Nothing else changes. The column is in the same online backups, and a replay keeps saved taglines.

Restoring the pre-upgrade backup to run a schema 34 build again shows AN ADVENTURE IN THE MAKING on every trip's page and loses every trip tagline.

### Schema 36: monthly climate averages (TRA-135)
Monthly climate averages upgrade the database to schema 36 in the startup transaction with a `destination_climate` table that follows `destination_health_safety`: at most one record per destination, keyed by its ID, holding every month's average daily high and low in °F and average total precipitation in inches, with their source and first and last reference years, as JSON. Existing destinations start without a record, and their typical weather, including any placeholder recorded in it, is unchanged, as is everything else. Deleting a destination deletes its record; removing a destination from a trip or deleting a trip keeps it. The table is in the same online backups, and a replay keeps saved records.

Restoring the pre-upgrade backup to run a schema 35 build again loses every monthly climate record, and that build shows no monthly averages.

### Schema 37: what each idea is (TRA-138)
What each idea is upgrades the database to schema 37 in the startup transaction, adding `description` to `candidates`: what a hotel, activity or restaurant idea is, in a few words, shown below its name on its cards, saved as typed, up to 120 characters, which the store checks. Every existing idea starts with an empty one, which shows nothing, so no card looks different until one is entered. Nothing else changes. The column is in the same online backups, and a replay keeps saved descriptions.

Restoring the pre-upgrade backup to run a schema 36 build again loses what every idea is, and that build shows nothing below idea names.

### Schema 38: place coordinates (TRA-150)
Place coordinates upgrade the database to schema 38 in the startup transaction, adding `latitude`, `longitude`, `coordinatesAccuracy` and `coordinatesReview` to `candidates` and `churches`: a hotel's, activity's, restaurant's or church's coordinates, which its destination's map shows it at without a lookup, whether they are `exact` or `approximate`, and whether they wait for review because its address changed after they were saved. The database's checks keep every place with all four or none (`coordinatesReview` 0 without coordinates), latitude from −90 to 90 and longitude from −180 to 180, as the store does. Every existing place starts without coordinates, so every map looks as it did and looks places up as before. Nothing else changes. The columns are in the same online backups, and a replay keeps saved coordinates.

Restoring the pre-upgrade backup to run a schema 37 build again loses every place's coordinates, and that build's maps look every place up again.

### Schema 39: layover plans (TRA-45)
Layover plans upgrade the database to schema 39 in the startup transaction with a `layover_plans` table: at most one plan per layover in a travel connection's itinerary, keyed by the connection's ID, `legId`, which refers to `legs` and is deleted with it, and the layover's ID in the connection's `itineraryJson`. Each row holds the airport's IANA time zone, both flights' scheduled local times, the traveler's estimates of airport time and of the travel back to the airport in minutes, which the database keeps from 0 to 1440, and the plan's activities as JSON. Every connection starts without plans, so no trip, budget or connection changes. Nothing else changes. The table is in the same online backups, and a replay keeps saved plans.

Restoring the pre-upgrade backup to run a schema 38 build again loses every layover plan, and that build shows none.

### Schema 40: large photo versions (TRA-154)
Large photo versions upgrade the database to schema 40 in the startup transaction, adding `large`, `photoWidth` and `largeWidth` to `destination_images`, `candidate_images`, `church_images`, `trip_images` and `ai_proposal_photos`: a photo's large version, the whole photo as WebP scaled down only as far as it fits 2560 × 1920, with the widths of the photo and the large version in pixels, which pages give browsers to choose between them. Photos and headline images saved from now on keep one when their upload is larger than the photo. A check constraint keeps all three set, the large version the wider, or none. Travel keeps no original upload, so every existing photo, headline image and waiting proposal photo starts with none and shows as before; approving a proposal made before the upgrade saves its photos without one. Photo bytes, thumbnails, versions, order, primary photos, focal points and crops are unchanged, and nothing else changes. The database grows by each new large version, typically 0.5 to 1.5 MB per photo. The columns are in the same online backups, and a replay keeps saved large versions.

Restoring the pre-upgrade backup to run a schema 39 build again loses every large version, and that build shows every photo at its saved size, as before.

### Schema 41: airline and flight number (TRA-147)
Airline and flight number upgrade the database to schema 41 in the startup transaction, adding `airline` and `flightNumber` to `legs`: a travel connection's airline and flight number, saved as typed, up to 120 characters each, which the store checks. Trip pages show them only while the connection's transportation names an airplane, and keep them saved when it doesn't. Every existing connection starts with both empty, so no trip looks different until they are entered. Nothing else changes. The columns are in the same online backups, and a replay keeps saved airlines and flight numbers.

Restoring the pre-upgrade backup to run a schema 40 build again loses every airline and flight number, and that build shows none.

### Schema 42: trip focus (TRA-168)
Trip focus upgrades the database to schema 42 in the startup transaction, adding `focus` to `trips`: what a trip is mostly about, saved as typed, up to 120 characters, which the store checks, and shown after Focus: on the trip's card on All trips. Every existing trip starts with an empty focus, which shows no Focus line, so no card looks different until one is entered. Nothing else changes, taglines included. The column is in the same online backups, and a replay keeps each saved focus.

Restoring the pre-upgrade backup to run a schema 41 build again loses every trip's focus, and that build's cards show none.

### Schema 43: estimated time for activities (TRA-170)
Estimated time for activities upgrades the database to schema 43 in the startup transaction, adding `estimatedMinutes` to `candidates`: about how long an activity takes, in whole minutes, which the store checks are a whole number from 1 with no maximum but the largest JavaScript holds exactly, shown in hours and minutes in the activity's details and on its card on the Activities page. A `CHECK` keeps it empty or 1 or more, and empty for every hotel and restaurant. Every existing activity starts without one, which shows nothing, so nothing looks different until one is entered, and a time already written in what an activity is or its notes stays there. Nothing else changes. The column is in the same online backups, and a replay keeps each saved estimate.

Restoring the pre-upgrade backup to run a schema 42 build again loses every activity's estimated time, and that build shows none.

### Schema 44: U.S. travel advisory level (TRA-171)
The U.S. travel advisory level upgrades the database to schema 44 in the startup transaction, adding `usAdvisoryLevel` to each record's JSON in `destination_health_safety`: the U.S. State Department's travel advisory level someone chose, 1 to 4, or null for none, which the store checks every record gives. Every existing record gets null, appended with SQLite's `json_set`, so no destination shows a level until someone chooses one, and its research, including the advisory level typed in `advisoryLevel`, is unchanged. Destinations without a record still have none, and nothing else changes. The records are in the same online backups, and a replay keeps each saved level.

Restoring the pre-upgrade backup to run a schema 43 build again loses every U.S. travel advisory level, and that build shows none.

### Schema 45: non-emergency medical providers (TRA-172)
Non-emergency medical care upgrades the database to schema 45 in the startup transaction, adding `medicalProviders` to each record's JSON in `destination_health_safety`: the doctors, clinics and outpatient facilities people recorded for the destination, as a list the store checks every record gives. Every existing record gets an empty list, appended with SQLite's `json_set`, so no destination shows a provider until someone adds one, and its research, emergency contacts, U.S. travel advisory level, sources and last checked date are unchanged. Destinations without a record still have none, and nothing else changes. The records are in the same online backups, and a replay keeps each saved provider.

Restoring the pre-upgrade backup to run a schema 44 build again loses every medical provider, and that build shows none.

### Schema 46: trip entry and visa fees (TRA-159)
Entry and visa fees upgrade the database to schema 46 in the startup transaction, adding `entryVisaFeesCents` to `trips`: a trip's entry and visa fees, one optional estimate in USD cents for the whole party and every destination, or NULL when not set. A check constraint keeps it between 0 and $100,000,000, as it does every price. Every existing trip starts at NULL, which adds no cost and is not a missing estimate, so no trip's estimate, total or completeness changes. Nothing else changes. The column is in the same online backups, and a replay keeps saved amounts.

Restoring the pre-upgrade backup to run a schema 45 build again loses every trip's entry and visa fees, and that build's estimates leave them out.

### Schema 47: local emergency number (TRA-173)
The local emergency number upgrades the database to schema 47 in the startup transaction, adding `emergencyNumber` to each record's JSON in `destination_health_safety`: the destination's primary emergency number with its source's address and the date it was verified, or null while none is verified, which the store checks every record gives. Every existing record gets null, appended with SQLite's `json_set`, so every destination says its emergency number is not verified until someone enters one with its source, and its research, emergency contacts included, is unchanged: no number is taken from an emergency contact. Destinations without a record still have none, and nothing else changes. The records are in the same online backups, and a replay keeps each saved number.

Restoring the pre-upgrade backup to run a schema 46 build again loses every local emergency number, and that build shows none.

### Schema 48: packing lists (TRA-18)
Packing lists upgrade the database to schema 48 in the startup transaction with a `packing_items` table: each trip's packing list, one for everyone who can open the trip, one row per item, keyed by its ID, with its trip, which refers to `trips` and is deleted with it, its name, its category, its quantity for the whole party and whether it is packed. Check constraints keep the category to `clothing`, `toiletries`, `electronics`, `documents`, `health-safety`, `activity-gear` and `other`, the quantity from 1 to 9999 and packed 0 or 1, as the store does. Every existing trip starts without items, so no trip changes, and nothing else changes. Recommendations are worked out when someone asks for them and are never saved; only the items people choose are. The table is in the same online backups, and a replay keeps saved items.

Restoring the pre-upgrade backup to run a schema 47 build again loses every packing list, and that build shows none.

### Schema 49: likes (TRA-31)
Likes upgrade the database to schema 49 in the startup transaction with four tables, `trip_likes`, `destination_likes`, `candidate_likes` and `church_likes`: one row for each account that likes a trip, destination, hotel, activity or restaurant (`candidate_likes`), or church, keyed by the item and the account, so each account likes an item at most once. Each row refers to its item and its account and is deleted with either, so deleting a trip, destination, idea or church deletes its likes, as deleting a destination deletes its ideas and churches and their likes. Nothing refers to a like. Every existing item starts with none, so nothing looks different, and nothing else changes. The tables are in the same online backups, and a replay keeps saved likes.

Restoring the pre-upgrade backup to run a schema 48 build again loses every like, and that build shows none.

### Schema 50: best time to go (TRA-178)
A trip's Best time to go upgrades the database to schema 50 in the startup transaction, adding three columns to `trips`: `bestTimeMonthsJson`, the calendar months recommended for taking the whole trip as a JSON list of their full names in calendar order, `bestTimeReasons`, why, and `bestTimeAvoid`, the times to avoid, each up to 4,000 characters, which the store checks. Every existing trip starts with no months and empty notes, so no trip's page looks different until someone adds them, and no trip shows under a month filter on All trips. Nothing else changes: saving it never changes a trip's dates, stays, travel or budget. The columns are in the same online backups, and a replay keeps each saved best time to go.

Restoring the pre-upgrade backup to run a schema 49 build again loses every trip's best time to go, and that build shows none.

### Schema 51: Must do for hotels (TRA-181)
Must do for hotels upgrades the database to schema 51 in the startup transaction, changing only the check on `candidates.mustDo`, which since [schema 16](#schema-16-travel-13-idea-order-and-must-do) kept every hotel at 0. SQLite can't change a column's check, so the upgrade renames the column, adds `mustDo` again at the end of the table, `INTEGER NOT NULL DEFAULT 0` with a check for 0 or 1 alone, copies every saved value into it and drops the old column. Every activity and restaurant keeps its Must do and every hotel starts at 0, unmarked, so nothing looks different until someone marks a hotel. Ideas' other columns and values, their order, photos, links, coordinates and likes, the table's indexes and the rows that refer to ideas are unchanged. As the column's place in the table moved, a ChatGPT or Claude proposal made before the upgrade that adds or deletes an idea, or changes ideas, can fail to approve, saying Travel has changed since it was proposed; such a proposal expires within a day anyway. The column is in the same online backups, and a replay swaps it again, keeping every saved value.

Restoring the pre-upgrade backup to run a schema 50 build again loses every hotel's Must do, and that build shows Must do for activities and restaurants only.

### Schema 52: nights spent traveling (TRA-185)
Nights spent traveling upgrade the database to schema 52 in the startup transaction, adding `travelNights` to `legs`: how many nights a travel connection spends on the way, such as 1 for an overnight flight, `INTEGER NOT NULL DEFAULT 0` with a check from 0 to 3,652,058, as the store checks. Each moves its trip's later arrival and departure dates and end date a day later, which the store saves in `trip_stops` as it does for nights. Every existing connection starts at 0, so no trip's dates, end date or estimate changes. Each trip's calendar is worked out from saved data when its page opens, and nothing is stored for it. Nothing else changes. The column is in the same online backups, and a replay keeps saved nights spent traveling.

Restoring the pre-upgrade backup to run a schema 51 build again loses every connection's nights spent traveling, and that build's dates and its trip pages, which have no calendar, leave them out.

### Schema 53: miles required (TRA-186)
Miles required upgrade the database to schema 53 in the startup transaction, adding `milesRequired` to `legs`: a flight's estimated airline miles for the whole party, nullable `INTEGER` with a check from 0 to 9,007,199,254,740,991, the largest whole number the store checks exactly, and NULL while unknown. Trip pages show them only while the connection's transportation names an airplane, and keep them saved when it doesn't. They are never money: no price, budget or estimate reads them. Every existing connection starts with NULL, so no trip looks different and no estimate changes. Nothing else changes. The column is in the same online backups, and a replay keeps saved miles.

Restoring the pre-upgrade backup to run a schema 52 build again loses every connection's miles required, and that build shows none.

## Feedback and release notes
Configure server-only JIRA_URL (HTTPS Jira base URL), JIRA_EMAIL, and JIRA_API_TOKEN with permission to create Tasks in TRA. Use the host's secret configuration; never put credentials in source, image layers, client variables, or logs. Preserve the browser Host and Origin headers through the proxy; the feedback endpoint compares them and ignores forwarded-host claims. Its limits count per signed-in account. A failed send logs one line saying why, such as a missing setting's name, an invalid JIRA_URL, or Jira's HTTP status (401 for wrong credentials, 403 for missing permission), never the settings' values.

Feedback creates backlog Tasks with label user-feedback, message and page/browser context. Verify one explicitly authorized production submission after deployment and remove any temporary test task as appropriate. Local development and automated tests use the loopback stand-in only. Upstream timeout is 10 seconds, with no automatic retry; an uncertain response can mean the issue was created even though the user sees an error. One-use tokens prevent token replay, while a deliberate retry starts a new attempt.

Abuse guards are in-memory for the single web process: 10 sends per account per hour, 5 globally per minute, and 30 globally per hour; token issuance is limited separately. Tokens expire after 15 minutes and must mature for one second. Limits reset at process restart and are not a substitute for shared limits if the deployment model changes.

At release close, add only actually shipped changes and their actual release date to src/lib/change-log.ts. Version ordering drives the browser-local unread dot; no account or database migration is involved.

## References
- [Dokku persistent storage](https://dokku.com/docs/advanced-usage/persistent-storage/)
- [Node SQLite backup API](https://nodejs.org/docs/latest-v24.x/api/sqlite.html)
