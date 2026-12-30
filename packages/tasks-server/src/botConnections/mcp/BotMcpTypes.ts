import * as NodeDns from "node:dns";
import * as NodeNet from "node:net";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

export const MCP_PROTOCOL_VERSION = "2025-11-25" as const;

export const MCP_CLIENT_INFO = {
  name: "puku-bot-broker",
  version: "1.0.0",
} as const;

export const BOT_MCP_DEFAULT_TIMEOUT_MS = 30_000;
export const BOT_MCP_MAX_STDOUT_MESSAGE_BYTES = 2 * 1024 * 1024;
export const BOT_MCP_STDERR_CAPTURE_BYTES = 16 * 1024;
export const BOT_MCP_MAX_SSE_EVENT_BYTES = 2 * 1024 * 1024;
export const BOT_MCP_MAX_HTTP_RESPONSE_BYTES = 4 * 1024 * 1024;
export const BOT_MCP_MAX_TOOLS = 256;
export const BOT_MCP_MAX_TOOL_PAGES = 32;
export const BOT_MCP_MAX_CACHED_TOOL_LISTS = 128;

/** How long a closing stdio server has after SIGTERM before SIGKILL is sent. */
export const BOT_MCP_KILL_GRACE_MS = 1_000;

export const BotMcpErrorCode = Schema.Literals([
  "invalid_config",
  "invalid_input",
  "invalid_command",
  "spawn_failed",
  "closed",
  "timeout",
  "protocol_error",
  "buffer_overflow",
  "http_error",
  "redirect_refused",
  "destination_refused",
  "rpc_error",
  "too_many_tools",
  "not_connected",
  "unknown",
]);
export type BotMcpErrorCode = typeof BotMcpErrorCode.Type;

const RETRYABLE_CODES: ReadonlySet<BotMcpErrorCode> = new Set([
  "closed",
  "timeout",
  "http_error",
  "not_connected",
  "unknown",
]);

export class BotMcpError extends Schema.TaggedError<BotMcpError>()("BotMcpError", {
  code: BotMcpErrorCode,
  message: Schema.String,
  retryable: Schema.Boolean,
  statusCode: Schema.optional(Schema.Number),
  rpcCode: Schema.optional(Schema.Number),
  cause: Schema.optional(Schema.Defect()),
}) {}

export const isBotMcpError: (value: unknown) => value is BotMcpError = Schema.is(BotMcpError);

export interface BotMcpErrorOptions {
  readonly retryable?: boolean;
  readonly statusCode?: number;
  readonly rpcCode?: number;
  readonly cause?: unknown;
}

export const botMcpError = (
  code: BotMcpErrorCode,
  message: string,
  options: BotMcpErrorOptions = {},
): BotMcpError =>
  new BotMcpError({
    code,
    message,
    retryable: options.retryable ?? RETRYABLE_CODES.has(code),
    ...(options.statusCode !== undefined ? { statusCode: options.statusCode } : {}),
    ...(options.rpcCode !== undefined ? { rpcCode: options.rpcCode } : {}),
    ...(options.cause !== undefined ? { cause: options.cause as never } : {}),
  });

export const toBotMcpError = (
  error: unknown,
  fallbackCode: BotMcpErrorCode = "unknown",
  fallbackMessage = "MCP request failed",
): BotMcpError => {
  if (isBotMcpError(error)) return error;
  const detail =
    error instanceof Error ? error.message : typeof error === "string" ? error : fallbackMessage;
  return botMcpError(fallbackCode, detail.length > 0 ? detail : fallbackMessage, {
    cause: error,
  });
};

export type BotMcpTransportKind = "stdio" | "http" | "sse";

export type BotMcpJsonRpcId = string | number;

export interface BotMcpJsonRpcError {
  readonly code: number;
  readonly message: string;
  readonly data?: unknown;
}

export interface BotMcpJsonRpcResponse {
  readonly jsonrpc?: unknown;
  readonly id?: unknown;
  readonly result?: unknown;
  readonly error?: unknown;
  readonly method?: unknown;
  readonly params?: unknown;
}

export interface BotMcpToolAnnotations {
  readonly title?: string;
  readonly readOnlyHint?: boolean;
  readonly destructiveHint?: boolean;
  readonly idempotentHint?: boolean;
  readonly openWorldHint?: boolean;
}

