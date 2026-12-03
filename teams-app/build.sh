#!/usr/bin/env bash
# Rebuild the Teams app package.
#
#   ./build.sh                          # same tunnel, patch version bumped
#   ./build.sh <new-tunnel-host>        # tunnel changed, e.g. after a new dev tunnel
#
# Only needed when the MANIFEST changes (name, icons, commands, scopes, tunnel).
# Plain code changes need no repackaging — nodemon reloads them.
set -euo pipefail
cd "$(dirname "$0")"

NEW_HOST="${1:-}"

python3 -I - "$NEW_HOST" <<'PY'
import json, pathlib, re, sys

new_host = (sys.argv[1] or '').strip()
# accept a full URL and keep only the host
new_host = re.sub(r'^https?://', '', new_host).split('/')[0]

m = json.loads(pathlib.Path('manifest.json').read_text())

# botId always follows backend/.env, so the two can never drift apart
env = pathlib.Path('../backend/.env').read_text()
bot_id = re.search(r'^MICROSOFT_APP_ID=(.+)$', env, re.M).group(1).strip()
m['id'] = bot_id
m['bots'][0]['botId'] = bot_id

if new_host:
    m['validDomains'] = [new_host]

# Teams keeps the old package unless the version goes up
major, minor, patch = (int(x) for x in m['version'].split('.'))
m['version'] = f'{major}.{minor}.{patch + 1}'

pathlib.Path('manifest.json').write_text(json.dumps(m, indent=2) + '\n')
print(f"  version : {m['version']}")
print(f"  botId   : {bot_id[:8]}…")
print(f"  domain  : {m['validDomains'][0]}")
if new_host:
    print(f"\n  ⚠️  Dev Portal → Configure → Endpoint address सुद्धा बदला:")
    print(f"      https://{new_host}/api/teams/messages")
PY

rm -f leadforge-teams.zip
zip -q leadforge-teams.zip manifest.json color.png outline.png
echo "  ✅ $(pwd)/leadforge-teams.zip"
