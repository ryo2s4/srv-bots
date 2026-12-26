# SRV — Discord control bot for srv-agent

SRV is an owner-only Discord bot that controls `srv-agent` on `srv` from your
phone (or any Discord client, including push notifications for replies).
It runs on the server and talks to `srv-agent` over loopback
(`http://127.0.0.1:8787`), so no admin port, VPN, or DNS change is required.

## Commands

All commands are ephemeral (only you can see them) and restricted at runtime to
`OWNER_IDS`; DMs are rejected. Commands register globally by default so the
owner can use SRV in any server it is invited to. Set `GUILD_ID` if you want
commands registered only in, and restricted to, one private server.

| Command | What it does |
| --- | --- |
| `/status` | Host CPU, load, memory, disk, hottest temp, uptime, and bot states. Refresh button updates in place. |
| `/mc` | Server overview / picker, or one server's card with players, version, port, public address, memory, backups. Buttons: Start, Stop (confirm), Restart (confirm), Refresh, Console, Logs. |
| `/console server:<name>` | Opens a modal to send one console command to a running server and shows the captured output. |
| `/backup server:<name> action:list\|create\|restore [file] [note]` | Lists backups, creates one, or restores a backup after an explicit confirmation (with a safety backup first). |
| `/bots action:status\|restart\|logs [bot]` | Shows bot unit states, restarts a bot after confirmation, or shows its recent logs. |
| `/control action:start\|status\|stop [minutes]` | Opens/closes a temporary Cloudflare quick tunnel to the `srv-agent` admin UI. Default 10 minutes, max 30. |

### `/control` security model

`/control` does **not** expose `127.0.0.1:8787` directly. Starting a tunnel:

1. Starts a local gate proxy bound to `127.0.0.1` on an ephemeral port.
2. Generates a random 256-bit session token and spawns:
   `cloudflared tunnel --no-autoupdate --url http://127.0.0.1:<gate-port>`
3. The gate only serves `srv-agent` to requests carrying the session cookie.
   The private link from Discord is `<quick-tunnel>/__srv_auth?t=<token>`;
   opening it sets an `HttpOnly; Secure; SameSite=Lax` cookie and redirects to `/`.
4. HTTP (including SSE and uploads) and WebSocket log streams are proxied to
   `127.0.0.1:8787` with the gate cookie stripped.
5. The gate, `cloudflared` child, and all sockets are closed on expiry, on
   `/control action:stop`, on the Close tunnel button, or on bot shutdown.

The reply is ephemeral and the session token is never logged. Anyone who gets
the link before expiry can control the server, so keep it private. Only one
tunnel can exist at a time.

## Setup on `srv` (one time)

1. In the Discord Developer Portal, create an application named **SRV**, add a
   bot, reset/copy its token. No privileged intents are required or used
   (only `Guilds`).
2. Note your Discord user ID and the Application/client ID. Optionally set
   `GUILD_ID` to restrict SRV to a single private server; leave it empty for
   global commands and owner-only access in any server.
3. Install the bot source and config on `srv`:

   ```sh
   # Manual bootstrap before the updated srv-agent (which includes `srv` in its
   # deploy list) is live. Afterwards UI PULL syncs ~/bots/srv automatically.
   # Note: ~/src/srv-bots talks to GitHub with the dedicated deploy key.
   export GIT_SSH_COMMAND="ssh -i $HOME/.ssh/srv_bots_deploy -o IdentitiesOnly=yes -o BatchMode=yes"
   git -C ~/src/srv-bots pull --ff-only
   mkdir -p ~/bots/srv
   git -C ~/src/srv-bots archive HEAD srv | tar -x -C ~/bots
   cp ~/bots/srv/.env.example ~/bots/srv/.env   # then fill in values
   chmod 600 ~/bots/srv/.env
   cd ~/bots/srv && npm install --ignore-scripts --no-audit --no-fund
   systemctl --user enable --now discord-bot@srv.service
   ```

4. Invite the app to any server where you want to use it with scopes
   `bot applications.commands` and minimal permissions **Send Messages + Embed
   Links** (18432). SRV logs an invite URL on startup when it is not in any
   server yet (global mode) or not yet in `GUILD_ID` (guild mode). Global
   command updates can take up to an hour for Discord to propagate. Commands
   retry registration every 60s on error.

### `.env`

```dotenv
DISCORD_TOKEN=...
CLIENT_ID=...
# Optional: restrict to one server. Leave empty for global commands.
GUILD_ID=
OWNER_IDS=...            # comma-separated Discord user IDs
SRV_AGENT_URL=http://127.0.0.1:8787
CLOUDFLARED_BIN=/home/ryo2s/.local/bin/cloudflared
CONTROL_DEFAULT_MINUTES=10
```

`.env` is gitignored and must stay mode `0600`. Runtime state is in memory
only (confirmations expire after 2 minutes; tunnels after their timer).

## Build / deploy / test

```sh
cd srv
npm install --ignore-scripts --no-audit --no-fund
npm test
```

`discord-bot@.service` runs `/usr/bin/node src/index.js` with working directory
`~/bots/srv`. `srv-agent`'s PULL pipeline archives the tracked bot files,
preserves `.env`/`node_modules`/runtime data, installs dependencies if
`package.json`/`package-lock.json` changed, restarts all bots, and rolls back on
failure.

Logs:

```sh
journalctl --user -u discord-bot@srv -f
```

## Security notes

- Every command, button, select menu, modal, and autocomplete checks
  `OWNER_IDS` at runtime and rejects DMs. If `GUILD_ID` is set, it also only
  works inside that guild; when empty, it works for the owner in any guild
  where SRV is a member.
- `SRV_AGENT_URL` must be a loopback URL; the bot refuses non-loopback agent
  addresses.
- Destructive actions (Minecraft stop/restart, backup restore, bot restart) use
  short-lived, one-time confirmations bound to the owner and guild.
- `/control` sessions auto-expire and are closed on shutdown. If the host is
  completely down, a bot running on it cannot notify you; `/status`/`/control`
  will simply fail until it is back.