export interface BotMcpTool {
  readonly name: string;
  readonly title?: string;
  readonly description?: string;
  readonly inputSchema: Readonly<Record<string, unknown>>;
  readonly outputSchema?: Readonly<Record<string, unknown>>;
  readonly annotations?: BotMcpToolAnnotations;
}

export interface BotMcpToolCallResult {
  readonly content: ReadonlyArray<Readonly<Record<string, unknown>>>;
  readonly structuredContent?: unknown;
  readonly isError: boolean;
}

export interface BotMcpClient {
  readonly transport: BotMcpTransportKind;
  readonly listTools: () => Effect.Effect<ReadonlyArray<BotMcpTool>, BotMcpError>;
  readonly callTool: (
    toolName: string,
    args?: Readonly<Record<string, unknown>>,
  ) => Effect.Effect<BotMcpToolCallResult, BotMcpError>;
  readonly close: () => Effect.Effect<void>;
}

export interface BotMcpStdioConfig {
  readonly transport: "stdio";
  readonly command: string;
  readonly args?: ReadonlyArray<string>;
  readonly cwd?: string;
  readonly env?: Readonly<Record<string, string>>;
  readonly timeoutMs?: number;
  readonly killGraceMs?: number;
}

export interface BotMcpResolvedAddress {
  readonly address: string;
  readonly family: number;
}

export type BotMcpLookupCallback = (
  error: NodeJS.ErrnoException | null,
  address: string | ReadonlyArray<BotMcpResolvedAddress>,
  family?: number,
) => void;

export type BotMcpLookup = (
  hostname: string,
  options: { readonly family?: number; readonly hints?: number; readonly all?: boolean },
  callback: BotMcpLookupCallback,
) => void;

export type BotMcpUrlValidator = (url: URL) => Effect.Effect<void, BotMcpError>;

export interface BotMcpRemoteSecurityOptions {
  /** Permit loopback, private-network and link-local destinations. Off by default. */
  readonly allowPrivateNetwork?: boolean;
  /** Extra URL check run before any request (including SSE message endpoints). */
  readonly validateUrl?: BotMcpUrlValidator;
  /** Replacement DNS lookup; addresses are still checked unless allowPrivateNetwork is true. */
  readonly lookup?: BotMcpLookup;
}

export interface BotMcpHttpConfig extends BotMcpRemoteSecurityOptions {
  readonly transport: "http";
  readonly url: string;
  readonly headers?: Readonly<Record<string, string>>;
  readonly timeoutMs?: number;
}

export interface BotMcpSseConfig extends BotMcpRemoteSecurityOptions {
  readonly transport: "sse";
  readonly url: string;
  readonly headers?: Readonly<Record<string, string>>;
  readonly timeoutMs?: number;
}

export type BotMcpTransportConfig = BotMcpStdioConfig | BotMcpHttpConfig | BotMcpSseConfig;

export interface BotMcpStdioClient extends BotMcpClient {
  readonly transport: "stdio";
  readonly pid: number | undefined;
  readonly exited: boolean;
  readonly stderrCapture: () => string;
}

export interface BotMcpConnectionHandle {
  readonly agentId?: string;
  readonly connectionId: string;
  readonly revision: number;
  readonly secretRevision: number;
  readonly securityContextHash: string;
}

export const botMcpHandleKey = (handle: BotMcpConnectionHandle): string =>
  JSON.stringify([
    handle.agentId ?? "",
    handle.connectionId,
    handle.revision,
    handle.secretRevision,
    handle.securityContextHash,
  ]);

export const validateBotMcpHandle = (
  handle: BotMcpConnectionHandle,
): Effect.Effect<void, BotMcpError> => {
  if (typeof handle.connectionId !== "string" || handle.connectionId.trim().length === 0) {
    return Effect.fail(botMcpError("invalid_config", "connectionId must be a non-empty string"));
  }
  for (const [name, value] of [
    ["revision", handle.revision],
    ["secretRevision", handle.secretRevision],
  ] as const) {
    if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
      return Effect.fail(botMcpError("invalid_config", `${name} must be a non-negative number`));
    }
  }
  if (
    typeof handle.securityContextHash !== "string" ||
    handle.securityContextHash.trim().length === 0
  ) {
    return Effect.fail(
      botMcpError("invalid_config", "securityContextHash must be a non-empty string"),
    );
  }
  return Effect.void;
};

export const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

// C0 controls, DEL and C1 controls are never valid in commands, arguments or env names.
const DISALLOWED_CONTROL_CHARS = /[\u0000-\u001f\u007f-\u009f]/u;

