#!/usr/bin/env bash
# `watch-prs.sh`: compatibility wrapper for `inbox github poll` (see inbox/cli/github/poll.ts).
set -euo pipefail
HERE="$(dirname "$(readlink -f "${BASH_SOURCE[0]}")")"
exec "$HERE/inbox" github poll "$@"
