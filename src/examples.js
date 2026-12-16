/**
 * Examples printed at the end of `apidly COMMAND --help`, one or more per visible command. Each is a line a person can
 * type, with an optional `# comment`; cli.examples.test.js parses every one against its command's options, so an
 * example cannot name a flag that does not exist. Ids such as ins_abc are placeholders.
 * @type {Readonly<Record<string, readonly string[]>>}
 */
export const EXAMPLES = Object.freeze({
  login: [
    "apidly login                      # paste the key when asked (hidden)",
    'printf %s "$APIDLY_KEY" | apidly login   # from a script: the key on stdin',
    "apidly login --profile staging --api-url https://staging.example.com   # a second saved account",
  ],
  logout: ["apidly logout"],
  update: [
    "apidly update --check   # exit 3 when a newer version is out",
    "apidly update --yes",
  ],
  skill: ["apidly skill install", "apidly skill install --target codex --yes"],
  whoami: ["apidly whoami", "apidly whoami --json"],
  limits: ["apidly limits", "apidly limits --json"],
  plans: [
    "apidly plans --gpu 4090 --sort price",
    "apidly plans --min-vram 48 --max-price 1.50 --region eu --available",
    "apidly plans history rtx-4090-1x",
    "apidly plans public   # the public price list, no key needed",
    "apidly plans search 'vram>=24 gpus>=2 price<1.5 sort=perf_per_dollar'",
  ],
  templates: [
    "apidly templates",
    "apidly templates show pytorch",
    "apidly templates create -f my-template.json",
  ],
  "ssh-keys": [
    "apidly ssh-keys add ~/.ssh/id_ed25519.pub --name laptop",
    "apidly ssh-keys on ins_abc",
  ],
  servers: [
    "apidly servers --status running,stopped",
    "apidly servers --status running --watch   # Ctrl-C stops",
    "apidly servers show ins_abc",
    "apidly servers wait ins_abc --for running --timeout 900 && apidly ssh ins_abc",
    "apidly servers tag ins_abc ins_def --add team-a",
    "apidly servers metrics ins_abc --range 6h",
    "apidly servers export ins_abc -f trainer.json   # launch settings, no secret values",
  ],
  deploy: [
    "apidly deploy --plan rtx-4090-1x --template pytorch --disk 100 --dry-run   # price it first, creates nothing",
    "apidly deploy --plan rtx-4090-1x --template pytorch --ssh-key ssh_abc --wait",
    "apidly deploy --plan rtx-4090-1x --template pytorch --disk 100 --env HF_TOKEN=... --yes --json",
    "apidly deploy -f trainer.json --env HF_TOKEN=... --yes   # a file written by apidly servers export",
  ],
  start: ["apidly start ins_abc --wait"],
  stop: [
    "apidly stop ins_abc",
    "apidly stop --all --older-than 2h --yes   # every running server started 2 hours ago or more",
  ],
  restart: ["apidly restart ins_abc"],
  reboot: ["apidly reboot ins_abc", "apidly reboot ins_abc --hard"],
  recreate: ["apidly recreate ins_abc   # erases the disk; asks first"],
  destroy: [
    "apidly destroy ins_abc",
    "apidly destroy ins_abc ins_def --yes   # in a script: no question",
  ],
  logs: [
    "apidly logs ins_abc --tail 50",
    "apidly logs ins_abc --follow   # Ctrl-C stops",
    "apidly logs ins_abc --download --out run.log",
  ],
  ssh: [
    "apidly ssh ins_abc",
    "apidly ssh ins_abc -i ~/.ssh/id_ed25519 -- nvidia-smi",
    "apidly ssh ins_abc --print",
  ],
  tunnel: [
    "apidly tunnel ins_abc 6006   # then open http://localhost:6006",
    "apidly tunnel ins_abc 8888 --local 9999",
    "apidly tunnel ins_abc 6006 --print",
  ],
  "avoided-machines": [
    "apidly avoided-machines",
    'apidly avoided-machines add ins_abc --reason "slow disk"',
    "apidly avoided-machines rm avh_abc",
  ],
  "ssh-config": [
    "apidly ssh-config --write   # then: ssh ins_abc",
    "apidly ssh-config ins_abc -i ~/.ssh/id_ed25519",
  ],
  usage: [
    "apidly usage --from 2026-11-01 --to 2026-12-01",
    "apidly usage --by gpu --from 2026-11-01",
  ],
  init: [
    "apidly init",
    "apidly init --key apc_live_... --skip-ssh-key   # without questions",
  ],
  up: ["apidly up chat --hours 2", "apidly up notebook --budget 0.50 --yes"],
  status: ["apidly status"],
  run: [
    "apidly run Qwen/Qwen2.5-7B-Instruct --hours 2",
    "apidly run llama3.2:3b --budget 0.40 --detach",
  ],
  deployments: [
    "apidly deployments --status pending",
    "apidly deployments cancel dep_abc",
  ],
  balance: ["apidly balance", "apidly balance --json"],
  ledger: [
    "apidly ledger --from 2026-11-01 --limit 20",
    "apidly ledger receipt led_abc --out receipt.pdf",
  ],
  invoices: ["apidly invoices --kind topup --from 2026-01-01"],
  statements: [
    "apidly statements",
    "apidly statements show 2026-10 --pdf --out october.pdf",
  ],
  topup: ["apidly topup 20 --accept-terms   # prints a payment link"],
  team: [
    "apidly team",
    "apidly team invite ana@example.com --role member",
    "apidly team limit usr_abc 200   # at most $200 a month of servers this member launches",
  ],
  benchmarks: ["apidly benchmarks --gpu 4090"],
  gpus: ["apidly gpus"],
  regions: ["apidly regions"],
  model: [
    "apidly model list",
    'apidly model chat qwen2.5-7b-instruct "Explain KV cache in one paragraph" --max-tokens 200',
    'apidly model embed bge-m3 "some text to embed"',
  ],
  webhooks: [
    "apidly webhooks list",
    "apidly webhooks add https://example.com/hook --events server.running,server.stopped",
  ],
  support: [
    "apidly support",
    'apidly support open "Server will not start" --message "ins_abc stays in starting" --server ins_abc',
  ],
  groups: ["apidly groups", "apidly groups scale grp_abc 3"],
  exec: [
    "apidly exec ins_abc -- nvidia-smi",
    "apidly exec ins_abc -- du -sh /workspace   # also on a stopped server",
  ],
  terminal: ["apidly terminal ins_abc"],
  "save-image": [
    "apidly save-image ins_abc --registry reg_abc --name myteam/my-model --tag v1",
  ],
  gateway: [
    "apidly gateway ins_abc",
    "apidly gateway add ins_abc 8000 --public",
    "apidly gateway allow ins_abc 8000 203.0.113.0/24 198.51.100.7   # only these networks",
  ],
  secrets: [
    "apidly secrets ls",
    'printf %s "$HF_TOKEN" | apidly secrets set HF_TOKEN',
  ],
  "variable-sets": [
    "apidly variable-sets",
    "apidly variable-sets create prod --env-file prod.env",
    "apidly variable-sets update prod --unset OLD_KEY",
  ],
  scp: [
    "apidly scp ins_abc ./data.tar :/workspace/",
    "apidly scp ins_abc :/workspace/out ./out -r",
  ],
  openapi: ["apidly openapi > openapi.json", "apidly openapi --fetch"],
  config: [
    "apidly config get api-url",
    "apidly config set api-url https://apidly.com",
    "apidly config profiles",
    "apidly config use staging",
  ],
  automation: [
    "apidly automation get ins_abc",
    "apidly automation set ins_abc --idle-threshold 5 --idle-minutes 30",
    "apidly automation set ins_abc --stop-after-hours 4",
  ],
  quote: ["apidly quote ins_abc"],
  reserve: ["apidly reserve ins_abc --months 3 --accept-terms"],
  extend: ["apidly extend ins_abc --months 1 --accept-terms"],
  reservations: ["apidly reservations", "apidly reservations cancel res_abc"],
  volumes: [
    "apidly volumes options 200 --plan rtx-4090-1x",
    "apidly volumes create datasets --size 200 --plan rtx-4090-1x",
  ],
  transfers: [
    "apidly transfers copy ins_abc:/workspace/data ins_def:/workspace/data",
    "apidly transfers backup ins_abc:/workspace cc_abc:/backups/ins_abc",
  ],
  "cloud-connections": [
    "apidly cloud-connections",
    'printf %s "$SECRET" | apidly cloud-connections add backups --kind s3 --bucket my-bucket --access-key-id AKIA...',
  ],
  registries: [
    "apidly registries",
    'printf %s "$TOKEN" | apidly registries add ghcr.io --username me',
  ],
  "api-keys": [
    "apidly api-keys",
    "apidly api-keys create ci --scope servers --expires 30d",
    "apidly api-keys revoke key_abc",
  ],
  endpoints: [
    "apidly endpoints",
    "apidly endpoints create --model Qwen/Qwen2.5-7B-Instruct --max-workers 2 --dry-run",
    "apidly endpoints invoke ep_abc v1/chat/completions -d @request.json",
    "apidly endpoints job ep_abc job_abc --wait",
    "apidly endpoints health ep_abc",
    "apidly endpoints metrics ep_abc --window 1h",
    "apidly endpoints restore ep_abc 3",
  ],
  functions: [
    "apidly functions",
    "apidly functions deploy embed.py:embed --gpu 'RTX 4090' --ttl 600",
    "apidly functions call embed -d '[\"hello\"]'",
    "apidly functions call embed -d @args.json --async",
    "apidly functions logs embed --tail 50",
    "apidly functions versions embed",
    "apidly functions rollback embed --version 2",
  ],
  budget: [
    "apidly budget",
    "apidly budget set --monthly 200 --alert 50,80,100",
  ],
  "billing-details": [
    "apidly billing details",
    'apidly billing details set --name "Example Ltd" --country DE --tax-id DE123456789',
  ],
  billing: ["apidly billing", "apidly billing bonus"],
  activity: ["apidly activity --category servers --from 2026-11-01"],
  notifications: [
    "apidly notifications",
    "apidly notifications set billing --email on --in-app off",
  ],
  referrals: ["apidly referrals"],
  clone: ["apidly clone ins_abc --label copy-of-abc"],
  filters: ["apidly filters", "apidly filters save 4090-eu -f filters.json"],
  watch: ["apidly watch", "apidly watch add rtx-4090-1x"],
  cost: ["apidly cost ins_abc"],
  ports: ["apidly ports ins_abc"],
  invoice: ["apidly invoice inv_abc --out invoice.html"],
  export: [
    "apidly export --out apidly.yaml   # your servers as a stack file",
    "apidly export usage --group-by day --from 2026-11-01 --out usage.csv",
  ],
  refund: ['apidly refund 15 --reason "Charged twice for ins_abc"'],
  promo: ["apidly promo WELCOME10"],
  org: [
    'apidly org set --name "Example Lab"',
    "apidly org defaults --auto-stop 8 --region eu",
  ],
  profile: ["apidly profile", "apidly profile set --time-zone Europe/Berlin"],
  alerts: [
    "apidly alerts",
    "apidly alerts idle ins_abc   # tell me when it is idle for 30 minutes",
  ],
  schedule: ["apidly schedule ls", "apidly schedule stop ins_abc --at +3h"],
  "scoped-secrets": [
    "apidly scoped-secrets ls --template tpl_abc",
    'printf %s "$VALUE" | apidly scoped-secrets set HF_TOKEN --template tpl_abc',
  ],
  "sub-accounts": [
    "apidly sub-accounts",
    "apidly sub-accounts create research --limit 100",
  ],
  "credit-transfers": [
    "apidly credit-transfers",
    'apidly credit-transfers to org_sub 50 --note "November budget"',
  ],
  "sign-ins": ["apidly sign-ins"],
  networks: ["apidly networks"],
  plan: [
    "apidly plan",
    "apidly plan -f stack.yaml --detailed-exitcode   # exit code 3 when apply would change something",
  ],
  apply: [
    "apidly apply",
    "apidly apply -f stack.yaml --max-hourly-usd 2 --yes   # in CI",
  ],
  doctor: [
    "apidly doctor             # what is wrong with my setup, and the command that fixes it",
    "apidly doctor --offline   # only the checks on this computer",
    "apidly doctor --json      # one object per check; exit code 1 when any is a problem",
  ],
  completion: [
    "source <(apidly completion bash)   # in ~/.bashrc",
    "apidly completion fish > ~/.config/fish/completions/apidly.fish",
  ],
});

/** @param {string} name @returns {readonly string[]} */
export const examplesFor = (name) =>
  Object.hasOwn(EXAMPLES, name)
    ? /** @type {readonly string[]} */ (EXAMPLES[name])
    : [];