export const hasDisallowedControlChars = (value: string): boolean =>
  DISALLOWED_CONTROL_CHARS.test(value);

export const parseJsonRpcError = (value: unknown): BotMcpJsonRpcError | undefined => {
  if (!isPlainObject(value)) return undefined;
  const code = value.code;
  const message = value.message;
  if (typeof code !== "number" || typeof message !== "string") return undefined;
  return {
    code,
    message,
    ...(Object.prototype.hasOwnProperty.call(value, "data") ? { data: value.data } : {}),
  };
};

export const jsonRpcResponseId = (response: BotMcpJsonRpcResponse): BotMcpJsonRpcId | null => {
  const id = response.id;
  return typeof id === "string" || typeof id === "number" ? id : null;
};

export const isJsonRpcResponseObject = (value: unknown): value is BotMcpJsonRpcResponse =>
  isPlainObject(value) &&
  typeof value.jsonrpc === "string" &&
  ("result" in value || "error" in value) &&
  !("method" in value);

/** Unrelated responses return `undefined` so the transport can keep reading. */
export const resolveJsonRpcResponse = (
  id: BotMcpJsonRpcId,
  message: unknown,
): Effect.Effect<unknown, BotMcpError> | undefined => {
  if (!isJsonRpcResponseObject(message)) return undefined;
  const responseId = jsonRpcResponseId(message);
  if (responseId === null || responseId !== id) return undefined;
  if (message.error !== undefined) {
    const rpcError = parseJsonRpcError(message.error);
    if (rpcError === undefined) {
      return Effect.fail(
        botMcpError("protocol_error", "MCP server returned a malformed JSON-RPC error"),
      );
    }
    return Effect.fail(
      botMcpError("rpc_error", `MCP error ${rpcError.code}: ${rpcError.message}`, {
        rpcCode: rpcError.code,
      }),
    );
  }
  return Effect.succeed(message.result);
};

export interface BotMcpClientCoreOptions {
  readonly transport: BotMcpTransportKind;
  readonly request: (
    method: string,
    params: Readonly<Record<string, unknown>> | undefined,
  ) => Effect.Effect<unknown, BotMcpError>;
  readonly notify: (
    method: string,
    params?: Readonly<Record<string, unknown>>,
  ) => Effect.Effect<void, BotMcpError>;
  readonly close: () => Effect.Effect<void>;
}

export const performBotMcpHandshake = Effect.fn("BotMcpClient.handshake")(function* (
  request: BotMcpClientCoreOptions["request"],
  notify: BotMcpClientCoreOptions["notify"],
): Effect.fn.Return<void, BotMcpError> {
  const result = yield* request("initialize", {
    protocolVersion: MCP_PROTOCOL_VERSION,
    capabilities: {},
    clientInfo: MCP_CLIENT_INFO,
  });
  if (!isPlainObject(result)) {
    return yield* botMcpError("protocol_error", "initialize result must be a JSON object");
  }
  if (typeof result.protocolVersion !== "string" || result.protocolVersion.length === 0) {
    return yield* botMcpError("protocol_error", "initialize result is missing protocolVersion");
  }
  if (result.capabilities !== undefined && !isPlainObject(result.capabilities)) {
    return yield* botMcpError("protocol_error", "initialize result capabilities must be an object");
  }
  yield* notify("notifications/initialized");
});

const normalizeToolAnnotations = (value: unknown): BotMcpToolAnnotations | undefined => {
  if (!isPlainObject(value)) return undefined;
  const annotations: {
    title?: string;
    readOnlyHint?: boolean;
    destructiveHint?: boolean;
    idempotentHint?: boolean;
    openWorldHint?: boolean;
  } = {};
  if (typeof value.title === "string") annotations.title = value.title;
  if (typeof value.readOnlyHint === "boolean") annotations.readOnlyHint = value.readOnlyHint;
  if (typeof value.destructiveHint === "boolean") {
    annotations.destructiveHint = value.destructiveHint;
  }
  if (typeof value.idempotentHint === "boolean") annotations.idempotentHint = value.idempotentHint;
  if (typeof value.openWorldHint === "boolean") annotations.openWorldHint = value.openWorldHint;
  return Object.keys(annotations).length > 0 ? annotations : undefined;
};

export const parseBotMcpToolsListResult = (
  result: unknown,
): Effect.Effect<
  { readonly tools: ReadonlyArray<BotMcpTool>; readonly nextCursor?: string },
  BotMcpError
