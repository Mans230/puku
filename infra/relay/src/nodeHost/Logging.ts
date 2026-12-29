// oxlint-disable effecttsgo/node-builtin-import -- Log files are appended and rotated synchronously so a crash loses no line.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";

export interface LogFileSettings {
  readonly directory: string;
  readonly maxFileBytes: number;
  /** Rotated files kept besides the current one. */
  readonly keepFiles: number;
}

const LOG_FILE = "relay.log";

// Applied to every line before it leaves the process: the relay handles bearer tokens, signed
// proofs, tunnel connector tokens and account addresses, and an error message may quote any of them.
const SCRUBBERS: ReadonlyArray<readonly [RegExp, string]> = [
  [/eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]*/gu, "[redacted-jwt]"],
  [/\b(Bearer|DPoP|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/giu, "$1 [redacted]"],
  [/\b(sk|pk|whsec)_(live|test)?_?[A-Za-z0-9+/=_-]{8,}/gu, "[redacted-key]"],
  [/-----BEGIN [A-Z ]+-----[\s\S]*?-----END [A-Z ]+-----/gu, "[redacted-pem]"],
  [/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/gu, "[redacted-email]"],
  [
    /("?(?:[A-Za-z0-9_.-]*(?:token|secret|signature|hook[-_]?id|password|credential|authorization|cookie|apikey|api_key)[A-Za-z0-9_.-]*)"?\s*[:=]\s*)"(?:[^"\\]|\\.)*"/giu,
    '$1"[redacted]"',
  ],
  [/(\/(?:hooks\/[A-Za-z0-9_-]+|bot-hooks))\/[^\s"?]+/giu, "$1/[redacted]"],
  // Query strings carry webhook tokens and sign-in codes, and say nothing the path does not.
  [/((?:https?:\/\/|\/)[^\s"'?#\\]*)\?[^\s"'\\]+/gu, "$1?[redacted]"],
];

export const scrubLogLine = (line: string): string =>
  SCRUBBERS.reduce((text, [pattern, replacement]) => text.replace(pattern, replacement), line);

const rotate = (settings: LogFileSettings, path: string) => {
  for (let index = settings.keepFiles; index >= 1; index--) {
    const from = index === 1 ? path : `${path}.${index - 1}`;
    if (!NodeFS.existsSync(from)) continue;
    if (index === settings.keepFiles) NodeFS.rmSync(`${path}.${index}`, { force: true });
    NodeFS.renameSync(from, `${path}.${index}`);
  }
  if (settings.keepFiles < 1) NodeFS.rmSync(path, { force: true });
};

type LogWriter = (line: string) => void;

/**
 * Appends scrubbed JSON lines to `relay.log`, rotating by size. It counts the bytes it wrote, so
 * a process makes one writer and shares it: two would rotate the same file against each other.
 */
export const makeLogFile = (settings: LogFileSettings): LogWriter => {
  NodeFS.mkdirSync(settings.directory, { recursive: true, mode: 0o700 });
  const path = NodePath.join(settings.directory, LOG_FILE);
  let size = NodeFS.existsSync(path) ? NodeFS.statSync(path).size : 0;
  return (line: string) => {
    const scrubbed = `${scrubLogLine(line)}\n`;
    try {
      if (size > 0 && size + Buffer.byteLength(scrubbed) > settings.maxFileBytes) {
        rotate(settings, path);
        size = 0;
      }
      NodeFS.appendFileSync(path, scrubbed, { mode: 0o600 });
      size += Buffer.byteLength(scrubbed);
    } catch {
      // A full disk or a locked file must not take the relay down with it.
    }
  };
};

/** Replaces the default loggers: scrubbed JSON lines to the given log file and to standard output. */
export const layer = (write: LogWriter) =>
  Logger.layer([
    Logger.make((options) => {
      const line = Logger.formatJson.log(options);
      write(line);
      process.stdout.write(`${scrubLogLine(line)}\n`);
    }),
  ]);

export const layerConsoleOnly = Layer.suspend(() =>
  Logger.layer([
    Logger.make((options) => {
      process.stdout.write(`${scrubLogLine(Logger.formatJson.log(options))}\n`);
    }),
  ]),
);
