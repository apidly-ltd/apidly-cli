#!/usr/bin/env bash
set -euo pipefail
# Deploy a GPU server, connect, then stop it. Replace the ids with ones from `apidly plans`, `templates`, `ssh-keys`.
apidly plans --available --min-vram 24
apidly templates
apidly ssh-keys

apidly deploy --plan rtx-4090-1x --template pytorch --ssh-key ssh_abc123 --label training   # shows the price, asks to confirm
apidly servers
apidly ssh ins_abc123
apidly logs ins_abc123 --tail 100

apidly stop ins_abc123 --wait      # the disk is kept and billed while stopped
# apidly destroy ins_abc123        # deletes the server and its disk