> => {
  if (!isPlainObject(result) || !Array.isArray(result.tools)) {
    return Effect.fail(
      botMcpError("protocol_error", "tools/list result must contain a tools array"),
    );
  }
  const tools: BotMcpTool[] = [];
  for (const raw of result.tools) {
    if (!isPlainObject(raw)) {
      return Effect.fail(botMcpError("protocol_error", "tools/list contained a non-object tool"));
    }
    const name = raw.name;
    if (typeof name !== "string" || name.trim().length === 0 || hasDisallowedControlChars(name)) {
      return Effect.fail(
        botMcpError("protocol_error", "tools/list contained a tool with an invalid name"),
      );
    }
    const tool: {
      name: string;
      inputSchema: Readonly<Record<string, unknown>>;
      title?: string;
      description?: string;
      outputSchema?: Readonly<Record<string, unknown>>;
      annotations?: BotMcpToolAnnotations;
    } = {
      name,
      inputSchema: isPlainObject(raw.inputSchema) ? raw.inputSchema : {},
    };
    if (typeof raw.title === "string") tool.title = raw.title;
    if (typeof raw.description === "string") tool.description = raw.description;
    if (isPlainObject(raw.outputSchema)) tool.outputSchema = raw.outputSchema;
    const annotations = normalizeToolAnnotations(raw.annotations);
    if (annotations !== undefined) tool.annotations = annotations;
    tools.push(tool);
  }
  let nextCursor: string | undefined;
  if (result.nextCursor !== undefined && result.nextCursor !== null) {
    if (typeof result.nextCursor !== "string") {
      return Effect.fail(botMcpError("protocol_error", "tools/list nextCursor must be a string"));
    }
    if (result.nextCursor.length > 0) nextCursor = result.nextCursor;
  }
  return Effect.succeed({
    tools,
    ...(nextCursor !== undefined ? { nextCursor } : {}),
  });
};

export const parseBotMcpToolCallResult = (
  result: unknown,
): Effect.Effect<BotMcpToolCallResult, BotMcpError> => {
  if (!isPlainObject(result)) {
    return Effect.fail(botMcpError("protocol_error", "tools/call result must be a JSON object"));
  }
  if (result.content !== undefined && !Array.isArray(result.content)) {
    return Effect.fail(botMcpError("protocol_error", "tools/call result content must be an array"));
  }
  if (result.isError !== undefined && typeof result.isError !== "boolean") {
    return Effect.fail(
      botMcpError("protocol_error", "tools/call result isError must be a boolean"),
    );
  }
  const content: Array<Readonly<Record<string, unknown>>> = [];
  if (Array.isArray(result.content)) {
    for (const block of result.content) {
      if (isPlainObject(block)) content.push(block);
    }
  }
  const parsed: {
    content: ReadonlyArray<Readonly<Record<string, unknown>>>;
    isError: boolean;
    structuredContent?: unknown;
  } = {
    content,
    isError: result.isError === true,
  };
  if (Object.prototype.hasOwnProperty.call(result, "structuredContent")) {
    parsed.structuredContent = result.structuredContent;
  }
  return Effect.succeed(parsed);
};

export const createBotMcpClient = (options: BotMcpClientCoreOptions): BotMcpClient => {
  let closed = false;
  const close = Effect.suspend(() => {
    if (closed) return Effect.void;
    closed = true;
    return options.close().pipe(Effect.ignore);
  });

  const listTools = Effect.fn("BotMcpClient.listTools")(function* () {
    if (closed) return yield* botMcpError("closed", "MCP client is closed");
    const tools: BotMcpTool[] = [];
    const seenCursors = new Set<string>();
    let cursor: string | undefined;
    for (let page = 0; page < BOT_MCP_MAX_TOOL_PAGES; page += 1) {
      const result = yield* options.request("tools/list", cursor === undefined ? {} : { cursor });
      const parsed = yield* parseBotMcpToolsListResult(result);
      tools.push(...parsed.tools);
      if (tools.length > BOT_MCP_MAX_TOOLS) {
        return yield* botMcpError(
          "too_many_tools",
          `MCP server reported more than ${BOT_MCP_MAX_TOOLS} tools`,
        );
      }
      if (parsed.nextCursor === undefined) return tools;
      if (seenCursors.has(parsed.nextCursor)) {
        return yield* botMcpError("protocol_error", "tools/list returned a repeating cursor");
      }
      seenCursors.add(parsed.nextCursor);
      cursor = parsed.nextCursor;
    }
    return yield* botMcpError("too_many_tools", "tools/list pagination exceeded its page limit");
  });

  const callTool = Effect.fn("BotMcpClient.callTool")(function* (
    toolName: string,
    args: Readonly<Record<string, unknown>> = {},
  ): Effect.fn.Return<BotMcpToolCallResult, BotMcpError> {
    if (
      typeof toolName !== "string" ||
      toolName.trim().length === 0 ||
      hasDisallowedControlChars(toolName)
    ) {
      return yield* botMcpError("invalid_input", "toolName must be a valid non-empty string");
    }
    if (!isPlainObject(args)) {
      return yield* botMcpError("invalid_input", "tool arguments must be a JSON object");
    }
    if (closed) return yield* botMcpError("closed", "MCP client is closed");
    const result = yield* options.request("tools/call", {
      name: toolName,
      arguments: args,
    });
    return yield* parseBotMcpToolCallResult(result);
  });

  return {
    transport: options.transport,
    listTools,
    callTool,
    close: () => close,
  };
};

