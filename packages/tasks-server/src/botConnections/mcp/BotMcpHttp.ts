// oxlint-disable-next-line effecttsgo/node-builtin-import -- Guard DNS resolution at socket creation on a per-session HTTP agent.
import * as NodeHttp from "node:http";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- TLS connections need the same guarded lookup on the HTTPS agent.
import * as NodeHttps from "node:https";
import type * as NodeNet from "node:net";
import * as Effect from "effect/Effect";
import {
  BOT_MCP_MAX_HTTP_RESPONSE_BYTES,
  BotMcpSseParser,
  MCP_PROTOCOL_VERSION,
  assertBotMcpUrlAllowed,
  botMcpError,
  createBotMcpClient,
  createBotMcpLookup,
  isJsonRpcResponseObject,
  jsonRpcResponseId,
  normalizeBotMcpHeaders,
  parseBotMcpUrl,
  parseJsonRpcError,
  performBotMcpHandshake,
  resolveTimeoutMs,
  toBotMcpError,
  type BotMcpClient,
  type BotMcpClientCoreOptions,
  type BotMcpError,
  type BotMcpHttpConfig,
  type BotMcpJsonRpcId,
  type BotMcpRemoteSecurityOptions,
} from "./BotMcpTypes.ts";

const SESSION_ID_PATTERN = /^[\x21-\x7e]+$/u;
const SESSION_ID_MAX_LENGTH = 1024;
const ERROR_BODY_SNIPPET_BYTES = 8 * 1024;
const DELETE_TIMEOUT_CAP_MS = 2_000;

interface PreparedHttpConfig {
  readonly url: URL;
  readonly configHeaders: Readonly<Record<string, string>>;
  readonly timeoutMs: number;
  readonly lookup: NodeNet.LookupFunction | undefined;
  readonly agent: NodeHttp.Agent;
}

const headerValue = (headers: NodeHttp.IncomingHttpHeaders, name: string): string | undefined => {
  const value = headers[name];
  if (value === undefined) return undefined;
  return Array.isArray(value) ? value[0] : value;
};

const prepareHttpConfig = Effect.fn("BotMcpHttp.prepareConfig")(function* (
  config: BotMcpHttpConfig,
): Effect.fn.Return<PreparedHttpConfig, BotMcpError> {
  if (config.transport !== "http") {
    return yield* botMcpError("invalid_config", "Expected a Streamable HTTP MCP configuration");
  }
  const url = yield* parseBotMcpUrl(config.url);
  const security: BotMcpRemoteSecurityOptions = {
    ...(config.allowPrivateNetwork !== undefined
      ? { allowPrivateNetwork: config.allowPrivateNetwork }
      : {}),
    ...(config.validateUrl !== undefined ? { validateUrl: config.validateUrl } : {}),
    ...(config.lookup !== undefined ? { lookup: config.lookup } : {}),
  };
  yield* assertBotMcpUrlAllowed(url, security);
  const configHeaders = yield* normalizeBotMcpHeaders(config.headers);
  const agent =
    url.protocol === "https:"
      ? new NodeHttps.Agent({ keepAlive: true, maxSockets: 8 })
      : new NodeHttp.Agent({ keepAlive: true, maxSockets: 8 });
  return {
    url,
    configHeaders,
    timeoutMs: resolveTimeoutMs(config.timeoutMs),
    lookup: createBotMcpLookup(security),
    agent,
  };
});

type RequestMode =
  | { readonly kind: "request"; readonly id: BotMcpJsonRpcId }
  | { readonly kind: "notify" };

