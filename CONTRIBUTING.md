# Contributing to apidly-cli

Thanks for helping. Bug reports, fixes, tests and documentation improvements are welcome.

## Report a bug

Open an issue at https://github.com/apidly-ltd/apidly-cli/issues using the bug report form. Include the version, what you ran,
what you expected and what happened, with a minimal reproduction. Do not include API keys, tokens or personal data.
Security problems go to hello@apidly.com instead; see [SECURITY.md](./SECURITY.md).

## Propose a change

Open an issue (feature request form) first for anything bigger than a small fix, so we can agree on the approach. Small fixes
can go straight to a pull request.

## Build and set up

Needs Node 18 or newer. `npm install`, then `npm run typecheck`. To install a build locally: `npm pack` and `npm install -g ./apidly-cli-*.tgz`.

1. Fork the repository and create a branch.
2. Set up: `npm install`
3. Make the change, with tests.
4. Run the checks: `npm test` (Vitest) and `npm run typecheck`
5. Open a pull request using the template. CI (tests, CodeQL, OpenSSF Scorecard) runs on every pull request and on `main`; it must pass before a merge.

## Coding style

TypeScript, strict mode, checked with `npm run typecheck`; no runtime dependencies. Match the formatting of the surrounding code (2-space indent, double quotes, semicolons).

## Test policy

Every bug fix and every new feature must come with an automated test that fails without the change. Tests run offline and
must never call the real API, spend money or need a real key. The repository's test suite must pass before a change is merged,
and CI runs it on each pull request and each push to `main`.

## Releases

Each release is tagged `vX.Y.Z` and listed in [CHANGELOG.md](./CHANGELOG.md); the release notes name the changes and
any fixed vulnerabilities. Builds are also published at https://apidly.com/downloads with a checksum list.

Publishing to npm is automated: publishing a GitHub release runs `.github/workflows/release.yml`, which checks that the tag,
the version in the code and the changelog agree, builds the package and publishes it with trusted publishing (OIDC, no stored
token, with provenance). Maintainer checklist: bump the version in the code and the changelog, merge to `main`, then publish a GitHub release
for the tag.

## Licence and conduct

By contributing you agree that your contribution is licensed under the Apache License 2.0 (see [LICENSE](./LICENSE)), and
you agree to follow the [Code of Conduct](./CODE_OF_CONDUCT.md).
