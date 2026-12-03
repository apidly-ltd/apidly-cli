import { COMPLETION_KINDS, completionWords } from "./completion-words.js";
import { DEFAULT_PROFILE } from "./config.js";
import { UsageError } from "./errors.js";
import { emit } from "./helpers.js";
import { LIMITED_COMMANDS } from "./meta.js";

/** Offered for completion: visible commands of features every account has (see LIMITED_COMMANDS). @param {import("./helpers.js").Command} c */
const offered = (c) => !(c.hidden || LIMITED_COMMANDS.has(c.name));

const GLOBAL_FLAGS = [
  "--json",
  "--output",
  "--api-url",
  "--profile",
  "--debug",
  "--quiet",
  "--help",
];

/** @param {import("./helpers.js").Command} c */
const flagsOf = (c) => [
  ...Object.keys(c.options ?? {}).map((k) => `--${k}`),
  ...GLOBAL_FLAGS,
];
/** Words that can follow the command: its own subcommands and the routes to other commands. @param {import("./helpers.js").Command} c */
const subsOf = (c) => [
  ...new Set([
    ...(c.subcommands ?? []),
    ...Object.entries(c.routes ?? {})
      .filter(([, target]) => !LIMITED_COMMANDS.has(target))
      .map(([word]) => word),
  ]),
];
/** Names shown at the top level: visible commands and their aliases. @param {import("./helpers.js").Command[]} cmds */
const topNames = (cmds) =>
  cmds.filter(offered).flatMap((c) => [c.name, ...(c.aliases ?? [])]);
/** Flags of the command plus those of every command it routes to. @param {import("./helpers.js").Command} c @param {import("./helpers.js").Command[]} cmds */
const allFlags = (c, cmds) => [
  ...new Set([
    ...flagsOf(c),
    ...Object.values(c.routes ?? {}).flatMap((t) => {
      const target = cmds.find((x) => x.name === t);
      return target ? flagsOf(target) : [];
    }),
  ]),
];

