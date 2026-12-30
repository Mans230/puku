// oxlint-disable-next-line effecttsgo/node-builtin-import -- Stdio RPC owns the child's pipes and escalates termination by PID.
import * as NodeChildProcess from "node:child_process";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Launch approvals require a synchronous SHA-256 digest.
import * as NodeCrypto from "node:crypto";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import {
  BOT_MCP_KILL_GRACE_MS,
  BOT_MCP_MAX_STDOUT_MESSAGE_BYTES,
  BOT_MCP_STDERR_CAPTURE_BYTES,
  botMcpError,
  createBotMcpClient,
  hasDisallowedControlChars,
  isPlainObject,
  parseJsonRpcError,
  performBotMcpHandshake,
  resolveTimeoutMs,
  toBotMcpError,
  type BotMcpClientCoreOptions,
  type BotMcpError,
  type BotMcpStdioClient,
  type BotMcpStdioConfig,
} from "./BotMcpTypes.ts";

export interface BotMcpStdioLaunchDigestInput {
  readonly command: string;
  readonly args?: ReadonlyArray<string>;
  readonly cwd?: string | null;
  readonly envKeys?: ReadonlyArray<string>;
}

// Hash environment key names alone so rotating secret values preserves launch approval.
export const computeStdioLaunchDigest = (input: BotMcpStdioLaunchDigestInput): string => {
  const payload = JSON.stringify({
    version: 1,
    command: input.command,
    args: input.args === undefined ? [] : [...input.args],
    cwd: typeof input.cwd === "string" && input.cwd.length > 0 ? input.cwd : null,
    envKeys: [...new Set(input.envKeys ?? [])].sort(),
  });
  return NodeCrypto.createHash("sha256").update(payload, "utf8").digest("hex");
};

export const computeStdioConfigDigest = (
  config: Pick<BotMcpStdioConfig, "command" | "args" | "cwd" | "env">,
): string =>
  computeStdioLaunchDigest({
    command: config.command,
    args: config.args ?? [],
    cwd: config.cwd ?? null,
    envKeys: Object.keys(config.env ?? {}),
  });

const stdioEnvironment = (
  explicitEnv: Readonly<Record<string, string>>,
  parent: NodeJS.ProcessEnv,
  windows: boolean,
): Record<string, string> => {
  const env = Object.create(null) as Record<string, string>;
  const setFromParent = (key: string, value: string | undefined): void => {
    if (typeof value === "string" && value.length > 0) env[key] = value;
  };

  setFromParent("PATH", parent.PATH ?? parent.Path);
  setFromParent("HOME", parent.HOME);
  if (windows) {
    setFromParent("USERPROFILE", parent.USERPROFILE);
    setFromParent("SYSTEMROOT", parent.SYSTEMROOT ?? parent.SystemRoot);
  }
  setFromParent("TEMP", parent.TEMP);
  setFromParent("TMP", parent.TMP);

  for (const [key, value] of Object.entries(explicitEnv)) {
    if (windows) {
      // Windows treats different spellings of the same key as one variable.
      const lower = key.toLowerCase();
      for (const existing of Object.keys(env)) {
        if (existing.toLowerCase() === lower) delete env[existing];
      }
    }
    env[key] = value;
  }
  return env;
};

export const buildBotMcpStdioEnv = (
  explicitEnv: Readonly<Record<string, string>> = {},
): Record<string, string> =>
  stdioEnvironment(
    explicitEnv,
    HostProcess.Environment.defaultValue(),
    HostProcess.Platform.defaultValue() === "win32",
  );

interface PreparedStdioLaunch {
  readonly command: string;
  readonly args: ReadonlyArray<string>;
  readonly cwd: string | undefined;
  readonly env: Record<string, string>;
  readonly timeoutMs: number;
  readonly killGraceMs: number;
}

