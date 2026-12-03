#!/usr/bin/env bash
set -euo pipefail
# One command from a model name to a running server: the template, GPU and disk are chosen for you.
# --budget caps the price per running hour, --hours sets the up-front price and the automatic stop.
apidly run Qwen/Qwen2.5-7B-Instruct --budget 0.50 --hours 2
apidly status