export interface BotMcpSseEvent {
  readonly event: string;
  readonly data: string;
  readonly id?: string;
}

/** Both transports feed partial frames here. Oversized events raise a `buffer_overflow` error. */
export class BotMcpSseParser {
  private readonly maxEventBytes: number;
  private buffer = "";
  private eventType = "";
  private dataLines: string[] = [];
  private eventBytes = 0;
  private firstChunk = true;

  constructor(maxEventBytes: number = BOT_MCP_MAX_SSE_EVENT_BYTES) {
    this.maxEventBytes = maxEventBytes;
  }

  push(chunk: string): BotMcpSseEvent[] {
    let text = chunk;
    if (this.firstChunk) {
      this.firstChunk = false;
      if (text.startsWith("\ufeff")) text = text.slice(1);
    }
    this.buffer += text;
    return this.drain();
  }

  /** Dispatches any event left without a terminating blank line at EOF. */
  flush(): BotMcpSseEvent[] {
    const events = this.drain();
    if (this.buffer.length > 0) {
      const trailing = this.buffer.endsWith("\r") ? this.buffer.slice(0, -1) : this.buffer;
      this.buffer = "";
      if (trailing.length > 0) this.processLine(trailing, events);
    }
    const finalEvent = this.dispatch();
    if (finalEvent !== undefined) events.push(finalEvent);
    return events;
  }

  private drain(): BotMcpSseEvent[] {
    const events: BotMcpSseEvent[] = [];
    let newlineIndex = this.findNewline();
    while (newlineIndex !== -1) {
      const line = this.buffer.slice(0, newlineIndex);
      const separatorLength =
        this.buffer[newlineIndex] === "\r" && this.buffer[newlineIndex + 1] === "\n" ? 2 : 1;
      this.buffer = this.buffer.slice(newlineIndex + separatorLength);
      this.processLine(line, events);
      newlineIndex = this.findNewline();
    }
    if (this.buffer.length > this.maxEventBytes) {
      throw botMcpError("buffer_overflow", `SSE event exceeded ${this.maxEventBytes} bytes`);
    }
    return events;
  }

  private findNewline(): number {
    for (let index = 0; index < this.buffer.length; index += 1) {
      const char = this.buffer[index];
      if (char === "\n" || char === "\r") {
        // A trailing CR may be the first half of CRLF in the next chunk; wait unless LF follows.
        if (char === "\r" && index === this.buffer.length - 1) return -1;
        return index;
      }
    }
    return -1;
  }

  private processLine(line: string, events: BotMcpSseEvent[]): void {
    if (line.length === 0) {
      const event = this.dispatch();
      if (event !== undefined) events.push(event);
      return;
    }
    if (line.startsWith(":")) return;
    const colon = line.indexOf(":");
    const field = colon === -1 ? line : line.slice(0, colon);
    let value = colon === -1 ? "" : line.slice(colon + 1);
    if (value.startsWith(" ")) value = value.slice(1);
    if (field === "event") {
      this.eventType = value;
    } else if (field === "data") {
      this.eventBytes += Buffer.byteLength(value, "utf8") + 1;
      if (this.eventBytes > this.maxEventBytes) {
        throw botMcpError("buffer_overflow", `SSE event exceeded ${this.maxEventBytes} bytes`);
      }
      this.dataLines.push(value);
    }
  }

