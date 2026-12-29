// oxlint-disable-next-line effecttsgo/node-builtin-import -- Synchronously fingerprint the resolved transport for the client pool.
import * as NodeCrypto from "node:crypto";
import { CustomMcpConnectionConfig } from "@t3tools/tasks-contracts/v1";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { sanitizeHeaders } from "../BotConnectionNetwork.ts";
import { redactSecretValues, redactUnknownRecord } from "../BotConnectionSecrets.ts";
import type { BotMcpClientPoolShape } from "../mcp/BotMcpClientPool.ts";
import { computeStdioLaunchDigest } from "../mcp/BotMcpStdio.ts";
import {
  assertBotMcpUrlAllowed,
  botMcpError,
  hasDisallowedControlChars,
  isPlainObject,
  parseBotMcpUrl,
  type BotMcpConnectionHandle,
  type BotMcpError,
  type BotMcpTransportConfig,
} from "../mcp/BotMcpTypes.ts";
import {
  BotDriverError,
  type BotConnectorDriver,
  type DriverCredentialHandle,
  type DriverInvokeContext,
  type DriverListOperationsInput,
  type DriverOperationDescriptor,
  type DriverTestInput,
} from "./types.ts";

const invalidConfig = (message: string) =>
  new BotDriverError({ code: "MCP_INVALID_CONFIG", message, retryable: false });

const commandNotApproved = () =>
  new BotDriverError({
    code: "STDIO_COMMAND_NOT_APPROVED",
    message:
      "Approve the exact MCP command, arguments, working directory and environment keys before running it.",
    retryable: false,
  });

// Check the contract without decoding. Trimming command arguments would change the approved launch.
const isConfig = Schema.is(CustomMcpConnectionConfig);
const isJson = Schema.is(Schema.Json);
const decodeEnv = Schema.decodeEffect(
  Schema.fromJsonString(Schema.Record(Schema.String, Schema.String)),
);

const validateConfig = Effect.fn("customMcp.validateConfig")(function* (
  raw: Readonly<Record<string, unknown>>,
) {
  if (
    raw?.transport === "stdio" &&
    (raw.commandApproved !== true ||
      typeof raw.commandApprovalDigest !== "string" ||
      raw.commandApprovalDigest.length !== 64)
  ) {
    return yield* commandNotApproved();
  }
  if (!isConfig(raw)) return yield* invalidConfig("The MCP connection configuration is invalid.");
  const { transport } = raw;
  if (transport === "stdio") {
    const { command, args, cwd, envKeys = [] } = raw;
    if (
      command === undefined ||
      hasDisallowedControlChars(command) ||
      args === undefined ||
      args.some(hasDisallowedControlChars) ||
      (cwd !== undefined && hasDisallowedControlChars(cwd))
    ) {
      return yield* invalidConfig(
        "Stdio requires a command and an argument array without control characters.",
      );
    }
    if (
      envKeys.some(
        (key) => key.includes("=") || key === "__proto__" || hasDisallowedControlChars(key),
      )
    ) {
      return yield* invalidConfig("Invalid MCP environment variable name.");
    }
    const launch = {
      transport,
      command,
      args: [...args],
      ...(cwd === undefined ? {} : { cwd }),
      envKeys: [...new Set(envKeys)],
    } as const;
    const digest = computeStdioLaunchDigest(launch);
    if (raw.commandApprovalDigest !== digest) return yield* commandNotApproved();
    return { ...launch, commandApproved: true, commandApprovalDigest: digest } as const;
  }

  const { url, allowPrivateNetwork = false, headerKeys = [] } = raw;
  if (url === undefined || !/^https?:\/\//i.test(url) || hasDisallowedControlChars(url)) {
    return yield* invalidConfig("A valid MCP server URL is required.");
  }
  const parsed = yield* parseBotMcpUrl(url).pipe(
    Effect.mapError(() =>
      invalidConfig("The MCP server URL must be valid and contain no credentials."),
    ),
  );
  if (parsed.protocol !== "https:" && !allowPrivateNetwork) {
    return yield* invalidConfig("MCP requires HTTPS unless private network access is enabled.");
  }
  yield* assertBotMcpUrlAllowed(parsed, { allowPrivateNetwork }).pipe(
    Effect.mapError(() => invalidConfig("Private MCP destinations require explicit permission.")),
  );
  const names = new Set(headerKeys.map((name) => name.toLowerCase()));
  if (names.size !== headerKeys.length || names.has("__proto__") || names.has("mcp-session-id")) {
    return yield* invalidConfig("MCP header names must be unique and cannot override the session.");
  }
  yield* sanitizeHeaders(Object.fromEntries(headerKeys.map((key) => [key, ""]))).pipe(
    Effect.mapError(() => invalidConfig("An MCP header name is invalid or reserved.")),
  );
  return { transport, url: parsed.href, allowPrivateNetwork, headerKeys: [...headerKeys] } as const;
});

