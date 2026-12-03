#!/usr/bin/env bash
set -euo pipefail
# A serverless endpoint from a model id; the platform picks the GPU, template and disk.
apidly endpoints create --model Qwen/Qwen2.5-7B-Instruct --name chat --min-workers 0 --max-workers 2 --dry-run   # price only
apidly endpoints create --model Qwen/Qwen2.5-7B-Instruct --name chat --min-workers 0 --max-workers 2

ID=ep_abc123   # the id printed above (apidly endpoints lists them)
apidly endpoints invoke "$ID" chat/completions --openai \
  -d '{"model":"Qwen/Qwen2.5-7B-Instruct","messages":[{"role":"user","content":"Hello"}]}'

apidly endpoints submit "$ID" /v1/chat/completions -d @request.json    # queue an async job
apidly endpoints job "$ID" JOB_ID --wait
apidly endpoints metrics "$ID" --window 24h
apidly endpoints pause "$ID"
