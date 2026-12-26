// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-console, t3code/no-global-process-runtime -- A copy script run by hand: files, links, one child process and plain output.
/**
 * Copies what the relay needs into a folder of its own, with Node beside it, so the installed
 * relay runs from files only administrators can change. Nothing is downloaded.
 * Usage and options: docs/operations/own-connect-relay.md, "An administrator-owned copy".
 */
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

const repoRoot = NodePath.resolve(NodeURL.fileURLToPath(new URL("../../../", import.meta.url)));
const RELAY = "infra/relay";
const STORE = "node_modules/.pnpm/";
// Parts of the relay package that only tests, deploys and development use.
const RELAY_ONLY_FOR_DEVELOPMENT = ["testkit/", "stories/", "scripts/", "alchemy.run.ts"];
const TEST_FILE = /\.(?:test|spec|story|testkit)\.[cm]?[jt]sx?$/u;

const flags = new Set(process.argv.slice(2).filter((argument) => argument.startsWith("--")));
const [targetArgument] = process.argv.slice(2).filter((argument) => !argument.startsWith("--"));
if (targetArgument === undefined || !NodePath.isAbsolute(targetArgument)) {
  console.error(
    'Give the full path of the target folder, such as "C:\\Program Files\\UpComputerRelay".',
  );
  process.exit(1);
}
// The long form of a path. The links in the copy hold full paths, and the access check compares
// them with the folder they are in, so a short name such as PROGRA~1 must not get into them.
const longPath = (path: string): string =>
  NodeFS.existsSync(path)
    ? NodeFS.realpathSync.native(path)
    : NodePath.join(longPath(NodePath.dirname(path)), NodePath.basename(path));
const target = longPath(NodePath.resolve(targetArgument));
const appRoot = NodePath.join(target, "app");
const nodeDir = NodePath.join(target, "node");

const toPosix = (path: string) => path.split(NodePath.sep).join("/");
const relative = (path: string) => toPosix(NodePath.relative(repoRoot, path));
const git = (...args: ReadonlyArray<string>) =>
  NodeChildProcess.execFileSync("git", ["-C", repoRoot, ...args], {
    encoding: "utf8",
    maxBuffer: 256 * 1_048_576,
  });

// Every module file the relay's commands load, recorded by running them in this checkout. A
// workspace package lists more than the relay uses (the client runtime needs React Native), so
// only what is loaded is followed from there. A package from the store comes with all it requires.
const traceFile = NodePath.join(
  NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "relay-copy-")),
  "trace",
);
const TRACE_HOOK = `data:text/javascript,${encodeURIComponent(`
  import { registerHooks } from "node:module";
  import { appendFileSync } from "node:fs";
  registerHooks({
    resolve(specifier, context, nextResolve) {
      const result = nextResolve(specifier, context);
      if (result.url.startsWith("file:")) appendFileSync(process.env.RELAY_COPY_TRACE, result.url + "\\n");
      return result;
    },
  });
`)}`;
const relaySource = NodePath.join(repoRoot, RELAY, "src/nodeHost");
const trace = (...args: ReadonlyArray<string>) =>
  NodeChildProcess.spawnSync(process.execPath, ["--import", TRACE_HOOK, ...args], {
    cwd: NodePath.join(repoRoot, RELAY),
    env: { ...process.env, RELAY_COPY_TRACE: traceFile },
    stdio: "ignore",
  });
// An unknown command prints the usage after loading what every command shares.
trace(NodePath.join(relaySource, "bin.ts"), "list-modules");
const loadsEverything = trace(
  "--input-type=module",
  "-e",
  "await Promise.all(process.argv.slice(1).map((url) => import(url)))",
  ...["host.ts", "PgliteRelayDb.ts"].map(
    (file) => NodeURL.pathToFileURL(NodePath.join(relaySource, file)).href,
  ),
);
if (loadsEverything.status !== 0) {
  console.error("The relay does not load in this checkout. Run the install first.");
  process.exit(1);
}
const loaded = new Set(
  NodeFS.readFileSync(traceFile, "utf8")
    .split("\n")
    .filter((url) => url.length > 0)
    .map((url) => relative(NodeFS.realpathSync(NodeURL.fileURLToPath(url)))),
);
NodeFS.rmSync(NodePath.dirname(traceFile), { recursive: true, force: true });