  private dispatch(): BotMcpSseEvent | undefined {
    if (this.dataLines.length === 0) {
      this.eventType = "";
      this.eventBytes = 0;
      return undefined;
    }
    const event: BotMcpSseEvent = {
      event: this.eventType.length > 0 ? this.eventType : "message",
      data: this.dataLines.join("\n"),
    };
    this.eventType = "";
    this.dataLines = [];
    this.eventBytes = 0;
    return event;
  }
}

const isPrivateIPv4 = (address: string): boolean => {
  const parts = address.split(".").map((part) => Number(part));
  if (
    parts.length !== 4 ||
    parts.some((part) => !Number.isInteger(part) || part < 0 || part > 255)
  ) {
    return true;
  }
  const [a = 0, b = 0] = parts;
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 0) return true;
  if (a === 192 && b === 168) return true;
  if (a === 192 && b === 0 && parts[2] === 2) return true;
  if (a === 198 && (b === 18 || b === 19)) return true;
  if (a === 198 && b === 51 && parts[2] === 100) return true;
  if (a === 203 && b === 0 && parts[2] === 113) return true;
  if (a >= 224) return true;
  return false;
};

const expandIPv6 = (input: string): number[] | undefined => {
  let address = input.toLowerCase();
  const zoneIndex = address.indexOf("%");
  if (zoneIndex !== -1) address = address.slice(0, zoneIndex);
  if (!NodeNet.isIPv6(address)) return undefined;
  let ipv4Tail: number[] = [];
  const lastColon = address.lastIndexOf(":");
  const tail = address.slice(lastColon + 1);
  if (tail.includes(".")) {
    if (!NodeNet.isIPv4(tail)) return undefined;
    const octets = tail.split(".").map((part) => Number(part));
    ipv4Tail = [
      (octets[0] ?? 0) * 256 + (octets[1] ?? 0),
      (octets[2] ?? 0) * 256 + (octets[3] ?? 0),
    ];
    address = `${address.slice(0, lastColon)}:${ipv4Tail[0]!.toString(16)}:${ipv4Tail[1]!.toString(16)}`;
  }
  const halves = address.split("::");
  if (halves.length > 2) return undefined;
  const left = halves[0] !== undefined && halves[0].length > 0 ? halves[0].split(":") : [];
  const right =
    halves.length === 2 && halves[1] !== undefined && halves[1].length > 0
      ? halves[1].split(":")
      : [];
  const missing = 8 - left.length - right.length;
  if (halves.length === 2 ? missing < 0 : missing !== 0) return undefined;
  const groups = [
    ...left,
    ...Array.from({ length: halves.length === 2 ? missing : 0 }, () => "0"),
    ...right,
  ];
  const numbers = groups.map((group) => Number.parseInt(group, 16));
  if (
    numbers.length !== 8 ||
    numbers.some((value) => !Number.isFinite(value) || value < 0 || value > 0xffff)
  ) {
    return undefined;
  }
  return numbers;
};

const isPrivateIPv6 = (address: string): boolean => {
  const groups = expandIPv6(address);
  if (groups === undefined) return true;
  const [g0 = 0, g1 = 0, g2 = 0, g3 = 0, g4 = 0, g5 = 0, g6 = 0, g7 = 0] = groups;
  const allZeroPrefix = g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0;
  if (allZeroPrefix && g5 === 0 && g6 === 0 && (g7 === 0 || g7 === 1)) return true; // :: and ::1
  if ((g0 & 0xfe00) === 0xfc00) return true; // fc00::/7 unique local
  if ((g0 & 0xffc0) === 0xfe80) return true; // fe80::/10 link-local
  if ((g0 & 0xff00) === 0xff00) return true; // multicast
  if (g0 === 0x2001 && g1 === 0x0db8) return true; // documentation
  if (g0 === 0x0064 && g1 === 0xff9b && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0) {
    // NAT64 64:ff9b::/96 embeds an IPv4 address.
    const embedded = `${g6 >> 8}.${g6 & 0xff}.${g7 >> 8}.${g7 & 0xff}`;
    return isPrivateIPv4(embedded);
  }
  // IPv4-mapped (::ffff:a.b.c.d) and IPv4-compatible (::a.b.c.d) forms.
  if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && (g5 === 0xffff || g5 === 0)) {
    const embedded = `${g6 >> 8}.${g6 & 0xff}.${g7 >> 8}.${g7 & 0xff}`;
    return isPrivateIPv4(embedded);
  }
  return false;
};

