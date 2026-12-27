/**
 * Puku documents its environment variables as `PUKU_*`, while the code keeps
 * upstream's `T3CODE_*` names. Entry points call this before anything reads the
 * environment: every `PUKU_<NAME>` is copied to `T3CODE_<NAME>`, and wins when
 * both are set. `UPCOMPUTER_<NAME>`, the name from before Puku, works too. See `docs/branding.md`.
 */
// Later prefixes win.
const ENV_PREFIXES = ["UPCOMPUTER_", "PUKU_"] as const;
const T3CODE_ENV_PREFIX = "T3CODE_";

export function applyUpcomputerEnvAliases<Env extends Record<string, string | undefined>>(
  env: Env,
): Env {
  for (const prefix of ENV_PREFIXES) {
    for (const [name, value] of Object.entries(env)) {
      if (!name.startsWith(prefix) || value === undefined) continue;
      (env as Record<string, string | undefined>)[
        `${T3CODE_ENV_PREFIX}${name.slice(prefix.length)}`
      ] = value;
    }
  }
  return env;
}
