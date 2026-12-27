// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-console -- A plain file pass over the working tree that reports what it changed.
/**
 * Rewrites the Up.computer name, links and ids that a merge from krl-gr/upcomputer brings in to
 * Puku. Idempotent. Run it after `apply-branding.ts`; `--check` fails instead of writing.
 * See docs/branding.md.
 */
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

import { listTrackedFiles } from "./lib/branding.ts";
import { isPukuFile, toPuku } from "./lib/puku.ts";

const repoRoot = NodePath.dirname(NodePath.dirname(NodeURL.fileURLToPath(import.meta.url)));
const checkOnly = process.argv.includes("--check");

const stale: string[] = [];
for (const path of listTrackedFiles(repoRoot).filter(isPukuFile)) {
  const absolutePath = NodePath.join(repoRoot, path);
  if (!NodeFS.lstatSync(absolutePath, { throwIfNoEntry: false })?.isFile()) continue;
  const text = NodeFS.readFileSync(absolutePath, "utf8");
  const renamed = toPuku(text, path);
  if (renamed === text) continue;
  stale.push(path);
  if (!checkOnly) NodeFS.writeFileSync(absolutePath, renamed);
}
if (checkOnly && stale.length > 0) {
  console.error(`apply-puku: run node scripts/apply-puku.ts. The old name is in:`);
  for (const path of stale) console.error(`  ${path}`);
  process.exitCode = 1;
} else {
  console.log(`apply-puku: ${stale.length} file(s) ${checkOnly ? "to change" : "changed"}.`);
}