export const isPrivateOrReservedAddress = (address: string): boolean => {
  const trimmed = address.startsWith("[") && address.endsWith("]") ? address.slice(1, -1) : address;
  if (NodeNet.isIPv4(trimmed)) return isPrivateIPv4(trimmed);
  if (NodeNet.isIPv6(trimmed)) return isPrivateIPv6(trimmed);
  return true;
};

const blockedDestinationError = (hostname: string): NodeJS.ErrnoException => {
  const error = new Error(
    `Refusing to connect to private or reserved address for ${hostname}`,
  ) as NodeJS.ErrnoException;
  error.code = "EACCES";
  return error;
};

/**
 * Builds the `lookup` function passed to node:http/https. Without an explicit
 * opt-in it resolves every address and refuses loopback/private/reserved ones.
 */
export const createBotMcpLookup = (
  options: BotMcpRemoteSecurityOptions,
): NodeNet.LookupFunction | undefined => {
  const allowPrivateNetwork = options.allowPrivateNetwork === true;
  const delegate = options.lookup;
  if (allowPrivateNetwork && delegate === undefined) return undefined;

  const wrapped: BotMcpLookup =
    delegate !== undefined
      ? allowPrivateNetwork
        ? delegate
        : (hostname, lookupOptions, callback) => {
            delegate(hostname, lookupOptions, (error, address, family) => {
              if (error) {
                callback(error, address, family);
                return;
              }
              if (typeof address === "string") {
                if (isPrivateOrReservedAddress(address)) {
                  callback(blockedDestinationError(hostname), address, family);
                  return;
                }
                callback(null, address, family);
                return;
              }
              if (address.some((entry) => isPrivateOrReservedAddress(entry.address))) {
                callback(blockedDestinationError(hostname), address, family);
                return;
              }
              callback(null, address, family);
            });
          }
      : (hostname, lookupOptions, callback) => {
          NodeDns.lookup(hostname, { all: true }, (error, addresses) => {
            if (error) {
              callback(error, "");
              return;
            }
            if (addresses.length === 0) {
              const notFound = new Error(
                `No addresses found for ${hostname}`,
              ) as NodeJS.ErrnoException;
              notFound.code = "ENOTFOUND";
              callback(notFound, "");
              return;
            }
            if (addresses.some((entry) => isPrivateOrReservedAddress(entry.address))) {
              callback(blockedDestinationError(hostname), "");
              return;
            }
            if (lookupOptions.all === true) {
              callback(
                null,
                addresses.map((entry) => ({ address: entry.address, family: entry.family })),
              );
              return;
            }
            const first = addresses[0];
            if (first === undefined) {
              const notFound = new Error(
                `No addresses found for ${hostname}`,
              ) as NodeJS.ErrnoException;
              notFound.code = "ENOTFOUND";
              callback(notFound, "");
              return;
            }
            callback(null, first.address, first.family);
          });
        };

  return wrapped as unknown as NodeNet.LookupFunction;
};

const isLoopbackHostname = (hostname: string): boolean => {
  const lower = hostname.toLowerCase();
  return lower === "localhost" || lower.endsWith(".localhost");
};

export const parseBotMcpUrl = (rawUrl: string): Effect.Effect<URL, BotMcpError> => {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch (error) {
    return Effect.fail(
      botMcpError("invalid_config", "MCP server URL is not a valid URL", { cause: error }),
    );
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    return Effect.fail(botMcpError("destination_refused", "MCP server URL must use http or https"));
  }
  if (url.username !== "" || url.password !== "") {
    return Effect.fail(
      botMcpError("destination_refused", "MCP server URL must not embed credentials"),
    );
  }
  return Effect.succeed(url);
};