interface ConnectHttpSession {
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

const connectHttpSession = (
  prepared: PreparedHttpConfig,
): Effect.Effect<ConnectHttpSession, BotMcpError> =>
  Effect.sync(() => {
    let nextId = 1;
    let sessionId: string | undefined;
    let closed = false;
    let closePromise: Promise<void> | undefined;
    const activeAborts = new Set<(error: BotMcpError) => void>();

    const baseHeaders = (): Record<string, string> => ({
      ...prepared.configHeaders,
      "mcp-protocol-version": MCP_PROTOCOL_VERSION,
      ...(sessionId !== undefined ? { "mcp-session-id": sessionId } : {}),
    });

    const captureSessionId = (headers: NodeHttp.IncomingHttpHeaders): BotMcpError | undefined => {
      const raw = headerValue(headers, "mcp-session-id");
      if (raw === undefined) return undefined;
      const value = raw.trim();
      if (value.length === 0) return undefined;
      if (value.length > SESSION_ID_MAX_LENGTH || !SESSION_ID_PATTERN.test(value)) {
        return botMcpError("protocol_error", "MCP server sent an invalid Mcp-Session-Id header");
      }
      sessionId = value;
      return undefined;
    };

    const postJsonRpc = (payload: unknown, mode: RequestMode): Promise<unknown> =>
      new Promise<unknown>((resolvePost, rejectPost) => {
        if (closed) {
          rejectPost(botMcpError("closed", "MCP HTTP client is closed"));
          return;
        }
        const body = JSON.stringify(payload);
        const requestHeaders: Record<string, string> = {
          ...baseHeaders(),
          accept: "application/json, text/event-stream",
          "content-type": "application/json",
          "content-length": String(Buffer.byteLength(body, "utf8")),
        };

        let settled = false;
        let req: NodeHttp.ClientRequest | undefined;
        let res: NodeHttp.IncomingMessage | undefined;
        let timer: NodeJS.Timeout | undefined;

        const cleanup = (): void => {
          if (timer !== undefined) clearTimeout(timer);
          activeAborts.delete(fail);
        };
        const succeed = (value: unknown): void => {
          if (settled) return;
          settled = true;
          cleanup();
          resolvePost(value);
        };
        const fail = (error: BotMcpError): void => {
          if (settled) return;
          settled = true;
          cleanup();
          try {
            res?.destroy();
          } catch {}
          try {
            req?.destroy();
          } catch {}
          rejectPost(error);
        };
        activeAborts.add(fail);

        // oxlint-disable-next-line effecttsgo/global-timers -- Node callbacks cancel the POST deadline on completion or session close.
        timer = setTimeout(() => {
          fail(botMcpError("timeout", `MCP HTTP request timed out after ${prepared.timeoutMs}ms`));
        }, prepared.timeoutMs);

        const readErrorResponse = (
          response: NodeHttp.IncomingMessage,
          statusCode: number,
        ): void => {
          const chunks: Buffer[] = [];
          let bytes = 0;
          let ended = false;
          response.on("data", (chunk: Buffer | string) => {
            if (settled) return;
            const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
            bytes += buffer.length;
            if (bytes > ERROR_BODY_SNIPPET_BYTES) {
              fail(
                botMcpError("http_error", `MCP HTTP server returned status ${statusCode}`, {
                  statusCode,
                }),
              );
              return;
            }
            chunks.push(buffer);
          });
          response.on("end", () => {
            ended = true;
            if (settled) return;
            const snippet = Buffer.concat(chunks).toString("utf8").trim();
            const suffix = snippet.length > 0 ? `: ${snippet.slice(0, 512)}` : "";
            fail(
              botMcpError("http_error", `MCP HTTP server returned status ${statusCode}${suffix}`, {
                statusCode,
              }),
            );
          });
          response.on("error", (error) => {
            fail(
              botMcpError("http_error", "MCP HTTP response stream failed", {
                statusCode,
                cause: error,
              }),
            );
          });
          response.on("close", () => {
            if (!ended && !settled) {
              fail(
                botMcpError("http_error", "MCP HTTP response closed before completing", {
                  statusCode,
                }),
              );
            }
          });
        };

        const settleJsonRpcMessage = (message: unknown, expectedId: BotMcpJsonRpcId): boolean => {
          if (!isJsonRpcResponseObject(message)) return false;
          const responseId = jsonRpcResponseId(message);
          if (message.error !== undefined && responseId === null) {
            // JSON-RPC parse/invalid-request errors may carry a null id.
            const rpcError = parseJsonRpcError(message.error);
            if (rpcError !== undefined) {
              fail(
                botMcpError("rpc_error", `MCP error ${rpcError.code}: ${rpcError.message}`, {
                  rpcCode: rpcError.code,
                }),
              );
              return true;
            }
          }
          if (responseId === null || responseId !== expectedId) return false;
          if (message.error !== undefined) {
            const rpcError = parseJsonRpcError(message.error);
            if (rpcError === undefined) {
              fail(botMcpError("protocol_error", "MCP server returned a malformed JSON-RPC error"));
              return true;
            }
            fail(
              botMcpError("rpc_error", `MCP error ${rpcError.code}: ${rpcError.message}`, {
                rpcCode: rpcError.code,
              }),
            );
            return true;
          }
          succeed(message.result);
          return true;
        };

        const handleSseResponse = (
          response: NodeHttp.IncomingMessage,
          expectedId: BotMcpJsonRpcId,
        ): void => {
          const parser = new BotMcpSseParser();
          let totalBytes = 0;
          let ended = false;
          response.setEncoding("utf8");
          response.on("data", (chunk: string) => {
            if (settled) return;
            totalBytes += Buffer.byteLength(chunk, "utf8");
            if (totalBytes > BOT_MCP_MAX_HTTP_RESPONSE_BYTES) {
              fail(botMcpError("buffer_overflow", "MCP HTTP SSE response exceeded its size limit"));
              return;
            }
            let events;
            try {
              events = parser.push(chunk);
            } catch (error) {
              fail(toBotMcpError(error, "protocol_error", "MCP HTTP SSE stream was malformed"));
              return;
            }
            for (const event of events) {
              if (event.event !== "message" && event.event !== "") continue;
              let parsed: unknown;
              try {
                parsed = JSON.parse(event.data);
              } catch (error) {
                fail(
                  botMcpError("protocol_error", "MCP HTTP SSE event carried invalid JSON", {
                    cause: error,
                  }),
                );
                return;
              }
              if (settleJsonRpcMessage(parsed, expectedId)) return;
            }
          });
          response.on("end", () => {
            ended = true;
            if (settled) return;
            let events;
            try {
              events = parser.flush();
            } catch (error) {
              fail(toBotMcpError(error, "protocol_error", "MCP HTTP SSE stream was malformed"));
              return;
            }
            for (const event of events) {
              if (event.event !== "message" && event.event !== "") continue;
              let parsed: unknown;
              try {
                parsed = JSON.parse(event.data);
              } catch (error) {
                fail(
                  botMcpError("protocol_error", "MCP HTTP SSE event carried invalid JSON", {
                    cause: error,
                  }),
                );
                return;
              }
              if (settleJsonRpcMessage(parsed, expectedId)) return;
            }
            if (!settled) {
              fail(
                botMcpError(
                  "protocol_error",
                  "MCP HTTP SSE stream ended before the JSON-RPC response arrived",
                ),
              );
            }
          });
          response.on("error", (error) => {
            fail(
              botMcpError("protocol_error", "MCP HTTP SSE response stream failed", {
                cause: error,
              }),
            );
          });
          response.on("close", () => {
            if (!ended && !settled) {
              fail(
                botMcpError(
                  "protocol_error",
                  "MCP HTTP SSE stream closed before the JSON-RPC response arrived",
                ),
              );
            }
          });
        };

        const handleJsonResponse = (
          response: NodeHttp.IncomingMessage,
          expectedId: BotMcpJsonRpcId,
        ): void => {
          const chunks: Buffer[] = [];
          let bytes = 0;
          let ended = false;
          response.on("data", (chunk: Buffer | string) => {
            if (settled) return;
            const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
            bytes += buffer.length;
            if (bytes > BOT_MCP_MAX_HTTP_RESPONSE_BYTES) {
              fail(botMcpError("buffer_overflow", "MCP HTTP response exceeded its size limit"));
              return;
            }
            chunks.push(buffer);
          });
          response.on("end", () => {
            ended = true;
            if (settled) return;
            const text = Buffer.concat(chunks).toString("utf8");
            if (text.trim().length === 0) {
              fail(botMcpError("protocol_error", "MCP HTTP server returned an empty response"));
              return;
            }
            let parsed: unknown;
            try {
              parsed = JSON.parse(text);
            } catch (error) {
              fail(
                botMcpError("protocol_error", "MCP HTTP server returned invalid JSON", {
                  cause: error,
                }),
              );
              return;
            }
            if (Array.isArray(parsed)) {
              for (const message of parsed) {
                if (settleJsonRpcMessage(message, expectedId)) return;
              }
              fail(
                botMcpError("protocol_error", "MCP HTTP response did not include the matching id"),
              );
              return;
            }
            if (settleJsonRpcMessage(parsed, expectedId)) return;
            fail(botMcpError("protocol_error", "MCP HTTP response did not match the request id"));
          });
          response.on("error", (error) => {
            fail(
              botMcpError("protocol_error", "MCP HTTP response stream failed", {
                cause: error,
              }),
            );
          });
          response.on("close", () => {
            if (!ended && !settled) {
              fail(botMcpError("protocol_error", "MCP HTTP response closed before completing"));
            }
          });
        };

        const onResponse = (response: NodeHttp.IncomingMessage): void => {
          if (settled) {
            response.resume();
            return;
          }
          res = response;
          const statusCode = response.statusCode ?? 0;
          const sessionError = captureSessionId(response.headers);
          if (sessionError !== undefined) {
            fail(sessionError);
            return;
          }
          if (statusCode >= 300 && statusCode < 400) {
            response.resume();
            const location = headerValue(response.headers, "location");
            fail(
              botMcpError(
                "redirect_refused",
                `MCP HTTP server returned redirect status ${statusCode}${location !== undefined ? ` to ${location}` : ""}; redirects are not followed`,
                { statusCode },
              ),
            );
            return;
          }
          if (statusCode < 200 || statusCode >= 300) {
            readErrorResponse(response, statusCode);
            return;
          }
          if (mode.kind === "notify") {
            let ended = false;
            response.resume();
            response.on("end", () => {
              ended = true;
              succeed(undefined);
            });
            response.on("error", (error) => {
              fail(
                botMcpError("http_error", "MCP HTTP notification response failed", {
                  cause: error,
                }),
              );
            });
            response.on("close", () => {
              if (!ended && !settled) {
                fail(
                  botMcpError(
                    "http_error",
                    "MCP HTTP notification response closed before completing",
                  ),
                );
              }
            });
            return;
          }
          const contentType = (headerValue(response.headers, "content-type") ?? "").toLowerCase();
          if (contentType.includes("text/event-stream")) {
            handleSseResponse(response, mode.id);
            return;
          }
          if (
            contentType.length === 0 ||
            contentType.includes("application/json") ||
            contentType.includes("+json")
          ) {
            handleJsonResponse(response, mode.id);
            return;
          }
          response.resume();
          fail(
            botMcpError(
              "protocol_error",
              `MCP HTTP server returned unsupported content type ${contentType}`,
            ),
          );
        };

        try {
          const requestOptions: NodeHttp.RequestOptions = {
            method: "POST",
            headers: requestHeaders,
            agent: prepared.agent,
            ...(prepared.lookup !== undefined ? { lookup: prepared.lookup } : {}),
          };
          req =
            prepared.url.protocol === "https:"
              ? NodeHttps.request(prepared.url, requestOptions, onResponse)
              : NodeHttp.request(prepared.url, requestOptions, onResponse);
        } catch (error) {
          fail(toBotMcpError(error, "http_error", "Failed to create MCP HTTP request"));
          return;
        }
        req.on("error", (error) => {
          fail(
            botMcpError("http_error", "MCP HTTP request failed", {
              cause: error,
              retryable: true,
            }),
          );
        });
        try {
          req.end(body, "utf8");
        } catch (error) {
          fail(toBotMcpError(error, "http_error", "Failed to send MCP HTTP request"));
        }
      });

    const request = (
      method: string,
      params: Readonly<Record<string, unknown>> | undefined,
    ): Effect.Effect<unknown, BotMcpError> => {
      if (closed) return Effect.fail(botMcpError("closed", "MCP HTTP client is closed"));
      const id = nextId;
      nextId += 1;
      return Effect.tryPromise({
        try: () =>
          postJsonRpc(
            {
              jsonrpc: "2.0",
              id,
              method,
              ...(params !== undefined ? { params } : {}),
            },
            { kind: "request", id },
          ),
        catch: (error) => toBotMcpError(error, "unknown", `MCP HTTP request ${method} failed`),
      });
    };

    const notify = (
      method: string,
      params?: Readonly<Record<string, unknown>>,
    ): Effect.Effect<void, BotMcpError> => {
      if (closed) return Effect.fail(botMcpError("closed", "MCP HTTP client is closed"));
      return Effect.tryPromise({
        try: () =>
          postJsonRpc(
            {
              jsonrpc: "2.0",
              method,
              ...(params !== undefined ? { params } : {}),
            },
            { kind: "notify" },
          ).then(() => undefined),
        catch: (error) => toBotMcpError(error, "unknown", `MCP HTTP notification ${method} failed`),
      });
    };

    const sendDelete = (): Promise<void> => {
      if (sessionId === undefined) return Promise.resolve();
      return new Promise<void>((resolveDelete) => {
        let settled = false;
        let req: NodeHttp.ClientRequest | undefined;
        const finish = (): void => {
          if (settled) return;
          settled = true;
          try {
            req?.destroy();
          } catch {}
          resolveDelete();
        };
        try {
          const requestOptions: NodeHttp.RequestOptions = {
            method: "DELETE",
            signal: AbortSignal.timeout(Math.min(prepared.timeoutMs, DELETE_TIMEOUT_CAP_MS)),
            headers: {
              ...baseHeaders(),
              accept: "application/json, text/event-stream",
            },
            agent: prepared.agent,
            ...(prepared.lookup !== undefined ? { lookup: prepared.lookup } : {}),
          };
          const onResponse = (response: NodeHttp.IncomingMessage): void => {
            response.resume();
            response.on("end", finish);
            response.on("close", finish);
            response.on("error", finish);
          };
          req =
            prepared.url.protocol === "https:"
              ? NodeHttps.request(prepared.url, requestOptions, onResponse)
              : NodeHttp.request(prepared.url, requestOptions, onResponse);
          req.on("error", finish);
          req.end();
        } catch {
          finish();
        }
      });
    };

    const close = (): Effect.Effect<void> =>
      Effect.promise(() => {
        if (closePromise !== undefined) return closePromise;
        closed = true;
        const closedError = botMcpError("closed", "MCP HTTP client is closed");
        for (const abort of activeAborts) abort(closedError);
        activeAborts.clear();
        closePromise = sendDelete().then(() => {
          try {
            prepared.agent.destroy();
          } catch {}
        });
        return closePromise;
      });

    return { request, notify, close };
  });

export const makeBotMcpHttpClient = Effect.fn("BotMcpHttp.connect")(function* (
  config: BotMcpHttpConfig,
): Effect.fn.Return<BotMcpClient, BotMcpError> {
  const prepared = yield* prepareHttpConfig(config);
  const session = yield* connectHttpSession(prepared);

  const coreOptions: BotMcpClientCoreOptions = {
    transport: "http",
    request: session.request,
    notify: session.notify,
    close: session.close,
  };

  yield* performBotMcpHandshake(coreOptions.request, coreOptions.notify).pipe(
    Effect.onError(coreOptions.close),
  );

  return createBotMcpClient(coreOptions);
});

export const connectBotMcpHttp = makeBotMcpHttpClient;
