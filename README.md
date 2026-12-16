# apidly

[![License: Apache-2.0](https://img.shields.io/badge/license-Apache--2.0-blue.svg)](https://github.com/apidly-ltd/apidly-cli/blob/main/LICENSE)
[![CI](https://github.com/apidly-ltd/apidly-cli/actions/workflows/ci.yml/badge.svg)](https://github.com/apidly-ltd/apidly-cli/actions/workflows/ci.yml)
[![CodeQL](https://github.com/apidly-ltd/apidly-cli/actions/workflows/codeql.yml/badge.svg)](https://github.com/apidly-ltd/apidly-cli/actions/workflows/codeql.yml)
[![OpenSSF Scorecard](https://api.securityscorecards.dev/projects/github.com/apidly-ltd/apidly-cli/badge)](https://securityscorecards.dev/viewer/?uri=github.com/apidly-ltd/apidly-cli)
![Node 18+](https://img.shields.io/badge/node-%E2%89%A518-339933?logo=nodedotjs&logoColor=white)
[![Docs](https://img.shields.io/badge/docs-apidly.com-informational)](https://apidly.com/docs)

> **Status:** pre-1.0. Install from https://apidly.com/downloads; the API may still change between minor versions, and every change is listed in the [changelog](https://github.com/apidly-ltd/apidly-cli/blob/main/CHANGELOG.md).

Part of [Apidly](https://apidly.com), the AI developer platform from APIDLY LTD: GPU servers and serverless inference, billed per second with no subscription.

Command-line tool for Apidly. Deploy and manage GPU servers, serverless endpoints, storage, keys, budget and billing from your terminal or a script. It covers every operation of the public API.

![An apidly CLI session: init, plans, deploy and ssh](https://raw.githubusercontent.com/apidly-ltd/apidly-cli/main/docs/cli-session.svg)

Requires Node 18 or newer. No runtime dependencies.

## Install

Download the CLI from apidly.com, check it against the checksum list and install the file:

```bash
curl -fsSLO https://apidly.com/downloads/SHA256SUMS
curl -fsSLO https://apidly.com/downloads/apidly-cli-0.1.69.tgz
grep -F apidly-cli-0.1.69.tgz SHA256SUMS | sha256sum -c -    # macOS: shasum -a 256 -c -
npm install -g ./apidly-cli-0.1.69.tgz
apidly --help
```

The current version is in `https://apidly.com/downloads/latest.json`. The [CLI docs](https://apidly.com/docs/cli) have the details, and the [changelog](https://apidly.com/changelog) lists what changed in each release.

## Quick start

1. In the console, open **API keys** and create a key. Copy it; it is shown once.
2. Sign in:

   ```bash
   apidly login
   ```

   The key is saved to `~/.config/apidly/config.json` (file mode 600). In CI, set `APIDLY_API_KEY` instead and skip login.
3. Pick a plan and a template, then deploy:

   ```bash
   apidly plans --available --min-vram 24
   apidly templates
   apidly ssh-keys
   apidly deploy --plan rtx-4090-1x --template pytorch --ssh-key ssh_abc123 --label training
   ```

   It shows the price and asks you to confirm. If your organization requires approval for new servers, the request waits for an owner or admin; no server exists and nothing is charged until it is approved.
4. Connect: `apidly servers`, then `apidly ssh ins_abc123`.

Something not working? Run `apidly doctor`. It checks the version, your saved key, the connection to the API, your balance and your SSH keys, and says how to fix what is wrong (`--offline` skips the checks that need the network).

## Commands

Every command accepts `--json` (same as `--output json`), `-o, --output table|json|yaml`, `--api-url URL` and `--help`. Lists accept `--limit N` (default 50), `--all` (follow every page) and `--cursor C`; when a list is cut short, the hint goes to stderr and `--json` output carries `nextCursor`.


| Command | What it does |
| --- | --- |
| `apidly login` | Save your API key |
| `apidly logout` | Remove the saved API key |
| `apidly whoami` | Show the organization, balance and runway |
| `apidly plans` | List GPU plans with price and availability, or one plan's price history |
| `apidly templates` | List, show, create, update or delete templates |
| `apidly ssh-keys` | List, add, rename or remove SSH keys |
| `apidly servers` | List servers, show one, rename it or read its events |
| `apidly deploy` | Request a new server |
| `apidly start` | Start stopped servers |
| `apidly stop` | Stop running servers (the disk is kept and still billed) |
| `apidly restart` | Restart servers |
| `apidly reboot` | Reboot servers (same as restart; --hard stops them first and starts them again) |
| `apidly recreate` | Erase every file on servers, /workspace included, and recreate them from a freshly pulled image (asks first) |
| `apidly destroy` | Delete servers and their disks (cannot be undone) |
| `apidly logs` | Show server logs |
| `apidly ssh` | Open an SSH session to a running server |
| `apidly tunnel` | Reach a port inside a running server from your own computer through SSH, also a port its template did not open |
| `apidly usage` | What you were charged |
| `apidly init` | First run: save an API key, add your SSH key, see balance and prices |
| `apidly up` | One command from a goal to a running server (chat, images, notebook, train, api) |
| `apidly status` | One screen: balance and runway, running servers and their cost, anything that needs you |
| `apidly run` | Run an open model by name: we pick the template, the GPU and the disk, show the price, then start it |
| `apidly limits` | Show this key's limit, the member limit, the monthly budget, balance and runway in one view |
| `apidly avoided-machines` | Stop placing your servers on a piece of hardware: mark one by its server, list, remove |
| `apidly deployments` | List server requests, show one, cancel one, or launch one again |
| `apidly balance` | Show the prepaid balance, burn rate and runway |
| `apidly ledger` | List credits and charges, newest first |
| `apidly invoices` | List invoices, receipts and statements |
| `apidly statements` | List monthly statements, or show one month (totals, servers, volumes) |
| `apidly topup` | Start a checkout to add credit (prints the payment link) |
| `apidly team` | List the members and roles of your organization |
| `apidly benchmarks` | Measured performance per GPU class (our own benchmark runs) |
| `apidly gpus` | List GPU models with the lowest price and availability |
| `apidly regions` | List the regions your servers run in |
| `apidly webhooks` | List, add or remove webhook endpoints and read their deliveries |
| `apidly support` | Open, read, reply to and close support tickets |
| `apidly groups` | Manage server groups (a desired number of identical servers) |
| `apidly exec` | Run a command on a server: over your own ssh when it runs, ls/du/rm through the API when it is stopped |
| `apidly terminal` | Address and password of a running server's browser terminal (deploy with --web-terminal) |
| `apidly save-image` | Script that saves a running server as an image in your own registry (you run it on the server) |
| `apidly secrets` | List, set or delete organization secrets (values are write-only) |
| `apidly scp` | Copy files to or from a running server with scp |
| `apidly openapi` | Print the address of the OpenAPI document, or download it |
| `apidly config` | Read or change saved settings (api-url) and switch between saved profiles |
| `apidly automation` | Read, set or clear a server's automation rules |
| `apidly volumes` | List, show, create, price, rename or delete persistent volumes |
| `apidly transfers` | Copy data between servers |
| `apidly registries` | List, add or remove private image registry logins |
| `apidly api-keys` | List, create, edit, rotate or revoke API keys |
| `apidly endpoints` | Serverless endpoints: create, scale, pause, read metrics and call them |
| `apidly functions` | Function-level serverless: deploy a Python function, call it, read its logs |
| `apidly budget` | Show or change the monthly budget and alert levels |
| `apidly billing-details` | Show or change the billing name, address and tax ID |
| `apidly billing` | Balance, ledger, invoices, usage, top-up and billing details |
| `apidly activity` | Read the organization's activity trail |
| `apidly notifications` | Show or change notification switches |
| `apidly clone` | Launch a copy of a server: same plan, template, disk, keys, variables and tags |
| `apidly filters` | List, save or delete saved plan filters (the deploy wizard's saved searches) |
| `apidly watch` | Get one email when an unavailable plan is back (14-day watch) |
| `apidly cost` | What one server has cost, since creation and this month |
| `apidly ports` | Check whether each port of a running server answers |
| `apidly invoice` | Save one invoice as its printable HTML page |
| `apidly export` | Write your servers, volumes and SSH keys as an apidly.yaml file, or download usage, ledger or activity as a CSV file |
| `apidly refund` | Ask for a refund (opens a billing ticket; no money moves until a person decides) |
| `apidly promo` | Redeem a promo code (promotional credit, never refundable) |
| `apidly org` | Rename the organization, change its billing email or country, or its launch defaults |
| `apidly profile` | Show or change your display name, language and time zone |
| `apidly schedule` | Schedule one action for a set time: start, stop or delete a server, or launch a saved request again |
| `apidly scoped-secrets` | List, set or delete secrets that only one template or endpoint can use (values are write-only) |
| `apidly variable-sets` | Save named sets of environment variables (secret values included) and attach them to a launch (values are write-only) |
| `apidly plan` | Show what `apidly apply` would create, change or leave for an apidly.yaml file, and the price; changes nothing |
| `apidly apply` | Create and change what an apidly.yaml file describes, after showing the plan and asking |
| `apidly ssh-config` | Print SSH config entries for your running servers, or keep them in ~/.ssh/config (then `ssh ID` just works) |
| `apidly doctor` | Check your setup (version, config, key, API, balance, SSH, completion) and say how to fix what is wrong |
| `apidly update` | Check for a newer CLI and install it (checksum verified) |
| `apidly skill` | Install the Apidly agent plugin for Claude Code, Codex or Cursor |
| `apidly completion` | Print a shell completion script (bash, zsh or fish) |
| `apidly referrals` | Show your referral code and statistics (not available on every account yet) |
| `apidly alerts` | Notify-only alerts: GPU idle, disk or GPU memory full, server stopped, spend today (not available on every account yet) |
| `apidly sub-accounts` | List, create, limit, pause, resume and close sub-accounts of your organization (not available on every account yet) |
| `apidly credit-transfers` | Move paid credit between your organization and its sub-accounts (not available on every account yet) |
| `apidly sign-ins` | Your recent sign-ins: time, method, network and device family (needs a full key) (not available on every account yet) |
| `apidly networks` | Networks your organization was used from in the last 90 days (not available on every account yet) |


Every command, with all its options, is in the full reference: `apidly COMMAND --help`, or the Command-line tool page of the docs (generated from the same table). `apidly servers start|stop|logs|...` and `apidly billing balance|ledger|...` are shortcuts for the top-level commands.

Commands that remove something ask for confirmation on a terminal and need `--yes` otherwise.

## Configuration

| Setting | Source, highest first |
| --- | --- |
| API key | `APIDLY_API_KEY`, then the saved config |
| API address | `--api-url`, `APIDLY_API_URL`, the saved config, then the built-in default |
| Request timeout | `APIDLY_TIMEOUT` (seconds to wait for one API answer, 1 to 3600), then 60 |
| Config directory | `APIDLY_CONFIG_DIR`, then `$XDG_CONFIG_HOME/apidly`, then `~/.config/apidly` |
| Proxy | `HTTPS_PROXY` / `HTTP_PROXY` (or the lower-case names) for API calls, `NO_PROXY` for hosts reached directly; Node.js 22.21, 24 or newer |

## Exit codes and errors

`0` success, `1` the command failed (any other API error, or a question declined), `2` it was typed wrongly, `3` `apidly plan --detailed-exitcode` found changes to apply, `4` the key was refused or may not do this (401, 403), `5` not enough balance (402), `6` nothing available fits (`plan_unavailable`, `constraint_unavailable`, `no_capacity`, `template_hardware`), `7` rate limited (429), `8` the API could not be reached or did not answer in time, `9` the service had a problem (5xx), `130` Ctrl-C ended a wait (`--wait`, `apidly up`; the server is left as it is). A read, or a change that carries an Idempotency-Key, is retried up to twice on 429, 5xx and network errors, waiting at least the API's Retry-After (a wait over 10 seconds is reported instead of waited out), and a 409 `idempotency_in_progress` is waited out the same way with the same key; a repeat of a create whose answer holds a secret (`apidly api-keys create`, `api-keys rotate`, `webhooks add`) is refused with `already_done`, and the error says where to find what the first try made. Every API error ends with its request id, for support. API errors are explained in plain words: a rejected key says to run `apidly login`, a low balance gives the link to add credit, and a rate limit says how many seconds to wait. With `--json` or `--output yaml`, errors are printed to stderr as `{"error":{"code","message","status","requestId"}}` (the API's own message; `details` carries extra members such as `unmet` on `constraint_unavailable`, `retryAfter` is added on a rate limit, and `nextStep` names what to do for a known code such as `insufficient_balance`, `owner_debt_elsewhere`, `no_capacity` or `key_limit_reached`), also when the command or a flag was mistyped. The API key is never printed, not even inside an error or a `--debug` dump. `logs --follow` prints plain lines, so it refuses `--json`.

The saved config (`config.json`) holds the key and is written readable only by you (mode 600); every command that uses it warns on stderr when it is readable by others.

Without a terminal (CI, pipes) nothing is asked: commands that remove something or spend money stop with exit code `1` unless they get `--yes` (and `--accept-terms` where named). The CLI prints no colour codes; progress spinners appear only when stderr is a terminal.

## Scripting

```bash
export APIDLY_API_KEY=apc_live_...
id=$(apidly deploy --plan rtx-4090-1x --template pytorch --ssh-key ssh_abc --yes --json | jq -r '.server.id')
apidly servers show "$id" --json | jq -r '.server.status'
```

## Examples

The [`examples/`](https://github.com/apidly-ltd/apidly-cli/tree/main/examples) folder has shell scripts for a first server, running a model, a serverless endpoint and CI use. Full documentation: https://apidly.com/docs.

## Changelog

See [CHANGELOG.md](https://github.com/apidly-ltd/apidly-cli/blob/main/CHANGELOG.md) and https://apidly.com/changelog.

## Community

Questions, ideas and things you built belong in [Discussions](https://github.com/apidly-ltd/apidly-cli/discussions). Reproducible bugs go in [Issues](https://github.com/apidly-ltd/apidly-cli/issues), and [good first issues](https://github.com/apidly-ltd/apidly-cli/labels/good%20first%20issue) are a place to start contributing. Vulnerabilities: see [SECURITY.md](https://github.com/apidly-ltd/apidly-cli/blob/main/SECURITY.md), not a public thread.

## Links

- Website: https://apidly.com
- Documentation: https://apidly.com/docs
- Source: https://github.com/apidly-ltd/apidly-cli
- Issues: https://github.com/apidly-ltd/apidly-cli/issues

## Contributing and license

See [CONTRIBUTING.md](https://github.com/apidly-ltd/apidly-cli/blob/main/CONTRIBUTING.md), [SECURITY.md](https://github.com/apidly-ltd/apidly-cli/blob/main/SECURITY.md) and [CODE_OF_CONDUCT.md](https://github.com/apidly-ltd/apidly-cli/blob/main/CODE_OF_CONDUCT.md).
Licensed under the [Apache License 2.0](https://github.com/apidly-ltd/apidly-cli/blob/main/LICENSE). Copyright 2026 APIDLY LTD.

<!-- apidly-family -->
---

Part of [Apidly](https://apidly.com) by APIDLY LTD. Docs: [apidly.com/docs](https://apidly.com/docs). More open source: [examples](https://github.com/apidly-ltd/apidly-examples) · [GPU benchmarks](https://github.com/apidly-ltd/apidly-gpu-benchmarks) · [LangChain, LlamaIndex, Vercel AI SDK](https://github.com/apidly-ltd/apidly-integrations) · [JavaScript SDK](https://github.com/apidly-ltd/apidly-js) · [MCP server](https://github.com/apidly-ltd/apidly-mcp) · [Python SDK](https://github.com/apidly-ltd/apidly-python) · [voice agent](https://github.com/apidly-ltd/apidly-voice-agent) · [GPU budget desk](https://github.com/apidly-ltd/gpu-budget-desk) · [n8n node](https://github.com/apidly-ltd/n8n-nodes-apidly) · [GitHub Action](https://github.com/apidly-ltd/setup-apidly) · [Terraform provider](https://github.com/apidly-ltd/terraform-provider-apidly).