const prepareStdioLaunch = Effect.fn("BotMcpStdio.prepareLaunch")(function* (
  config: BotMcpStdioConfig,
): Effect.fn.Return<PreparedStdioLaunch, BotMcpError> {
  if (config.transport !== "stdio") {
    return yield* botMcpError("invalid_config", "Expected a stdio MCP configuration");
  }
  if (typeof config.command !== "string" || config.command.trim().length === 0) {
    return yield* botMcpError("invalid_command", "Stdio MCP command must be non-empty");
  }
  if (hasDisallowedControlChars(config.command)) {
    return yield* botMcpError(
      "invalid_command",
      "Stdio MCP command must not contain control characters",
    );
  }
  const args = config.args ?? [];
  if (!Array.isArray(args)) {
    return yield* botMcpError("invalid_command", "Stdio MCP args must be an array");
  }
  for (const arg of args) {
    if (typeof arg !== "string") {
      return yield* botMcpError("invalid_command", "Stdio MCP args must be strings");
    }
    if (hasDisallowedControlChars(arg)) {
      return yield* botMcpError(
        "invalid_command",
        "Stdio MCP arguments must not contain control characters",
      );
    }
  }
  const cwd = config.cwd;
  if (cwd !== undefined) {
    if (typeof cwd !== "string" || cwd.trim().length === 0 || hasDisallowedControlChars(cwd)) {
      return yield* botMcpError("invalid_config", "Stdio MCP working directory is invalid");
    }
  }
  const explicitEnv: Record<string, string> = {};
  if (config.env !== undefined) {
    if (!isPlainObject(config.env)) {
      return yield* botMcpError("invalid_config", "Stdio MCP env must be an object");
    }
    for (const [key, value] of Object.entries(config.env)) {
      if (key.length === 0 || key.includes("=") || hasDisallowedControlChars(key)) {
        return yield* botMcpError(
          "invalid_config",
          "Stdio MCP environment variable names are invalid",
        );
      }
      if (typeof value !== "string" || value.includes("\u0000")) {
        return yield* botMcpError(
          "invalid_config",
          "Stdio MCP environment variable values must be strings",
        );
      }
      explicitEnv[key] = value;
    }
  }
  return {
    command: config.command,
    args: [...args],
    cwd,
    env: stdioEnvironment(
      explicitEnv,
      yield* HostProcess.Environment,
      yield* HostProcess.isWindows,
    ),
    timeoutMs: resolveTimeoutMs(config.timeoutMs),
    killGraceMs:
      typeof config.killGraceMs === "number" &&
      Number.isFinite(config.killGraceMs) &&
      config.killGraceMs >= 0
        ? Math.floor(config.killGraceMs)
        : BOT_MCP_KILL_GRACE_MS,
  };
});

interface PendingRequest {
  readonly resolve: (value: unknown) => void;
  readonly reject: (error: BotMcpError) => void;
  readonly timer: NodeJS.Timeout;
}

interface StdioSession {
  readonly pid: number | undefined;
  readonly request: (
    method: string,
    params: Readonly<Record<string, unknown>> | undefined,
  ) => Promise<unknown>;
  readonly notify: (method: string, params?: Readonly<Record<string, unknown>>) => Promise<void>;
  readonly closeEffect: Effect.Effect<void>;
  readonly isExited: () => boolean;
  readonly stderrCapture: () => string;
}

const appendCapped = (current: Buffer, chunk: Buffer, maxBytes: number): Buffer => {
  if (chunk.length >= maxBytes) return Buffer.from(chunk.subarray(chunk.length - maxBytes));
  if (current.length === 0) return Buffer.from(chunk);
  const combined = Buffer.concat([current, chunk]);
  return combined.length > maxBytes
    ? Buffer.from(combined.subarray(combined.length - maxBytes))
    : combined;
};

