// oxlint-disable-next-line effecttsgo/node-builtin-import -- Guard DNS resolution at socket creation on a per-session HTTP agent.
import * as NodeHttp from "node:http";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- TLS connections need the same guarded lookup on the HTTPS agent.
import * as NodeHttps from "node:https";
import type * as NodeNet from "node:net";
import * as Effect from "effect/Effect";
import {
  BOT_MCP_MAX_SSE_EVENT_BYTES,
  BotMcpSseParser,
  assertBotMcpUrlAllowed,
  botMcpError,
  createBotMcpClient,
  createBotMcpLookup,
  isJsonRpcResponseObject,
  isPlainObject,
  jsonRpcResponseId,
  normalizeBotMcpHeaders,
  parseBotMcpUrl,
  parseJsonRpcError,
  performBotMcpHandshake,
  resolveBotMcpSseEndpoint,
  resolveTimeoutMs,
  toBotMcpError,
  type BotMcpClient,
  type BotMcpClientCoreOptions,
  type BotMcpError,
  type BotMcpRemoteSecurityOptions,
  type BotMcpSseConfig,
  type BotMcpSseEvent,
} from "./BotMcpTypes.ts";

const ERROR_BODY_SNIPPET_BYTES = 8 * 1024;

interface PreparedSseConfig {
  readonly url: URL;
  readonly configHeaders: Readonly<Record<string, string>>;
  readonly timeoutMs: number;
  readonly security: BotMcpRemoteSecurityOptions;
  readonly lookup: NodeNet.LookupFunction | undefined;
  readonly agent: NodeHttp.Agent;
}

const headerValue = (headers: NodeHttp.IncomingHttpHeaders, name: string): string | undefined => {
  const value = headers[name];
  if (value === undefined) return undefined;
  return Array.isArray(value) ? value[0] : value;
};

const prepareSseConfig = Effect.fn("BotMcpSse.prepareConfig")(function* (
  config: BotMcpSseConfig,
): Effect.fn.Return<PreparedSseConfig, BotMcpError> {
  if (config.transport !== "sse") {
    return yield* botMcpError("invalid_config", "Expected a legacy HTTP+SSE MCP configuration");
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
    security,
    lookup: createBotMcpLookup(security),
    agent,
  };
});

interface PendingSseRequest {
  readonly resolve: (value: unknown) => void;
  readonly reject: (error: BotMcpError) => void;
  readonly timer: NodeJS.Timeout;
}

