# Changelog

All notable changes to this project are listed here. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/).
Release notes for every published build are also on https://apidly.com/changelog.

## [Unreleased]

- Neutral hosting tiers: `hosting` is now `enhanced` or `standard`. The previous values are still accepted as aliases, so existing scripts and templates keep working. Synced with the current Apidly API.
- New command `apidly limits`: shows the key's spending limit and use, the member's limit, the organization budget and the balance in one call (`--json` supported). Help examples included.
- Limit refusals print which limit was reached (key, member, budget, spending or balance) and where to raise it.
- Wording: host instead of machine.
- `apidly limits`: type fix; `apidly login` and `apidly init` now hint when the key has no monthly limit.
- A first server that waits for review now says so, how long it usually takes and links the docs (`review` on the 202 answer).

## [0.1.59] - 2026-12-04

### Changed

- `--interruptible` and `--on-demand` help: an interruptible server can be interrupted (stopped) when the capacity is needed; on-demand is never interrupted.

## [0.1.58] - 2026-12-04

- Clearer wording for availability and hardware messages.

## [0.1.57] - 2026-12-04

- Product name in package descriptions and docs is now plain "Apidly"
- Documentation: contributing guide (bug reports, proposing changes, coding style, test policy), status note and CodeQL / OpenSSF Scorecard badges in the README.

## [0.1.56]

- Clearer wording in command help and the README.

## [0.1.54]

- Clearer review and spending-limit wording (limits are checked every minute); the command table lists only what is available.

## [0.1.53]

- `apidly plans public`, `apidly functions`, optional client keys, named errors for a mistyped or valueless global option, `--yes` off a terminal is a usage error (exit 2), Idempotency-Key on creating requests.

## [0.1.51]

- Initial public release of the source in this repository (Apidly CLI), licensed under the Apache License 2.0.
- Continuous integration, issue and pull request templates, and weekly dependency updates.