const spawnStdioSession = (launch: PreparedStdioLaunch): Promise<StdioSession> =>
  new Promise<StdioSession>((resolveSession, rejectSession) => {
    let child: NodeChildProcess.ChildProcessWithoutNullStreams;
    try {
      child = NodeChildProcess.spawn(launch.command, [...launch.args], {
        ...(launch.cwd !== undefined ? { cwd: launch.cwd } : {}),
        env: launch.env,
        shell: false,
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true,
      });
    } catch (error) {
      rejectSession(
        botMcpError("spawn_failed", "Failed to start MCP stdio server", { cause: error }),
      );
      return;
    }

    const pending = new Map<string, PendingRequest>();
    let nextId = 1;
    let stdoutBuffer: Buffer = Buffer.alloc(0);
    let stderrBuffer: Buffer = Buffer.alloc(0);
    let closing = false;
    let exited = false;
    let spawnError: BotMcpError | undefined;
    let fatalError: BotMcpError | undefined;
    let exitSummary = "";
    let exitWaiters: Array<() => void> = [];
    let closePromise: Promise<void> | undefined;
    const timeoutMs = launch.timeoutMs;
    const killGraceMs = launch.killGraceMs;

    const stderrCapture = (): string => stderrBuffer.toString("utf8");
    const stderrSnippet = (): string => {
      const text = stderrCapture().trim();
      if (text.length === 0) return "";
      const clipped = text.length > 1024 ? text.slice(text.length - 1024) : text;
      return `; stderr: ${clipped}`;
    };
    const closedError = (): BotMcpError => {
      if (fatalError !== undefined) return fatalError;
      if (spawnError !== undefined) return spawnError;
      if (closing) return botMcpError("closed", "MCP stdio client is closed");
      if (exited) {
        return botMcpError(
          "closed",
          `MCP stdio server exited${exitSummary.length > 0 ? ` (${exitSummary})` : ""}${stderrSnippet()}`,
        );
      }
      return botMcpError("closed", "MCP stdio transport is closed");
    };
    const rejectAllPending = (error: BotMcpError): void => {
      for (const [key, entry] of pending) {
        pending.delete(key);
        clearTimeout(entry.timer);
        entry.reject(error);
      }
    };
    const writeMessage = (message: unknown): Promise<void> =>
      new Promise<void>((resolveWrite, rejectWrite) => {
        if (closing || exited || fatalError !== undefined) {
          rejectWrite(closedError());
          return;
        }
        const line = `${JSON.stringify(message)}\n`;
        try {
          child.stdin.write(line, "utf8", (error) => {
            if (error) {
              rejectWrite(toBotMcpError(error, "closed", "Failed to write to MCP stdio server"));
              return;
            }
            resolveWrite();
          });
        } catch (error) {
          rejectWrite(toBotMcpError(error, "closed", "Failed to write to MCP stdio server"));
        }
      });

    const settleResponse = (idKey: string, message: Record<string, unknown>): void => {
      const entry = pending.get(idKey);
      if (entry === undefined) return;
      pending.delete(idKey);
      clearTimeout(entry.timer);
      if (message.error !== undefined) {
        const rpcError = parseJsonRpcError(message.error);
        if (rpcError === undefined) {
          entry.reject(
            botMcpError("protocol_error", "MCP server returned a malformed JSON-RPC error"),
          );
          return;
        }
        entry.reject(
          botMcpError("rpc_error", `MCP error ${rpcError.code}: ${rpcError.message}`, {
            rpcCode: rpcError.code,
          }),
        );
        return;
      }
      entry.resolve(message.result);
    };

    const closeProcess = (): Promise<void> => {
      if (closePromise !== undefined) return closePromise;
      closing = true;
      rejectAllPending(closedError());
      try {
        child.stdin.end();
      } catch {
        // The process may already have closed its pipe.
      }
      closePromise = new Promise<void>((resolveClose) => {
        if (exited || child.exitCode !== null || child.signalCode !== null) {
          exited = true;
          resolveClose();
          return;
        }
        let settled = false;
        let killTimer: NodeJS.Timeout | undefined;
        let hardTimer: NodeJS.Timeout | undefined;
        const finish = (): void => {
          if (settled) return;
          settled = true;
          if (killTimer !== undefined) clearTimeout(killTimer);
          if (hardTimer !== undefined) clearTimeout(hardTimer);
          exitWaiters = exitWaiters.filter((waiter) => waiter !== finish);
          resolveClose();
        };
        exitWaiters.push(finish);
        // oxlint-disable-next-line effecttsgo/global-timers -- Node's unref() keeps the SIGKILL deadline from delaying host shutdown.
        killTimer = setTimeout(() => {
          if (settled) return;
          try {
            child.kill("SIGKILL");
          } catch {
            // Process already gone.
          }
          // oxlint-disable-next-line effecttsgo/global-timers -- The final exit deadline also needs Node's unref().
          hardTimer = setTimeout(finish, 1_000);
          hardTimer.unref();
        }, killGraceMs);
        killTimer.unref();
        try {
          child.kill("SIGTERM");
        } catch {
          finish();
        }
      });
      return closePromise;
    };

    const failFatal = (error: BotMcpError): void => {
      if (fatalError === undefined) fatalError = error;
      rejectAllPending(error);
      void closeProcess();
    };

    const handleStdoutLine = (line: string): void => {
      if (fatalError !== undefined) return;
      const trimmed = line.trim();
      if (trimmed.length === 0) return;
      let parsed: unknown;
      try {
        parsed = JSON.parse(trimmed);
      } catch (error) {
        failFatal(
          botMcpError("protocol_error", "MCP stdio server wrote invalid JSON to stdout", {
            cause: error,
          }),
        );
        return;
      }
      if (!isPlainObject(parsed)) {
        failFatal(botMcpError("protocol_error", "MCP stdio server wrote a non-object message"));
        return;
      }
      const hasMethod = typeof parsed.method === "string";
      if (hasMethod) {
        if (typeof parsed.id === "number" || typeof parsed.id === "string") {
          const response =
            parsed.method === "ping"
              ? { jsonrpc: "2.0", id: parsed.id, result: {} }
              : {
                  jsonrpc: "2.0",
                  id: parsed.id,
                  error: { code: -32601, message: "Method not found" },
                };
          writeMessage(response).catch(() => {
            // A failed reply is surfaced through process exit handling.
          });
        }
        return;
      }
      if ("result" in parsed || "error" in parsed) {
        const id = parsed.id;
        if (typeof id === "number" || typeof id === "string") {
          settleResponse(String(id), parsed);
          return;
        }
      }
      failFatal(botMcpError("protocol_error", "MCP stdio server wrote an unrecognized message"));
    };

    const consumeStdout = (chunk: Buffer): void => {
      if (fatalError !== undefined) return;
      stdoutBuffer = stdoutBuffer.length === 0 ? chunk : Buffer.concat([stdoutBuffer, chunk]);
      let newlineIndex = stdoutBuffer.indexOf(0x0a);
      while (newlineIndex !== -1) {
        let lineBuffer = stdoutBuffer.subarray(0, newlineIndex);
        if (lineBuffer.length > 0 && lineBuffer[lineBuffer.length - 1] === 0x0d) {
          lineBuffer = lineBuffer.subarray(0, lineBuffer.length - 1);
        }
        stdoutBuffer = stdoutBuffer.subarray(newlineIndex + 1);
        if (lineBuffer.length > BOT_MCP_MAX_STDOUT_MESSAGE_BYTES) {
          failFatal(
            botMcpError(
              "buffer_overflow",
              `MCP stdio message exceeded ${BOT_MCP_MAX_STDOUT_MESSAGE_BYTES} bytes`,
            ),
          );
          return;
        }
        handleStdoutLine(lineBuffer.toString("utf8"));
        if (fatalError !== undefined) return;
        newlineIndex = stdoutBuffer.indexOf(0x0a);
      }
      if (stdoutBuffer.length > BOT_MCP_MAX_STDOUT_MESSAGE_BYTES) {
        failFatal(
          botMcpError(
            "buffer_overflow",
            `MCP stdio message exceeded ${BOT_MCP_MAX_STDOUT_MESSAGE_BYTES} bytes`,
          ),
        );
      }
    };

    const markExited = (code: number | null, signal: NodeJS.Signals | null): void => {
      if (exited) return;
      exited = true;
      const parts: string[] = [];
      if (code !== null) parts.push(`code ${code}`);
      if (signal !== null) parts.push(`signal ${signal}`);
      if (parts.length > 0) exitSummary = parts.join(", ");
      if (!closing) closing = true;
      rejectAllPending(closedError());
      const waiters = exitWaiters;
      exitWaiters = [];
      for (const waiter of waiters) waiter();
    };

    child.stdin.on("error", () => {
      // EPIPE after the child exits is reported through pending request rejection.
    });
    child.stdout.on("error", () => {});
    child.stderr.on("error", () => {});
    child.on("error", (error) => {
      spawnError = botMcpError("spawn_failed", "Failed to start MCP stdio server", {
        cause: error,
      });
      if (child.pid === undefined) markExited(null, null);
      rejectAllPending(spawnError);
    });
    child.stdout.on("data", (chunk: Buffer | string) => {
      consumeStdout(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    });
    child.stderr.on("data", (chunk: Buffer | string) => {
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      stderrBuffer = appendCapped(stderrBuffer, buffer, BOT_MCP_STDERR_CAPTURE_BYTES);
    });
    child.on("exit", (code, signal) => markExited(code, signal));
    child.on("close", (code, signal) => markExited(code, signal));

    const request = (
      method: string,
      params: Readonly<Record<string, unknown>> | undefined,
    ): Promise<unknown> => {
      if (closing || exited || fatalError !== undefined || spawnError !== undefined) {
        return Promise.reject(closedError());
      }
      const id = nextId;
      nextId += 1;
      const key = String(id);
      return new Promise<unknown>((resolveRequest, rejectRequest) => {
        // oxlint-disable-next-line effecttsgo/global-timers -- The child pipe callbacks cancel the deadline for each JSON-RPC id.
        const timer = setTimeout(() => {
          const entry = pending.get(key);
          if (entry === undefined) return;
          pending.delete(key);
          entry.reject(
            botMcpError("timeout", `MCP request ${method} timed out after ${timeoutMs}ms`),
          );
        }, timeoutMs);
        pending.set(key, { resolve: resolveRequest, reject: rejectRequest, timer });
        const message: Record<string, unknown> = {
          jsonrpc: "2.0",
          id,
          method,
          ...(params !== undefined ? { params } : {}),
        };
        writeMessage(message).catch((error: unknown) => {
          const entry = pending.get(key);
          if (entry === undefined) return;
          pending.delete(key);
          clearTimeout(entry.timer);
          entry.reject(toBotMcpError(error, "closed", "Failed to write to MCP stdio server"));
        });
      });
    };

    const notify = (method: string, params?: Readonly<Record<string, unknown>>): Promise<void> => {
      if (closing || exited || fatalError !== undefined || spawnError !== undefined) {
        return Promise.reject(closedError());
      }
      return writeMessage({
        jsonrpc: "2.0",
        method,
        ...(params !== undefined ? { params } : {}),
      });
    };

    const closeEffect = Effect.promise(() => closeProcess());
    const session: StdioSession = {
      pid: child.pid,
      request,
      notify,
      closeEffect,
      isExited: () => exited,
      stderrCapture,
    };
    resolveSession(session);
  });

export const makeBotMcpStdioClient = Effect.fn("BotMcpStdio.connect")(function* (
  config: BotMcpStdioConfig,
): Effect.fn.Return<BotMcpStdioClient, BotMcpError> {
  const launch = yield* prepareStdioLaunch(config);
  const session = yield* Effect.tryPromise({
    try: () => spawnStdioSession(launch),
    catch: (error) => toBotMcpError(error, "spawn_failed", "Failed to start MCP stdio server"),
  });

  const coreOptions: BotMcpClientCoreOptions = {
    transport: "stdio",
    request: (method, params) =>
      Effect.tryPromise({
        try: () => session.request(method, params),
        catch: (error) => toBotMcpError(error, "unknown", `MCP stdio request ${method} failed`),
      }),
    notify: (method, params) =>
      Effect.tryPromise({
        try: () => session.notify(method, params),
        catch: (error) =>
          toBotMcpError(error, "unknown", `MCP stdio notification ${method} failed`),
      }),
    close: () => session.closeEffect,
  };

  yield* performBotMcpHandshake(coreOptions.request, coreOptions.notify).pipe(
    Effect.onError(coreOptions.close),
  );

  const client = createBotMcpClient(coreOptions);
  return {
    ...client,
    transport: "stdio",
    get pid() {
      return session.pid;
    },
    get exited() {
      return session.isExited();
    },
    stderrCapture: () => session.stderrCapture(),
  };
});

export const connectBotMcpStdio = makeBotMcpStdioClient;
