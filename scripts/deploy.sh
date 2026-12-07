#!/usr/bin/env bash
# Build, sync the desktop activity modules, restart Mobile, and check the served build.
# Run after every merge to main. Phones get the build on their next refresh.
set -euo pipefail
cd "$(dirname "$0")/.."
git fetch -q origin main
[ "$(git rev-parse HEAD)" = "$(git rev-parse origin/main)" ] || { echo "deploy: HEAD is not origin/main. Run: git checkout main && git pull" >&2; exit 1; }
bun run build >/dev/null
app_home=${HERDR_APP_HOME:-${XDG_CONFIG_HOME:-$HOME/.config}/herdr-app}
for mod in spaces-working t3-tabs t3-pane t3-inbox t3-agents agents-collapsible; do
  dir="$app_home/mods/$mod"
  [ -f "$dir/main.js" ] || continue
  for file in activity.js desktop-activity.js tree.js; do
    if [ "$file" = tree.js ] && [ ! -f "$dir/$file" ]; then continue; fi
    cmp -s "shared/$file" "$dir/$file" || install -m 0644 "shared/$file" "$dir/$file"
  done
done
systemctl --user restart herdr-mobile
port=$(systemctl --user show herdr-mobile -p Environment --value | grep -o 'HM_PORT=[0-9]*' | cut -d= -f2 || true)
port=${port:-$(grep -o '^HM_PORT=[0-9]*' ~/.config/herdr-mobile/env 2>/dev/null | cut -d= -f2 || true)}
port=${port:-7791}
for _ in $(seq 100); do curl -s -o /dev/null "http://127.0.0.1:$port/" && break; sleep 0.1; done
started=$(systemctl --user show herdr-mobile -p ExecMainStartTimestamp --value)
[ "$(date -d "$started" +%s)" -ge "$(stat -c %Y web/dist/index.html)" ] || { echo "deploy: the service started before the build" >&2; exit 1; }
systemctl --user is-active -q herdr-mobile || { echo "deploy: the service is not active" >&2; exit 1; }
bun scripts/smoke.ts --since "$(date -d "$started" +%s%3N)" || { echo "deploy: terminal streams do not work" >&2; exit 1; }
if [ -f "$app_home/mods/t3-tabs/main.js" ]; then
  tabs_patch="$PWD/scripts/t3-tabs-activity.patch"
  (
    cd "$app_home/mods/t3-tabs"
    git apply --no-index --check --reverse "$tabs_patch" 2>/dev/null || git apply --no-index "$tabs_patch"
  )
fi
echo "deployed $(git log -1 --format='%h %s') ($(grep -o 'app\.[a-z0-9]*\.js' web/dist/index.html), sw $(grep -o 'VERSION = "[^"]*"' web/dist/sw.js))"