const workspacePackages = new Set<string>();
const storeFolders = new Set<string>();
const links = new Map<string, string>();

// `node_modules/.pnpm/<package>/node_modules`: the package and the links to what it requires.
const storeFolderOf = (path: string) => path.split("/").slice(0, 4).join("/");

// What a package lists as its own dependencies always comes along, so a part of it that loads
// later still finds them. A peer (React, for a package that also has a React part) comes along
// only when something loaded it.
const peerLinks = new Map<string, string>();

function visitStoreFolder(folder: string) {
  if (storeFolders.has(folder)) return;
  storeFolders.add(folder);
  const required = new Set<string>();
  const found: Array<{ readonly name: string; readonly path: string }> = [];
  const visitEntries = (directory: string, scope: string) => {
    for (const entry of NodeFS.readdirSync(directory, { withFileTypes: true })) {
      const path = NodePath.join(directory, entry.name);
      const name = `${scope}${entry.name}`;
      if (entry.name === ".bin") continue;
      if (entry.isSymbolicLink()) {
        found.push({ name, path });
      } else if (entry.isDirectory() && entry.name.startsWith("@") && scope === "") {
        visitEntries(path, `${entry.name}/`);
      } else if (entry.isDirectory()) {
        const manifest = JSON.parse(
          NodeFS.readFileSync(NodePath.join(path, "package.json"), "utf8"),
        ) as Record<string, Record<string, string> | undefined>;
        for (const dependency of Object.keys({
          ...manifest.dependencies,
          ...manifest.optionalDependencies,
        })) {
          required.add(dependency);
        }
      }
    }
  };
  visitEntries(NodePath.join(repoRoot, folder), "");
  for (const { name, path } of found) {
    const to = relative(NodeFS.realpathSync(path));
    if (!required.has(name)) {
      peerLinks.set(relative(path), to);
      continue;
    }
    links.set(relative(path), to);
    if (to.startsWith(STORE)) visitStoreFolder(storeFolderOf(to));
  }
}

const workspacePackageOf = (file: string) => {
  let folder = NodePath.posix.dirname(file);
  while (folder !== "." && !NodeFS.existsSync(NodePath.join(repoRoot, folder, "package.json"))) {
    folder = NodePath.posix.dirname(folder);
  }
  return folder;
};

for (const file of loaded) {
  if (file.startsWith(STORE)) visitStoreFolder(storeFolderOf(file));
  else if (!file.startsWith("..")) workspacePackages.add(workspacePackageOf(file));
}
for (const [from, to] of peerLinks) {
  if (storeFolders.has(storeFolderOf(to))) links.set(from, to);
}
// A workspace package reaches a package through its own `node_modules`: keep the links that lead
// to something copied.
for (const folder of workspacePackages) {
  const modules = NodePath.join(repoRoot, folder, "node_modules");
  const names = NodeFS.existsSync(modules)
    ? NodeFS.readdirSync(modules).flatMap((name) =>
        name.startsWith("@")
          ? NodeFS.readdirSync(NodePath.join(modules, name)).map((child) => `${name}/${child}`)
          : [name],
      )
    : [];
  for (const name of names) {
    const link = NodePath.join(modules, name);
    if (!NodeFS.lstatSync(link).isSymbolicLink()) continue;
    const to = relative(NodeFS.realpathSync(link));
    if (storeFolders.has(storeFolderOf(to)) || workspacePackages.has(to)) {
      links.set(relative(link), to);
    }
  }
}

const sources = [...workspacePackages].flatMap((folder) =>
  git("ls-files", "-z", "--cached", "--others", "--exclude-standard", "--", folder)
    .split("\0")
    .filter((file) => file.length > 0 && !TEST_FILE.test(file))
    .filter((file) => NodeFS.existsSync(NodePath.join(repoRoot, file)))
    .filter(
      (file) =>
        folder !== RELAY ||
        !RELAY_ONLY_FOR_DEVELOPMENT.some((part) => file.startsWith(`${RELAY}/${part}`)),
    ),
);
const uncommitted = git("status", "--porcelain", "--", ...workspacePackages).trim();
if (uncommitted !== "" && !flags.has("--allow-uncommitted")) {
  console.error(
    `These files differ from the last commit. Commit them, or pass --allow-uncommitted:\n${uncommitted}`,
  );
  process.exit(1);
}

