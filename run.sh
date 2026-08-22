#!/bin/bash
# Loads env vars from .env (same dir) and starts the bridge.
# launchd runs this instead of `node index.js` directly so secrets
# stay out of the plist and out of process listings.
set -euo pipefail
export PATH="$HOME/.bun/bin:/opt/homebrew/bin:/usr/local/bin:$PATH"
DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$DIR"

if [ -f "$DIR/.env" ]; then
  set -a
  # shellcheck disable=SC1091
  source "$DIR/.env"
  set +a
fi

NODE_BIN="${NODE_BIN:-$(command -v node)}"
exec "$NODE_BIN" "$DIR/index.js"