const resolveEnv = Effect.fn("customMcp.resolveEnv")(function* (
  keys: ReadonlyArray<string>,
  credentials: DriverCredentialHandle,
) {
  const env: Record<string, string> = {};
  let fallback: Readonly<Record<string, string>> | undefined;
  for (const key of keys) {
    let value = yield* credentials.get(`env:${key}`);
    if (value === null) {
      if (fallback === undefined) {
        const json = yield* credentials.get("envJson");
        fallback =
          json === null
            ? {}
            : yield* decodeEnv(json).pipe(
                Effect.mapError(() =>
                  invalidConfig("The envJson credential must be a JSON map of strings."),
                ),
              );
      }
      value = Object.hasOwn(fallback, key) ? (fallback[key] ?? null) : null;
    }
    if (value === null) {
      return yield* new BotDriverError({
        code: "MCP_CREDENTIAL_MISSING",
        message: "A configured MCP environment variable has no credential.",
        retryable: false,
      });
    }
    env[key] = value;
  }
  return env;
});

const resolveHeaders = Effect.fn("customMcp.resolveHeaders")(function* (
  keys: ReadonlyArray<string>,
  credentials: DriverCredentialHandle,
) {
  const headers: Record<string, string> = {};
  for (const slot of ["bearerToken", "oauthAccessToken", "token", "oauth-token"]) {
    const token = yield* credentials.get(slot);
    if (token !== null && token.trim() !== "") {
      headers.Authorization = `Bearer ${token}`;
      break;
    }
  }
  const apiKey = yield* credentials.get("api-key");
  if (apiKey !== null) headers["X-API-Key"] = apiKey;
  for (const name of keys) {
    const isApiKey = name.toLowerCase() === "x-api-key";
    const value = (yield* credentials.get(`header:${name}`)) ?? (isApiKey ? apiKey : null);
    if (value === null) {
      return yield* new BotDriverError({
        code: "MCP_CREDENTIAL_MISSING",
        message: "A configured MCP header has no credential.",
        retryable: false,
      });
    }
    headers[isApiKey ? "X-API-Key" : name] = value;
  }
  return yield* sanitizeHeaders(headers, { allowAuthorization: true }).pipe(
    Effect.mapError(() => invalidConfig("An MCP credential contains an invalid header value.")),
  );
});

type ConnectionInput = DriverTestInput &
  Partial<Pick<BotMcpConnectionHandle, "agentId" | "revision" | "secretRevision">> & {
    readonly allowedDestinations?: ReadonlyArray<string>;
  };

const resolveTransport = Effect.fn("customMcp.resolveTransport")(function* (
  input: ConnectionInput,
): Effect.fn.Return<BotMcpTransportConfig, BotDriverError> {
  const config = yield* validateConfig(input.config);
  if (config.transport === "stdio") {
    return {
      transport: config.transport,
      command: config.command,
      args: config.args,
      ...(config.cwd === undefined ? {} : { cwd: config.cwd }),
      env: yield* resolveEnv(config.envKeys, input.credentials),
    };
  }
  const url = new URL(config.url);
  const destinations = input.allowedDestinations ?? [];
  if (
    destinations.length > 0 &&
    !destinations.some(
      (entry) =>
        entry === "*" ||
        entry === url.hostname ||
        entry === url.host ||
        entry === url.origin ||
        entry === url.href,
    )
  ) {
    return yield* new BotDriverError({
      code: "DESTINATION_DENIED",
      message: "The MCP server is outside the allowed destinations.",
      retryable: false,
    });
  }
  return {
    transport: config.transport,
    url: config.url,
    allowPrivateNetwork: config.allowPrivateNetwork,
    headers: yield* resolveHeaders(config.headerKeys, input.credentials),
    // Legacy SSE reuses the configured credentials on the server-supplied POST endpoint.
    validateUrl: (endpoint) =>
      endpoint.origin === url.origin
        ? Effect.void
        : Effect.fail(
            botMcpError(
              "destination_refused",
              "The MCP message endpoint must use the configured origin.",
            ),
          ),
  };
});

const makeHandle = (
  input: ConnectionInput,
  config: BotMcpTransportConfig,
): BotMcpConnectionHandle => ({
  connectionId: input.connectionId,
  ...(input.agentId === undefined ? {} : { agentId: input.agentId }),
  revision: input.revision ?? 0,
  secretRevision: input.secretRevision ?? 0,
  // Driver inputs can lack revisions. A changed URL, command or credential must still select a new client.
  securityContextHash: NodeCrypto.hash("sha256", JSON.stringify(config), "hex"),
});

const prepare = Effect.fn("customMcp.prepare")(function* (input: ConnectionInput) {
  const config = yield* resolveTransport(input);
  const secrets = new Set(yield* input.credentials.secretValues());
  // envJson is one slot, but the child can return its values individually.
  const values = config.transport === "stdio" ? config.env : config.headers;
  for (const value of Object.values(values ?? {})) secrets.add(value);
  const redact = makeRedactor(secrets);
  const onError = (error: BotMcpError) =>
    new BotDriverError({
      code: `MCP_${error.code.toUpperCase()}`,
      message: redact.text(error.message).slice(0, 512),
      retryable: error.retryable,
      ...(error.statusCode === undefined ? {} : { statusCode: error.statusCode }),
    });
  return { handle: makeHandle(input, config), config, redact, onError };
});

