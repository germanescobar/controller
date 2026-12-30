#!/usr/bin/env bash
set -euo pipefail

if [[ "$(node -p 'process.versions.node.split(".")[0]')" != 24 ]]; then
  echo "Use Node.js 24 to match CI." >&2
  exit 1
fi
if ! command -v tmux >/dev/null; then
  echo "Install tmux before running the tests (brew install tmux on macOS)." >&2
  exit 1
fi
if [[ "$PWD" != *" "* ]]; then
  echo "Warning: checkout path has no spaces, so checkout quoting is untested." >&2
fi

npm run build

# Exercise fixture path quoting in both modes without sharing temp files across runs.
TMPDIR=$(mktemp -d "${TMPDIR:-/tmp}/controller tests.XXXXXX")
export TMPDIR
trap 'rm -rf "$TMPDIR"' EXIT
npm test
npm run test:serial
