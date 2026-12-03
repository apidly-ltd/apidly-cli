#!/usr/bin/env bash
set -euo pipefail
# Non-interactive use: APIDLY_API_KEY from the CI secret store, JSON output.
: "${APIDLY_API_KEY:?set APIDLY_API_KEY}"

apidly balance --json
apidly servers --json --all
apidly usage --by tag --json
