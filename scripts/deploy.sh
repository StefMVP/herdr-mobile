#!/usr/bin/env bash
# Build, restart the herdr-mobile user service, and check that it serves the new build.
# Run after every merge to main. Phones get the build on their next refresh.
set -euo pipefail
cd "$(dirname "$0")/.."
git fetch -q origin main
[ "$(git rev-parse HEAD)" = "$(git rev-parse origin/main)" ] || { echo "deploy: HEAD is not origin/main. Run: git checkout main && git pull" >&2; exit 1; }
bun run build >/dev/null
systemctl --user restart herdr-mobile
port=$(systemctl --user show herdr-mobile -p Environment --value | grep -o 'HM_PORT=[0-9]*' | cut -d= -f2 || true)
port=${port:-$(grep -o '^HM_PORT=[0-9]*' ~/.config/herdr-mobile/env 2>/dev/null | cut -d= -f2 || true)}
port=${port:-7791}
for _ in $(seq 100); do curl -s -o /dev/null "http://127.0.0.1:$port/" && break; sleep 0.1; done
started=$(systemctl --user show herdr-mobile -p ExecMainStartTimestamp --value)
[ "$(date -d "$started" +%s)" -ge "$(stat -c %Y web/dist/index.html)" ] || { echo "deploy: the service started before the build" >&2; exit 1; }
systemctl --user is-active -q herdr-mobile || { echo "deploy: the service is not active" >&2; exit 1; }
echo "deployed $(git log -1 --format='%h %s') ($(grep -o 'app\.[a-z0-9]*\.js' web/dist/index.html), sw $(grep -o 'VERSION = "[^"]*"' web/dist/sw.js))"