interface SseSession {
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

const openSseSession = (prepared: PreparedSseConfig): Promise<SseSession> =>
  new Promise<SseSession>((resolveSession, rejectSession) => {
    const parser = new BotMcpSseParser(BOT_MCP_MAX_SSE_EVENT_BYTES);
    const pending = new Map<string, PendingSseRequest>();
    const activePostAborts = new Set<(error: BotMcpError) => void>();
    let nextId = 1;
    let sessionResolved = false;
    let endpointSettled = false;
    let endpointUrl: URL | undefined;
    let closing = false;
    let fatalError: BotMcpError | undefined;
    let closePromise: Promise<void> | undefined;
    let endpointTimer: NodeJS.Timeout | undefined;
    let streamRequest: NodeHttp.ClientRequest | undefined;
    let streamResponse: NodeHttp.IncomingMessage | undefined;

    const destroyTransport = (): void => {
      if (endpointTimer !== undefined) {
        clearTimeout(endpointTimer);
        endpointTimer = undefined;
      }
      try {
        streamResponse?.destroy();
      } catch {}
      try {
        streamRequest?.destroy();
      } catch {}
      try {
        prepared.agent.destroy();
      } catch {}
    };

    const rejectAllPending = (error: BotMcpError): void => {
      for (const [key, entry] of pending) {
        pending.delete(key);
        clearTimeout(entry.timer);
        entry.reject(error);
      }
    };

    const closedError = (): BotMcpError =>
      fatalError ?? botMcpError("closed", "MCP SSE client is closed");

    const failStream = (error: BotMcpError): void => {
      if (closing) return;
      if (fatalError === undefined) fatalError = error;
      if (!sessionResolved) {
        if (endpointSettled) return;
        endpointSettled = true;
        destroyTransport();
        rejectSession(fatalError);
        return;
      }
      rejectAllPending(fatalError);
      if (endpointTimer !== undefined) {
        clearTimeout(endpointTimer);
        endpointTimer = undefined;
      }
      try {
        streamResponse?.destroy();
      } catch {}
      try {
        streamRequest?.destroy();
      } catch {}
    };

    const settlePending = (key: string, message: Record<string, unknown>): void => {
      const entry = pending.get(key);
      if (entry === undefined) return;
      pending.delete(key);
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

    const postJsonRpc = (url: URL, payload: unknown): Promise<void> =>
      new Promise<void>((resolvePost, rejectPost) => {
        if (closing || fatalError !== undefined) {
          rejectPost(closedError());
          return;
        }
        const body = JSON.stringify(payload);
        const requestHeaders: Record<string, string> = {
          ...prepared.configHeaders,
          accept: "application/json, text/event-stream",
          "content-type": "application/json",
          "content-length": String(Buffer.byteLength(body, "utf8")),
        };

        let settled = false;
        let req: NodeHttp.ClientRequest | undefined;
        let timer: NodeJS.Timeout | undefined;
        const cleanup = (): void => {
          if (timer !== undefined) clearTimeout(timer);
          activePostAborts.delete(fail);
        };
        const succeed = (): void => {
          if (settled) return;
          settled = true;
          cleanup();
          resolvePost();
        };
        const fail = (error: BotMcpError): void => {
          if (settled) return;
          settled = true;
          cleanup();
          try {
            req?.destroy();
          } catch {}
          rejectPost(error);
        };
        activePostAborts.add(fail);

        // oxlint-disable-next-line effecttsgo/global-timers -- Node callbacks cancel the POST deadline on completion or session close.
        timer = setTimeout(() => {
          fail(
            botMcpError("timeout", `MCP SSE message POST timed out after ${prepared.timeoutMs}ms`),
          );
        }, prepared.timeoutMs);

        const onResponse = (response: NodeHttp.IncomingMessage): void => {
          const statusCode = response.statusCode ?? 0;
          if (statusCode >= 300 && statusCode < 400) {
            response.resume();
            fail(
              botMcpError(
                "redirect_refused",
                `MCP SSE message endpoint returned redirect status ${statusCode}; redirects are not followed`,
                { statusCode },
              ),
            );
            return;
          }
          if (statusCode < 200 || statusCode >= 300) {
            const chunks: Buffer[] = [];
            let bytes = 0;
            let ended = false;
            response.on("data", (chunk: Buffer | string) => {
              if (settled) return;
              const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
              bytes += buffer.length;
              if (bytes > ERROR_BODY_SNIPPET_BYTES) {
                fail(
                  botMcpError("http_error", `MCP SSE server returned status ${statusCode}`, {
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
                botMcpError("http_error", `MCP SSE server returned status ${statusCode}${suffix}`, {
                  statusCode,
                }),
              );
            });
            response.on("error", (error) => {
              fail(
                botMcpError("http_error", "MCP SSE message response failed", {
                  statusCode,
                  cause: error,
                }),
              );
            });
            response.on("close", () => {
              if (!ended && !settled) {
                fail(
                  botMcpError("http_error", "MCP SSE message response closed early", {
                    statusCode,
                  }),
                );
              }
            });
            return;
          }
          let ended = false;
          response.resume();
          response.on("end", () => {
            ended = true;
            succeed();
          });
          response.on("error", (error) => {
            fail(botMcpError("http_error", "MCP SSE message response failed", { cause: error }));
          });
          response.on("close", () => {
            if (!ended) succeed();
          });
        };

        try {
          const requestOptions: NodeHttp.RequestOptions = {
            method: "POST",
            headers: requestHeaders,
            agent: prepared.agent,
            ...(prepared.lookup !== undefined ? { lookup: prepared.lookup } : {}),
          };
          req =
            url.protocol === "https:"
              ? NodeHttps.request(url, requestOptions, onResponse)
              : NodeHttp.request(url, requestOptions, onResponse);
        } catch (error) {
          fail(toBotMcpError(error, "http_error", "Failed to create MCP SSE message POST"));
          return;
        }
        req.on("error", (error) => {
          fail(
            botMcpError("http_error", "MCP SSE message POST failed", {
              cause: error,
              retryable: true,
            }),
          );
        });
        try {
          req.end(body, "utf8");
        } catch (error) {
          fail(toBotMcpError(error, "http_error", "Failed to send MCP SSE message POST"));
        }
      });

    const handleIncomingMessage = (message: unknown): void => {
      if (closing || fatalError !== undefined) return;
      if (Array.isArray(message)) {
        for (const entry of message) handleIncomingMessage(entry);
        return;
      }
      if (!isPlainObject(message)) return;
      if (typeof message.method === "string") {
        if (typeof message.id === "number" || typeof message.id === "string") {
          const response =
            message.method === "ping"
              ? { jsonrpc: "2.0", id: message.id, result: {} }
              : {
                  jsonrpc: "2.0",
                  id: message.id,
                  error: { code: -32601, message: "Method not found" },
                };
          if (endpointUrl !== undefined) {
            void postJsonRpc(endpointUrl, response).catch(() => {
              // Reply failures surface through the stream or subsequent requests.
            });
          }
        }
        return;
      }
      if (isJsonRpcResponseObject(message)) {
        const id = jsonRpcResponseId(message);
        if (id !== null) settlePending(String(id), message);
      }
    };

    const processEvent = (event: BotMcpSseEvent): void => {
      if (closing || fatalError !== undefined) return;
      if (event.event === "endpoint") {
        if (endpointSettled) return;
        endpointSettled = true;
        Effect.runPromise(
          resolveBotMcpSseEndpoint(prepared.url, event.data, prepared.security),
        ).then(
          (endpoint) => {
            endpointUrl = endpoint;
            if (closing || fatalError !== undefined) {
              destroyTransport();
              return;
            }
            if (endpointTimer !== undefined) {
              clearTimeout(endpointTimer);
              endpointTimer = undefined;
            }
            sessionResolved = true;
            resolveSession(session);
          },
          (error: unknown) => {
            const failure = toBotMcpError(
              error,
              "destination_refused",
              "MCP SSE endpoint was refused",
            );
            if (!sessionResolved) {
              closing = true;
              destroyTransport();
              rejectSession(failure);
              return;
            }
            failStream(failure);
          },
        );
        return;
      }
      if (event.event !== "message" && event.event !== "") return;
      let parsed: unknown;
      try {
        parsed = JSON.parse(event.data);
      } catch (error) {
        failStream(
          botMcpError("protocol_error", "MCP SSE message event carried invalid JSON", {
            cause: error,
          }),
        );
        return;
      }
      handleIncomingMessage(parsed);
    };

    const handleSseChunk = (chunk: string): void => {
      if (closing || fatalError !== undefined) return;
      let events: BotMcpSseEvent[];
      try {
        events = parser.push(chunk);
      } catch (error) {
        failStream(toBotMcpError(error, "protocol_error", "MCP SSE stream was malformed"));
        return;
      }
      for (const event of events) processEvent(event);
    };

    const onStreamResponse = (response: NodeHttp.IncomingMessage): void => {
      streamResponse = response;
      const statusCode = response.statusCode ?? 0;
      if (statusCode >= 300 && statusCode < 400) {
        response.resume();
        const location = headerValue(response.headers, "location");
        failStream(
          botMcpError(
            "redirect_refused",
            `MCP SSE server returned redirect status ${statusCode}${location !== undefined ? ` to ${location}` : ""}; redirects are not followed`,
            { statusCode },
          ),
        );
        return;
      }
      if (statusCode < 200 || statusCode >= 300) {
        const chunks: Buffer[] = [];
        let bytes = 0;
        let ended = false;
        response.on("data", (chunk: Buffer | string) => {
          const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
          bytes += buffer.length;
          if (bytes > ERROR_BODY_SNIPPET_BYTES) {
            failStream(
              botMcpError("http_error", `MCP SSE server returned status ${statusCode}`, {
                statusCode,
              }),
            );
            return;
          }
          chunks.push(buffer);
        });
        response.on("end", () => {
          ended = true;
          const snippet = Buffer.concat(chunks).toString("utf8").trim();
          const suffix = snippet.length > 0 ? `: ${snippet.slice(0, 512)}` : "";
          failStream(
            botMcpError("http_error", `MCP SSE server returned status ${statusCode}${suffix}`, {
              statusCode,
            }),
          );
        });
        response.on("error", (error) => {
          failStream(
            botMcpError("http_error", "MCP SSE connection failed", {
              statusCode,
              cause: error,
            }),
          );
        });
        response.on("close", () => {
          if (!ended) {
            failStream(
              botMcpError("http_error", "MCP SSE connection closed early", { statusCode }),
            );
          }
        });
        return;
      }
      const contentType = (headerValue(response.headers, "content-type") ?? "").toLowerCase();
      if (!contentType.includes("text/event-stream")) {
        response.resume();
        failStream(
          botMcpError(
            "protocol_error",
            `MCP SSE server returned content type ${contentType.length > 0 ? contentType : "(none)"} instead of text/event-stream`,
          ),
        );
        return;
      }
      let ended = false;
      response.setEncoding("utf8");
      response.on("data", (chunk: string) => {
        handleSseChunk(chunk);
      });
      response.on("end", () => {
        ended = true;
        if (closing || fatalError !== undefined) return;
        let events: BotMcpSseEvent[];
        try {
          events = parser.flush();
        } catch (error) {
          failStream(toBotMcpError(error, "protocol_error", "MCP SSE stream was malformed"));
          return;
        }
        for (const event of events) processEvent(event);
        if (closing || fatalError !== undefined) return;
        failStream(
          sessionResolved
            ? botMcpError("closed", "MCP SSE stream ended unexpectedly")
            : botMcpError("protocol_error", "MCP SSE stream ended before the endpoint event"),
        );
      });
      response.on("error", (error) => {
        failStream(
          botMcpError("http_error", "MCP SSE stream failed", {
            cause: error,
            retryable: true,
          }),
        );
      });
      response.on("close", () => {
        if (!ended && !closing && fatalError === undefined) {
          failStream(
            sessionResolved
              ? botMcpError("closed", "MCP SSE stream closed unexpectedly")
              : botMcpError("protocol_error", "MCP SSE stream closed before the endpoint event"),
          );
        }
      });
    };

    // oxlint-disable-next-line effecttsgo/global-timers -- The endpoint event cancels this deadline while the GET stream stays open.
    endpointTimer = setTimeout(() => {
      failStream(
        botMcpError(
          "timeout",
          `MCP SSE server did not send the endpoint event within ${prepared.timeoutMs}ms`,
        ),
      );
    }, prepared.timeoutMs);

    try {
      const requestOptions: NodeHttp.RequestOptions = {
        method: "GET",
        headers: {
          ...prepared.configHeaders,
          accept: "text/event-stream",
          "cache-control": "no-cache",
        },
        agent: prepared.agent,
        ...(prepared.lookup !== undefined ? { lookup: prepared.lookup } : {}),
      };
      streamRequest =
        prepared.url.protocol === "https:"
          ? NodeHttps.request(prepared.url, requestOptions, onStreamResponse)
          : NodeHttp.request(prepared.url, requestOptions, onStreamResponse);
    } catch (error) {
      closing = true;
      endpointSettled = true;
      destroyTransport();
      rejectSession(
        botMcpError("http_error", "Failed to create MCP SSE connection", { cause: error }),
      );
      return;
    }
    streamRequest.on("error", (error) => {
      failStream(
        botMcpError("http_error", "MCP SSE connection failed", {
          cause: error,
          retryable: true,
        }),
      );
    });
    try {
      streamRequest.end();
    } catch (error) {
      failStream(toBotMcpError(error, "http_error", "Failed to open MCP SSE connection"));
    }

    const request = (
      method: string,
      params: Readonly<Record<string, unknown>> | undefined,
    ): Effect.Effect<unknown, BotMcpError> =>
      Effect.tryPromise({
        try: () =>
          new Promise<unknown>((resolveRequest, rejectRequest) => {
            if (closing || fatalError !== undefined) {
              rejectRequest(closedError());
              return;
            }
            const url = endpointUrl;
            if (url === undefined) {
              rejectRequest(botMcpError("not_connected", "MCP SSE endpoint is not ready"));
              return;
            }
            const id = nextId;
            nextId += 1;
            const key = String(id);
            // oxlint-disable-next-line effecttsgo/global-timers -- The SSE stream settles each id independently of its POST.
            const timer = setTimeout(() => {
              const entry = pending.get(key);
              if (entry === undefined) return;
              pending.delete(key);
              entry.reject(
                botMcpError(
                  "timeout",
                  `MCP request ${method} timed out after ${prepared.timeoutMs}ms`,
                ),
              );
            }, prepared.timeoutMs);
            pending.set(key, { resolve: resolveRequest, reject: rejectRequest, timer });
            postJsonRpc(url, {
              jsonrpc: "2.0",
              id,
              method,
              ...(params !== undefined ? { params } : {}),
            }).catch((error: unknown) => {
              const entry = pending.get(key);
              if (entry === undefined) return;
              pending.delete(key);
              clearTimeout(entry.timer);
              entry.reject(toBotMcpError(error, "unknown", `MCP SSE request ${method} failed`));
            });
          }),
        catch: (error) => toBotMcpError(error, "unknown", `MCP SSE request ${method} failed`),
      });

    const notify = (
      method: string,
      params?: Readonly<Record<string, unknown>>,
    ): Effect.Effect<void, BotMcpError> =>
      Effect.tryPromise({
        try: () => {
          if (closing || fatalError !== undefined) {
            return Promise.reject(closedError());
          }
          const url = endpointUrl;
          if (url === undefined) {
            return Promise.reject(botMcpError("not_connected", "MCP SSE endpoint is not ready"));
          }
          return postJsonRpc(url, {
            jsonrpc: "2.0",
            method,
            ...(params !== undefined ? { params } : {}),
          });
        },
        catch: (error) => toBotMcpError(error, "unknown", `MCP SSE notification ${method} failed`),
      });

    const close = (): Effect.Effect<void> =>
      Effect.promise(() => {
        if (closePromise !== undefined) return closePromise;
        closing = true;
        const closed = botMcpError("closed", "MCP SSE client is closed");
        endpointSettled = true;
        rejectAllPending(closed);
        for (const abort of activePostAborts) abort(closed);
        activePostAborts.clear();
        destroyTransport();
        if (!sessionResolved) rejectSession(closed);
        closePromise = Promise.resolve();
        return closePromise;
      });

    const session: SseSession = { request, notify, close };
  });

export const makeBotMcpSseClient = Effect.fn("BotMcpSse.connect")(function* (
  config: BotMcpSseConfig,
): Effect.fn.Return<BotMcpClient, BotMcpError> {
  const prepared = yield* prepareSseConfig(config);
  const session = yield* Effect.tryPromise({
    try: () => openSseSession(prepared),
    catch: (error) => toBotMcpError(error, "http_error", "Failed to connect to MCP SSE server"),
  });

  const coreOptions: BotMcpClientCoreOptions = {
    transport: "sse",
    request: session.request,
    notify: session.notify,
    close: session.close,
  };

  yield* performBotMcpHandshake(coreOptions.request, coreOptions.notify).pipe(
    Effect.onError(coreOptions.close),
  );

  return createBotMcpClient(coreOptions);
});

export const connectBotMcpSse = makeBotMcpSseClient;
