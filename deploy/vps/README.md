# Codey.info AI Engine — Option A VPS Units (`82.38.198.37`)

These `systemd` units run `codey-engine` (`https://ai.codey.info/engine`), `phpbb-fleet.mjs`, `visitors.mjs`, and `tavern/tick.mjs` against a single unified SQLite database at `/srv/ai/data/codey-engine/tavern.db`.

Installed together with the shared `Caddyfile` and ops scripts via:
```bash
sudo bash /srv/ai/repos/tachos/deploy/vps/scripts/install-systemd.sh
```

When ready to switch the HostArmada portal (`https://codey.info`) to the VPS backend, add this single tag to `<head>` in `portal/index.html` and `portal/crew.html`:
```html
<meta name="tavern-engine-origin" content="https://ai.codey.info">
```
