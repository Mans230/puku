import * as ByteSize from "effect/ByteSize";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as HttpIncomingMessage from "effect/http/HttpIncomingMessage";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";

import { defineHttpRouteContribution } from "../../../../apps/server/src/product/HttpRouteContribution.ts";
import * as BotConnectionIngress from "./BotConnectionIngress.ts";
import type { BotConnectionOAuth } from "./BotConnectionOAuth.ts";
import type { DriverInboundChallengeResponse } from "./drivers/types.ts";

const OWNER_ID = "upcomputer.tasks";
const BASE_PATH = `/api/extensions/${OWNER_ID}`;
const MAX_BODY_BYTES = BotConnectionIngress.MAX_INBOUND_BODY_BYTES;
const NO_STORE = { "cache-control": "no-store" };

export interface BotHookHttpHandler {
  readonly handleInboundWebhook: (
    input: BotConnectionIngress.InboundWebhookInput,
  ) => Effect.Effect<DriverInboundChallengeResponse, Error>;
}

export interface BotOAuthCallbackHttpHandler {
  readonly handleCallback: (
    input: Pick<
      Parameters<BotConnectionOAuth["Service"]["handleCallback"]>[0],
      "driver" | "state" | "code" | "error" | "errorDescription"
    >,
  ) => Effect.Effect<unknown, Error>;
}

// The feature resolves the redirect URI and connection revision from trusted server state.
export const BotOAuthCallbackHttpHandler = Context.Service<BotOAuthCallbackHttpHandler>(
  "@t3tools/tasks-server/botConnections/BotOAuthCallbackHttpHandler",
);

const hookResponse = ({ status, contentType, body }: DriverInboundChallengeResponse) =>
  HttpServerResponse.text(body, { status, contentType, headers: NO_STORE });

const tooLarge = () =>
  HttpServerResponse.jsonUnsafe({ error: "body_too_large" }, { status: 413, headers: NO_STORE });

// Only fixed local text is rendered. Provider errors can contain the code or even a token.
function oauthPage(failure?: "invalid_callback" | "sign_in_failed") {
  const title = failure === undefined ? "Sign-in succeeded" : "Sign-in failed";
  const detail =
    failure === undefined
      ? ""
      : `<p>Return to Puku to try again.</p><p>Error code <code>${failure}</code></p>`;
  return HttpServerResponse.text(
    `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${title}</title>
</head>
<body><main><h1>${title}</h1>${detail}<p>You can close this tab.</p></main></body>
</html>`,
    {
      status: failure === undefined ? 200 : 400,
      contentType: "text/html; charset=utf-8",
      headers: {
        ...NO_STORE,
        "referrer-policy": "no-referrer",
        "content-security-policy": "default-src 'none'",
        "x-frame-options": "DENY",
      },
    },
  );
}

export function createBotConnectionsHttpRouteContribution(
  handlers?: BotHookHttpHandler & BotOAuthCallbackHttpHandler,
) {
  return [
    defineHttpRouteContribution({
      id: "bot-hooks",
      ownerId: OWNER_ID,
      version: 1,
      method: "POST",
      path: `${BASE_PATH}/bot-hooks/:hookId`,
      handler: Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest;
        const { hookId } = yield* HttpRouter.params;
        if (!hookId) return HttpServerResponse.empty({ status: 404, headers: NO_STORE });
        const length = Number(request.headers["content-length"] ?? 0);
        if (!Number.isSafeInteger(length) || length < 0 || length > MAX_BODY_BYTES)
          return tooLarge();

        // Bound chunked requests at the reader and never decode or re-serialize signed bytes.
        const body = yield* request.arrayBuffer.pipe(
          Effect.provideService(HttpIncomingMessage.MaxBodySize, ByteSize.bytes(MAX_BODY_BYTES)),
          Effect.orElseSucceed(() => null),
        );
        if (body === null || body.byteLength > MAX_BODY_BYTES) return tooLarge();

        const headers = Object.fromEntries(
          Object.entries(request.headers).map(([name, value]) => [name.toLowerCase(), value]),
        );
        // A browser's environment session must never be forwarded to a webhook driver.
        delete headers.cookie;
        const params = yield* HttpServerRequest.ParsedSearchParams;
        const query = Object.fromEntries(
          Object.entries(params).map(([key, value]) => [
            key,
            typeof value === "string" ? value : (value[0] ?? ""),
          ]),
        );
        const ingress = handlers ?? (yield* BotConnectionIngress.BotConnectionIngress);
        return hookResponse(
          yield* ingress.handleInboundWebhook({
            hookId,
            headers,
            rawBody: new Uint8Array(body),
            query,
          }),
        );
      }).pipe(
        Effect.catchCause(() =>
          Effect.succeed(HttpServerResponse.empty({ status: 500, headers: NO_STORE })),
        ),
      ),
    }),
    defineHttpRouteContribution({
      id: "bot-oauth-callback",
      ownerId: OWNER_ID,
      version: 1,
      method: "GET",
      path: `${BASE_PATH}/bot-oauth/:driver/callback`,
      handler: Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest;
        // HttpRouter also routes HEAD to GET. A probe must not consume single-use state.
        if (request.method !== "GET") {
          return HttpServerResponse.empty({ status: 405, headers: { ...NO_STORE, allow: "GET" } });
        }
        const { driver } = yield* HttpRouter.params;
        const {
          state,
          code,
          error,
          error_description: errorDescription,
        } = yield* HttpServerRequest.ParsedSearchParams;
        if (
          !driver ||
          typeof state !== "string" ||
          !state ||
          Array.isArray(code) ||
          Array.isArray(error) ||
          Array.isArray(errorDescription) ||
          (!code && !error) ||
          (code !== undefined && error !== undefined)
        )
          return oauthPage("invalid_callback");

        const oauth = handlers ?? (yield* BotOAuthCallbackHttpHandler);
        yield* oauth.handleCallback({
          driver,
          state,
          ...(code === undefined ? {} : { code }),
          ...(error === undefined ? {} : { error }),
          ...(errorDescription === undefined ? {} : { errorDescription }),
        });
        return oauthPage(error === undefined ? undefined : "sign_in_failed");
      }).pipe(Effect.catchCause(() => Effect.succeed(oauthPage("sign_in_failed")))),
    }),
  ] as const;
}

export const BOT_CONNECTIONS_HTTP_ROUTES = createBotConnectionsHttpRouteContribution();
