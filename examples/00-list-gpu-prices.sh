#!/usr/bin/env bash
set -euo pipefail
# Read-only: list the GPU plans that are available now with their hourly prices. Nothing is created or billed.
# Reads the API key from APIDLY_API_KEY (or the one saved by `apidly login`).
: "${APIDLY_API_KEY:?set APIDLY_API_KEY first (console, API keys)}"
apidly plans --available
apidly plans --available --json
