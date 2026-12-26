# srv-bots

Source of the Discord bots deployed on the home server. Runtime data, `.env`
files, `node_modules/` and audio are **not** stored here — the deploy tool syncs
only the tracked files into `~/bots/<name>/` and never touches those paths.

## Layout

- `luna/` — the main bot (code only).
- `religion/` — the Quran bot (code only).
- `srv/` — SRV, the owner-only Discord control bot for `srv-agent` (code only).
  See `srv/README.md` for commands, setup, and the `/control` tunnel security model.

## Deploy

The server clones this repo to `~/src/srv-bots`. Pressing **PULL** in the control
UI (`http://localhost:8787`) pulls this repo, syncs tracked files into each bot,
restarts the bots, and rolls back automatically on failure.

Manual equivalent on the server:

```sh
GIT_SSH_COMMAND='ssh -i ~/.ssh/srv_bots_deploy -o IdentitiesOnly=yes -o BatchMode=yes' \
  git -C ~/src/srv-bots pull --ff-only
systemctl --user restart discord-bot@luna discord-bot@religion discord-bot@srv
```
- Deploy pipeline verified 15:11:26