for (const folder of [appRoot, nodeDir]) {
  if (!NodeFS.existsSync(folder)) continue;
  if (!flags.has("--replace")) {
    console.error(`'${folder}' exists. Stop the relay and pass --replace to make the copy again.`);
    process.exit(1);
  }
  NodeFS.rmSync(folder, { recursive: true, force: true });
}

const copyFile = (file: string) => {
  const to = NodePath.join(appRoot, file);
  NodeFS.mkdirSync(NodePath.dirname(to), { recursive: true });
  NodeFS.copyFileSync(NodePath.join(repoRoot, file), to);
};
for (const file of sources) copyFile(file);
for (const folder of storeFolders) {
  const copyPackages = (directory: string) => {
    for (const entry of NodeFS.readdirSync(NodePath.join(repoRoot, directory), {
      withFileTypes: true,
    })) {
      const path = `${directory}/${entry.name}`;
      if (entry.name === ".bin" || entry.isSymbolicLink() || !entry.isDirectory()) continue;
      if (entry.name.startsWith("@")) copyPackages(path);
      else {
        // A link inside a package is a test fixture: left out, so nothing in the copy points elsewhere.
        // Fixture folders can also have paths too long for the Windows access check to read.
        NodeFS.cpSync(NodePath.join(repoRoot, path), NodePath.join(appRoot, path), {
          recursive: true,
          filter: (source) =>
            !NodeFS.lstatSync(source).isSymbolicLink() &&
            !toPosix(source).endsWith("/test/fixtures"),
        });
      }
    }
  };
  copyPackages(folder);
}
for (const [from, to] of links) {
  const path = NodePath.join(appRoot, from);
  NodeFS.mkdirSync(NodePath.dirname(path), { recursive: true });
  // A junction holds a full path, so each one is made again to point inside the copy.
  NodeFS.symlinkSync(NodePath.join(appRoot, to), path, "junction");
}

NodeFS.mkdirSync(nodeDir, { recursive: true });
const node = NodePath.join(nodeDir, NodePath.basename(process.execPath));
NodeFS.copyFileSync(process.execPath, node);
NodeFS.writeFileSync(
  NodePath.join(appRoot, "COPIED-FROM.txt"),
  [
    `commit ${git("rev-parse", "HEAD").trim()}${uncommitted === "" ? "" : " with uncommitted changes"}`,
    `node ${process.version}`,
    "",
  ].join("\n"),
);

// Files the built-in Administrator account makes belong to that account, which the access check
// refuses. Give them to the Administrators group, with only the access the target folder passes on.
if (NodeOS.platform() === "win32") {
  const icacls = NodePath.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "icacls.exe");
  for (const step of [["/setowner", "*S-1-5-32-544"], ["/reset"]]) {
    const { status } = NodeChildProcess.spawnSync(icacls, [target, ...step, "/T", "/L", "/Q"], {
      stdio: ["ignore", "ignore", "inherit"],
    });
    if (status !== 0) {
      console.error(
        `The access to '${target}' could not be set. Run this from an elevated terminal.`,
      );
      process.exit(1);
    }
  }
}

// Loads every module the relay loads, from the copy, with the copied Node.
const relayDir = NodePath.join(appRoot, RELAY);
const host = NodeURL.pathToFileURL(NodePath.join(relayDir, "src/nodeHost/host.ts")).href;
const copyLoads = NodeChildProcess.spawnSync(
  node,
  ["--input-type=module", "-e", "await import(process.argv[1])", host],
  { cwd: relayDir, encoding: "utf8", stdio: ["ignore", "ignore", "pipe"] },
);
if (copyLoads.status !== 0) {
  console.error(`The copy does not load:\n${copyLoads.stderr}`);
  process.exit(1);
}
console.log(
  [
    `Copied ${sources.length} source files and ${storeFolders.size} packages to ${appRoot}`,
    `Node ${process.version} is ${node}`,
    `Scripts: ${NodePath.join(relayDir, "windows")}`,
  ].join("\n"),
);
