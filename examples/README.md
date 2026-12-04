# Examples

Shell scripts built from the real commands. Install the CLI as described in the [main README](../README.md), then
`apidly login` (or set `APIDLY_API_KEY`). Every command has `--help` and `--json`.

| File | Shows |
| --- | --- |
| [`00-list-gpu-prices.sh`](./00-list-gpu-prices.sh) | Read-only: list available GPU plans and prices |
| [`01-first-server.sh`](./01-first-server.sh) | Pick a plan, deploy, connect, stop |
| [`02-run-a-model.sh`](./02-run-a-model.sh) | `apidly run` an open model with a price cap and automatic stop |
| [`03-serverless-endpoint.sh`](./03-serverless-endpoint.sh) | Create an endpoint from a model, call it, queue a job, pause |
| [`04-ci-cost-report.sh`](./04-ci-cost-report.sh) | Scripted use: JSON output, balance and spend for a CI job |

Scripts that start billable resources show the price and stop or pause them at the end. Read each before running it.
Docs: https://apidly.com/docs/cli.