export const assertBotMcpUrlAllowed = Effect.fn("BotMcpClient.assertUrlAllowed")(function* (
  url: URL,
  options: BotMcpRemoteSecurityOptions,
): Effect.fn.Return<void, BotMcpError> {
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    return yield* botMcpError("destination_refused", "MCP destination must use http or https");
  }
  if (url.username !== "" || url.password !== "") {
    return yield* botMcpError("destination_refused", "MCP destination must not embed credentials");
  }
  const hostname =
    url.hostname.startsWith("[") && url.hostname.endsWith("]")
      ? url.hostname.slice(1, -1)
      : url.hostname;
  if (options.allowPrivateNetwork !== true) {
    if (isLoopbackHostname(hostname) || hostname === "0.0.0.0" || hostname === "::") {
      return yield* botMcpError(
        "destination_refused",
        `Refusing to connect to local or private MCP destination ${url.hostname}`,
      );
    }
    if (NodeNet.isIP(hostname) !== 0 && isPrivateOrReservedAddress(hostname)) {
      return yield* botMcpError(
        "destination_refused",
        `Refusing to connect to private or reserved MCP destination ${url.hostname}`,
      );
    }
  }
  if (options.validateUrl !== undefined) {
    yield* options.validateUrl(url);
  }
});

export const resolveBotMcpSseEndpoint = Effect.fn("BotMcpClient.resolveSseEndpoint")(function* (
  baseUrl: URL,
  endpointData: string,
  options: BotMcpRemoteSecurityOptions,
): Effect.fn.Return<URL, BotMcpError> {
  const text = endpointData.trim();
  if (text.length === 0) {
    return yield* botMcpError("protocol_error", "SSE endpoint event had an empty URL");
  }
  const endpoint = yield* Effect.try({
    try: () => new URL(text, baseUrl),
    catch: (cause) =>
      botMcpError("protocol_error", "SSE endpoint event contained an invalid URL", { cause }),
  });
  if (endpoint.protocol !== "http:" && endpoint.protocol !== "https:") {
    return yield* botMcpError("destination_refused", "SSE message endpoint must use http or https");
  }
  if (endpoint.username !== "" || endpoint.password !== "") {
    return yield* botMcpError(
      "destination_refused",
      "SSE message endpoint must not embed credentials",
    );
  }
  if (endpoint.origin === baseUrl.origin) {
    // Same-origin message endpoints inherit the validation of the SSE URL.
    if (options.validateUrl !== undefined) yield* options.validateUrl(endpoint);
    return endpoint;
  }
  yield* assertBotMcpUrlAllowed(endpoint, options);
  if (
    baseUrl.protocol === "https:" &&
    endpoint.protocol !== "https:" &&
    options.allowPrivateNetwork !== true
  ) {
    return yield* botMcpError(
      "destination_refused",
      "SSE message endpoint must use https when the SSE URL is https",
    );
  }
  return endpoint;
});

const BOT_MCP_HEADER_NAME_PATTERN = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/u;

export const normalizeBotMcpHeaders = (
  headers: Readonly<Record<string, string>> | undefined,
): Effect.Effect<Readonly<Record<string, string>>, BotMcpError> => {
  if (headers === undefined) return Effect.succeed({});
  if (!isPlainObject(headers)) {
    return Effect.fail(botMcpError("invalid_config", "MCP HTTP headers must be an object"));
  }
  const normalized: Record<string, string> = {};
  for (const [name, value] of Object.entries(headers)) {
    if (!BOT_MCP_HEADER_NAME_PATTERN.test(name)) {
      return Effect.fail(botMcpError("invalid_config", `MCP HTTP header name is invalid: ${name}`));
    }
    if (typeof value !== "string" || /[\r\n\u0000]/u.test(value)) {
      return Effect.fail(
        botMcpError("invalid_config", `MCP HTTP header value is invalid for ${name}`),
      );
    }
    normalized[name.toLowerCase()] = value;
  }
  return Effect.succeed(normalized);
};

export const resolveTimeoutMs = (value: number | undefined): number =>
  typeof value === "number" && Number.isFinite(value) && value > 0
    ? Math.floor(value)
    : BOT_MCP_DEFAULT_TIMEOUT_MS;

export const toEffect = <A>(
  run: () => Promise<A>,
  fallbackCode: BotMcpErrorCode,
  fallbackMessage: string,
): Effect.Effect<A, BotMcpError> =>
  Effect.tryPromise({
    try: run,
    catch: (error) => toBotMcpError(error, fallbackCode, fallbackMessage),
  });

/** Waits for a promise, interrupting the wait when the Effect is interrupted. */
export const awaitPromise = <A>(
  start: (signal: AbortSignal) => Promise<A>,
  fallbackCode: BotMcpErrorCode,
  fallbackMessage: string,
): Effect.Effect<A, BotMcpError> =>
  Effect.tryPromise({
    try: (signal) => start(signal),
    catch: (error) => toBotMcpError(error, fallbackCode, fallbackMessage),
  });
