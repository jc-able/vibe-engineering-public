#!/bin/sh
# vibe-engineering installer: adds the bambu-printer, solidcraft and vibe-queue MCP servers,
# the workspace and the skill to every AI agent on this computer. Safe to run again.
# Options are passed through, e.g. ./install.sh --agents claude-code,cursor --dry-run
set -eu
here=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
if ! command -v node >/dev/null 2>&1; then
  echo "Node.js 20 or newer is required: https://nodejs.org" >&2
  exit 1
fi
exec node "$here/skills/vibe-engineering/scripts/vibe.mjs" install "$@"