/** @param {string} s */
const sq = (s) => s.replace(/'/g, "'\\''");

/** Commands whose first argument is a server id: their usage starts `apidly NAME ID` (or SERVER_ID / SERVER). @param {import("./helpers.js").Command} c */
const takesServer = (c) =>
  /^apidly \S+ (?:ID|SERVER_ID|SERVER)\b/.test(c.usage?.[0] ?? "");
/** @param {import("./helpers.js").Command[]} cmds */
const serverCommandNames = (cmds) =>
  cmds.filter(takesServer).flatMap((c) => [c.name, ...(c.aliases ?? [])]);

/** @param {import("./helpers.js").Command[]} cmds */
function bash(cmds) {
  const cases = cmds
    .map(
      (c) =>
        `    ${[c.name, ...(c.aliases ?? [])].join("|")}) COMPREPLY=($(compgen -W "${[...subsOf(c), ...allFlags(c, cmds)].join(" ")}${takesServer(c) ? " $([[ $cur != -* ]] && _apidly_dyn servers)" : ""}" -- "$cur")) ;;`
    )
    .join("\n");
  return `# bash completion for apidly. Add to ~/.bashrc:  source <(apidly completion bash)
# Profile names, server ids and plan slugs come from \`apidly __complete\` (a short-lived local cache).
_apidly_dyn() {
  local p="" i
  for ((i = 1; i < COMP_CWORD; i++)); do
    [ "\${COMP_WORDS[i]}" = "--profile" ] && p="\${COMP_WORDS[i+1]}"
  done
  apidly __complete "$1" \${p:+--profile "$p"} 2>/dev/null | cut -f1
}
_apidly() {
  local cur="\${COMP_WORDS[COMP_CWORD]}" prev="\${COMP_WORDS[COMP_CWORD-1]}"
  case "$prev" in
    --profile) COMPREPLY=($(compgen -W "$(_apidly_dyn profiles)" -- "$cur")); return ;;
    --plan) COMPREPLY=($(compgen -W "$(_apidly_dyn plans)" -- "$cur")); return ;;
  esac
  if [ "$COMP_CWORD" -eq 1 ]; then
    COMPREPLY=($(compgen -W "${topNames(cmds).join(" ")} help completion --version --help" -- "$cur"))
    return
  fi
  case "\${COMP_WORDS[1]}" in
${cases}
    completion) COMPREPLY=($(compgen -W "bash zsh fish" -- "$cur")) ;;
  esac
}
complete -F _apidly apidly`;
}

/** @param {import("./helpers.js").Command[]} cmds */
function zsh(cmds) {
  const list = cmds
    .filter(offered)
    .map((c) => `    '${c.name}:${sq(c.summary.replace(/:/g, " -"))}'`)
    .join("\n");
  const cases = cmds
    .map(
      (c) =>
        `    ${[c.name, ...(c.aliases ?? [])].join("|")}) ${takesServer(c) ? "[[ $PREFIX != -* ]] && _apidly_dyn servers server; " : ""}compadd -- ${[...subsOf(c), ...allFlags(c, cmds)].join(" ")} ;;`
    )
    .join("\n");
  return `#compdef apidly
# zsh completion for apidly. Add to ~/.zshrc:  source <(apidly completion zsh)
# Profile names, server ids and plan slugs come from \`apidly __complete\` (a short-lived local cache).
_apidly_dyn() {
  local -a w p
  local i=\${words[(I)--profile]}
  (( i > 0 )) && p=(--profile "\${words[i+1]}")
  w=(\${(f)"$(apidly __complete $1 $p 2>/dev/null)"})
  w=(\${w//:/\\:})
  w=(\${w//$'\\t'/:})
  (( \${#w} )) && _describe "$2" w
}
_apidly() {
  local -a cmds
  case "$words[CURRENT-1]" in
    --profile) _apidly_dyn profiles profile; return ;;
    --plan) _apidly_dyn plans plan; return ;;
  esac
  cmds=(
${list}
  )
  if (( CURRENT == 2 )); then
    _describe 'command' cmds
    return
  fi
  case "$words[2]" in
${cases}
    completion) compadd -- bash zsh fish ;;
  esac
}
(( $+functions[compdef] )) || { autoload -Uz compinit && compinit; }
compdef _apidly apidly`;
}

/** @param {import("./helpers.js").Command[]} cmds */
function fish(cmds) {
  const lines = [
    "# fish completion for apidly. Save to ~/.config/fish/completions/apidly.fish",
    "complete -c apidly -f",
  ];
  for (const c of cmds) {
    const names = [c.name, ...(c.aliases ?? [])];
    if (offered(c)) {
      for (const n of names) {
        lines.push(
          `complete -c apidly -n '__fish_use_subcommand' -a '${n}' -d '${sq(c.summary)}'`
        );
      }
    }
    if (subsOf(c).length) {
      lines.push(
        `complete -c apidly -n '__fish_seen_subcommand_from ${names.join(" ")}' -a '${subsOf(c).join(" ")}'`
      );
    }
    for (const f of allFlags(c, cmds)) {
      lines.push(
        `complete -c apidly -n '__fish_seen_subcommand_from ${names.join(" ")}' -l '${f.slice(2)}'`
      );
    }
  }
  lines.push(
    "complete -c apidly -n '__fish_seen_subcommand_from completion' -a 'bash zsh fish'",
    "# Profile names, server ids and plan slugs come from `apidly __complete` (a short-lived local cache).",
    "complete -c apidly -l profile -r -a '(apidly __complete profiles 2>/dev/null)'",
    "complete -c apidly -l plan -r -a '(apidly __complete plans (__fish_apidly_profile) 2>/dev/null)'",
    `complete -c apidly -n '__fish_seen_subcommand_from ${serverCommandNames(cmds).join(" ")}; and not string match -q -- "-*" (commandline -ct)' -a '(apidly __complete servers (__fish_apidly_profile) 2>/dev/null)'`
  );
  lines.splice(
    1,
    0,
    "function __fish_apidly_profile; set -l w (commandline -opc); set -l i (contains -i -- --profile $w); and echo --profile; and echo $w[(math $i + 1)]; end"
  );
  return lines.join("\n");
}

/** @param {() => import("./helpers.js").Command[]} getCommands lazy, because the list includes this command */
export function completionCommand(getCommands) {
  return /** @type {import("./helpers.js").Command} */ ({
    name: "completion",
    summary: "Print a shell completion script (bash, zsh or fish)",
    usage: ["apidly completion bash|zsh|fish"],
    subcommands: ["bash", "zsh", "fish"],
    anonymous: true,
    async run(ctx, { positionals }) {
      const shell = positionals[0];
      const cmds = getCommands().filter(
        (c) => c.name !== "completion" && c.name !== "__complete"
      );
      const scripts = { bash, zsh, fish };
      if (!(shell && shell in scripts) || positionals.length > 1) {
        throw new UsageError("Use `apidly completion bash`, `zsh` or `fish`.");
      }
      const script = scripts[/** @type {"bash"|"zsh"|"fish"} */ (shell)](cmds);
      // With --json / -o yaml the script is a field, so every command's structured output stays one document.
      if (ctx.output === "table") {
        ctx.out(script);
      } else {
        emit(ctx, { shell, script }, () => script);
      }
    },
  });
}

/**
 * Hidden: the dynamic words the completion scripts ask for (`apidly __complete profiles|servers|plans`). Prints one
 * word per line, `word<TAB>description`. Never fails loudly: a Tab must not print errors into the prompt.
 */
export function completeWordsCommand() {
  return /** @type {import("./helpers.js").Command} */ ({
    name: "__complete",
    summary: "Words for shell completion (used by the completion scripts)",
    usage: ["apidly __complete profiles|servers|plans"],
    hidden: true,
    anonymous: true,
    async run(ctx, { positionals }) {
      const kind = positionals[0];
      if (
        !(kind && COMPLETION_KINDS.includes(kind)) ||
        positionals.length > 1
      ) {
        throw new UsageError(
          "Use `apidly __complete profiles`, `servers` or `plans`."
        );
      }
      const words = await completionWords(
        /** @type {"profiles"|"servers"|"plans"} */ (kind),
        {
          env: ctx.env,
          profile: ctx.profile ?? DEFAULT_PROFILE,
          apiUrl: ctx.apiUrl,
          apiKey: ctx.apiKey,
          fetch: ctx.fetch,
        }
      );
      if (ctx.output === "table") {
        for (const w of words) {
          ctx.out(w);
        }
      } else {
        emit(ctx, { kind, words }, () => words.join("\n"));
      }
    },
  });
}