const validToolName = (name: string) =>
  typeof name === "string" &&
  name.length > 0 &&
  name.length <= 128 &&
  name.trim() === name &&
  !hasDisallowedControlChars(name);

function makeRedactor(secrets: ReadonlySet<string>) {
  // The shared redactor skips short secrets. Match those as whole tokens so a one-letter
  // credential cannot corrupt protocol fields such as "text".
  const short = [...secrets]
    .filter((value) => value.length > 0 && value.length < 4)
    .sort((a, b) => b.length - a.length);
  const pattern =
    short.length > 0
      ? new RegExp(`(?<![a-zA-Z0-9])(?:${short.map(RegExp.escape).join("|")})(?![a-zA-Z0-9])`, "gu")
      : undefined;
  const maskShort = (value: string) => (pattern ? value.replace(pattern, "[REDACTED]") : value);
  const text = (value: string) => maskShort(redactSecretValues(value, secrets));
  const record = (
    input: Readonly<Record<string, unknown>>,
    scrub: (value: string) => string,
  ): Readonly<Record<string, unknown>> => {
    if (secrets.size === 0) return input;
    const visit = (value: unknown): unknown => {
      if (typeof value === "string") return scrub(value);
      if (Array.isArray(value)) return value.map(visit);
      if (isPlainObject(value)) return record(value, scrub);
      return value;
    };
    return Object.fromEntries(
      Object.entries(input).map(([key, value]) => [text(key), visit(value)]),
    );
  };
  return {
    text,
    // Schema properties named "token" must keep their type and constraints.
    schema: (input: Readonly<Record<string, unknown>>) => record(input, text),
    data: (input: unknown) => {
      const clean = redactUnknownRecord(input, secrets);
      return isPlainObject(clean) ? record(clean, maskShort) : clean;
    },
  };
}

type DiscoveryInput = DriverListOperationsInput & { readonly forceRefresh?: boolean };

export function makeCustomMcpDriver(pool: BotMcpClientPoolShape) {
  const discover = Effect.fn("customMcp.discover")(function* (input: DiscoveryInput) {
    const { handle, config, redact, onError } = yield* prepare(input);
    const tools = yield* pool
      .listTools(handle, config, { forceRefresh: input.forceRefresh === true })
      .pipe(Effect.mapError(onError));
    return { transport: config.transport, tools, redact };
  });

  return {
    id: "custom-mcp",
    kind: "mcp",
    capabilities: {
      supportsInbound: false,
      supportsOutbound: true,
      supportsToolDiscovery: true,
      supportsOAuth: true,
      requiresCommandApproval: true,
    },
    validateConfig,
    test: Effect.fn("customMcp.test")(function* (input: DriverTestInput) {
      const { transport, tools } = yield* discover({ ...input, forceRefresh: true });
      return { ok: true, accountLabel: `${transport} (${tools.length} tools)` };
    }),
    listOperations: Effect.fn("customMcp.listOperations")(function* (input: DiscoveryInput) {
      const { tools, redact } = yield* discover(input);
      const operations: DriverOperationDescriptor[] = [];
      const names = new Set<string>();
      for (const tool of tools) {
        const { name, annotations } = tool;
        if (!validToolName(name) || names.has(name) || redact.text(name) !== name) {
          return yield* new BotDriverError({
            code: "MCP_INVALID_TOOL",
            message: "The MCP server returned an invalid or duplicate tool name.",
            retryable: false,
          });
        }
        names.add(name);
        const destructive = annotations?.destructiveHint === true;
        const title = tool.title?.trim() || annotations?.title?.trim() || name;
        operations.push({
          name,
          title: redact.text(title).slice(0, 160),
          description: redact.text(tool.description ?? "").slice(0, 2000),
          readOnly: annotations?.readOnlyHint === true && !destructive,
          destructive,
          inputSchema: redact.schema(tool.inputSchema),
        });
      }
      return operations;
    }),
    invoke: Effect.fn("customMcp.invoke")(function* (ctx: DriverInvokeContext) {
      if (
        !validToolName(ctx.operation) ||
        !isPlainObject(ctx.arguments) ||
        !isJson(ctx.arguments)
      ) {
        return yield* new BotDriverError({
          code: "MCP_INVALID_INPUT",
          message: "MCP requires a valid tool name and a JSON object of arguments.",
          retryable: false,
        });
      }
      const { handle, config, redact, onError } = yield* prepare(ctx);
      const result = yield* pool
        .callTool(handle, config, ctx.operation, ctx.arguments)
        .pipe(Effect.mapError(onError));
      return { ok: !result.isError, data: redact.data(result) };
    }),
  } satisfies BotConnectorDriver;
}
