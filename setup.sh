#!/bin/bash
# Generates a launchd plist for this clone location and validates it.
# Run this from anywhere; it resolves paths relative to its own
# location, not the caller's cwd.
set -euo pipefail

DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
TEMPLATE="$DIR/com.slackbridge.plist.template"
LABEL="${PLIST_LABEL:-com.slackbridge.template}"
OUTPUT="$DIR/${LABEL}.plist"

if [ ! -f "$TEMPLATE" ]; then
  echo "setup.sh: missing template at $TEMPLATE" >&2
  exit 1
fi

sed \
  -e "s#__CLONE_DIR__#${DIR}#g" \
  -e "s#__PLIST_LABEL__#${LABEL}#g" \
  "$TEMPLATE" > "$OUTPUT"

echo "Generated $OUTPUT"

if command -v plutil >/dev/null 2>&1; then
  plutil -lint "$OUTPUT"
else
  echo "setup.sh: WARN — plutil not found, skipping plist validation (macOS only)." >&2
fi

chmod +x "$DIR/run.sh"

cat <<EOF

Next steps:
  1. cp .env.example .env   (then fill in the 5 required values)
  2. cp $OUTPUT ~/Library/LaunchAgents/
  3. launchctl load ~/Library/LaunchAgents/${LABEL}.plist
  4. Logs: $DIR/bridge.out.log / $DIR/bridge.err.log
  5. Stop: launchctl unload ~/Library/LaunchAgents/${LABEL}.plist

See README.md for the full setup, including the mcp-slack-server
build and MCP config steps needed for Atomic-to-Slack replies.
EOF
