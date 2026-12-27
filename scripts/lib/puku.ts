import { isScannedFile } from "./branding.ts";

/**
 * Puku is Up.computer (krl-gr/upcomputer) under its own name. What users see, the app ids, the
 * URL schemes and the home folder say Puku; code names, storage keys and file names stay, so
 * merges stay cheap. See docs/branding.md.
 */

/** Licenses name their authors, credits name the project this one came from, and these files hold the rules. */
const KEPT_FILES = [
  /(^|\/)LICENSE(\.|$)/,
  /^README\.md$/,
  /^docs\/branding\.md$/,
  // Up.computer's own websites, which we do not deploy.
  /^apps\/(marketing|docs)\//,
  /^scripts\/(apply-puku\.ts|lib\/puku\.ts|lib\/puku\.test\.ts)$/,
  /\/(fixtures|replays)\//,
  /^patches\//,
  /\.(ndjson|jsonl|sqlite)$/,
] as const;

export function isPukuFile(path: string): boolean {
  return isScannedFile(path) && !KEPT_FILES.some((pattern) => pattern.test(path));
}

const TRANSLATED_CATALOG = /\/i18n\/translations\/(?!en\.json$)[\w-]+\.json$/;

const CLI_SUBCOMMANDS =
  "help|serve|start|app|pair|auth|environment|browser|project|thread|remote|status|service|update|uninstall|theme|cutover-v1|tasks|trace|doctor|policy|triage|connect";

type Rule = readonly [pattern: RegExp, replacement: string];

// "an Up.computer thread", also with the article before a quote, a tag's end or bold text.
const ARTICLE_RULE: Rule = [
  /(?<![A-Za-z])([Aa])n(\s+[`*"“]{0,2})(?=(?:Up\\{0,2}\.computer|UpComputer)(?![A-Za-z0-9_]))/g,
  "$1$2",
];

const RULES: ReadonlyArray<Rule> = [
  // Addresses, before the name itself.
  [/\bsupport@up\.computer\b/g, "support@zekohost.com"],
  [/\bnoreply@up\.computer\b/g, "noreply@zekohost.com"],
  [/(?<![\w.@-])((?:latest\.|nightly\.)?app)\.up\.computer\b/g, "$1.zekohost.com"],
  [/(?<![\w.@/-])up\.computer\/download\b/g, "github.com/Mans230/puku/releases"],
  [/https:\/\/up\.computer\/download\b/g, "https://github.com/Mans230/puku/releases"],
  [
    /https:\/\/up\.computer\/privacy\b/g,
    "https://github.com/Mans230/puku/blob/main/docs/user/privacy.md",
  ],
  [/https:\/\/up\.computer(?![\w-])/g, "https://github.com/Mans230/puku"],
  // A numbered issue, pull request or commit stays where it was filed.
  [
    // The workflows' `github.repository ==` guards keep Up.computer's release and deploy jobs off here.
    /(?<!github\.repository == ')\b(?:krl-gr|Mans230)\/upcomputer(?!\/(?:pull|issues|commit|discussions)\/[0-9a-f]|#\d|[\w-])/g,
    "Mans230/puku",
  ],
  // Ids, schemes and folders.
  [/\bcomputer(\\{0,2})\.up\\{0,2}\.upcomputer(?![\w])/g, "com$1.zekohost$1.puku"],
  [/\bcomputer-up-upcomputer\b/g, "com-zekohost-puku"],
  [/(?<![\w-])upcomputer((?:-dev|-preview|-localtest)?:\/\/)/g, "puku$1"],
  [/(?<![\w\])}*])(\\{0,2})\.upcomputer(?=(?:-local-test|-demo)?(?![\w.-]))/g, "$1.puku"],
  // French: "d'Up.computer".
  [/\b([dD])['’](?=Up\.computer)/g, "$1e "],
  // The name.
  [/(?<![A-Za-z0-9_])Up\\{0,2}\.computer(?![A-Za-z0-9_])/g, "Puku"],
  [/(?<=\\[nrt])Up\.computer(?![A-Za-z0-9_])/g, "Puku"],
  [/(?<![A-Za-z0-9_$/\\.])UpComputer(?![A-Za-z0-9_])/g, "Puku"],
  // The command the desktop app installs.
  [/`up`/g, "`puku`"],
  [
    /\bup command\b(?=[^.]*(?:\bunavailable|\bstate|\bdirectly|\bneeds|\bfirst|\balready|\bin place|\bto Settings|\bon first|\bin Settings|\bwithout the shell)|\*\*|"|`|\s+such)/g,
    "puku command",
  ],
  [/\b((?:equivalent to|set) `?)UPCOMPUTER_(?=[A-Z])/g, "$1PUKU_"],
  [new RegExp(`\\b([Aa])n (\\\\?[\`"'])up(?= (?:${CLI_SUBCOMMANDS})\\b)`, "g"), "$1 $2puku"],
  [
    new RegExp(
      `(?<=[\`"'([>]|\\$ |sudo |^\\s*)up(?= (?:${CLI_SUBCOMMANDS})\\b| --help\\b| \\./)`,
      "gm",
    ),
    "puku",
  ],
];

export function toPuku(text: string, path = ""): string {
  const rules = TRANSLATED_CATALOG.test(path) ? RULES : [ARTICLE_RULE, ...RULES];
  return rules.reduce((current, [pattern, to]) => current.replace(pattern, to), text);
}
