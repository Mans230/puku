// oxlint-disable-next-line effecttsgo/node-builtin-import -- The tests sign webhook bodies with HMAC-SHA256 the same way the API does.
import * as NodeCrypto from "node:crypto";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import { customHttpDriver } from "./customHttp.ts";
import {
  BotDriverError,
  type DriverCredentialHandle,
  type DriverHttpClient,
  type DriverHttpRequest,
  type DriverHttpResponse,
} from "./types.ts";

const OPERATIONS: ReadonlyArray<Readonly<Record<string, unknown>>> = [
  {
    name: "getUser",
    description: "Fetch a user",
    method: "GET",
    pathTemplate: "/users/{id}",
    readOnly: true,
    queryParams: [
      { name: "include", required: false, description: "Extra fields" },
      { name: "page", required: true, description: "" },
    ],
  },
  {
    name: "createItem",
    description: "",
    method: "POST",
    pathTemplate: "/items",
    readOnly: false,
    bodySchema: { type: "object", properties: { name: { type: "string" } } },
  },
  {
    name: "updateItem",
    description: "",
    method: "PATCH",
    pathTemplate: "/items/{id}",
    readOnly: false,
  },
  {
    name: "deleteItem",
    description: "",
    method: "DELETE",
    pathTemplate: "/items/{id}",
    readOnly: false,
  },
];

const httpConfig = (
  overrides: Readonly<Record<string, unknown>> = {},
): Readonly<Record<string, unknown>> => ({
  baseUrl: "https://api.example.com/v1",
  authType: "none",
  operations: OPERATIONS,
  ...overrides,
});

const fakeCredentials = (values: Readonly<Record<string, string>>): DriverCredentialHandle => ({
  get: (slot) => Effect.succeed(values[slot] ?? null),
  require: (slot) => {
    const value = values[slot];
    return value === undefined
      ? Effect.fail(
          new BotDriverError({
            code: "TEST_CREDENTIAL_MISSING",
            message: slot,
            retryable: false,
          }),
        )
      : Effect.succeed(value);
  },
  listConfiguredSlots: () => Object.keys(values),
  secretValues: () => Effect.succeed(Object.values(values)),
});

interface FakeHttp {
  readonly client: DriverHttpClient;
  readonly requests: Array<DriverHttpRequest>;
}

const fakeHttp = (respond: (request: DriverHttpRequest) => DriverHttpResponse): FakeHttp => {
  const requests: Array<DriverHttpRequest> = [];
  return {
    requests,
    client: {
      request: (request) => {
        requests.push(request);
        return Effect.succeed(respond(request));
      },
    },
  };
};

const failingHttp = (): FakeHttp => {
  const requests: Array<DriverHttpRequest> = [];
  return {
    requests,
    client: {
      request: (request) => {
        requests.push(request);
        return Effect.fail(
          new BotDriverError({
            code: "NETWORK_BLOCKED",
            message: "connection refused",
            retryable: true,
          }),
        );
      },
    },
  };
};

const jsonResponse = (status: number, value: unknown): DriverHttpResponse => ({
  status,
  headers: { "content-type": "application/json" },
  bodyText: JSON.stringify(value),
});

const textResponse = (status: number, bodyText: string): DriverHttpResponse => ({
  status,
  headers: { "content-type": "text/plain" },
  bodyText,
});

const expectDriverError = <A>(
  effect: Effect.Effect<A, BotDriverError>,
  code: string,
): Effect.Effect<BotDriverError> =>
  Effect.map(
    Effect.match(effect, {
      onFailure: (error) => error,
      onSuccess: () => {
        assert.fail(`Expected error ${code}, but the effect succeeded.`);
      },
    }),
    (error) => {
      assert.equal(error.code, code);
      return error;
    },
  );

interface InvokeOptions {
  readonly config?: Readonly<Record<string, unknown>>;
  readonly credentials?: DriverCredentialHandle | Readonly<Record<string, string>>;
  readonly http?: FakeHttp;
  readonly operation: string;
  readonly arguments?: Readonly<Record<string, unknown>>;
}

const isCredentialHandle = (
  credentials: DriverCredentialHandle | Readonly<Record<string, string>>,
): credentials is DriverCredentialHandle => "get" in credentials;

const toCredentialHandle = (
  credentials: DriverCredentialHandle | Readonly<Record<string, string>> | undefined,
): DriverCredentialHandle => {
  if (credentials === undefined) return fakeCredentials({});
  return isCredentialHandle(credentials) ? credentials : fakeCredentials(credentials);
};

const invokeHttp = (options: InvokeOptions) => {
  const http = options.http ?? fakeHttp(() => jsonResponse(200, { ok: true }));
  return {
    http,
    effect: customHttpDriver.invoke({
      connectionId: "conn-1",
      agentId: "agent-1",
      config: options.config ?? httpConfig(),
      credentials: toCredentialHandle(options.credentials),
      http: http.client,
      operation: options.operation,
      arguments: options.arguments ?? {},
      allowedDestinations: [],
    }),
  };
};

const inboundRequest = (
  headers: Readonly<Record<string, string>>,
  rawBodyText: string,
): {
  readonly headers: Readonly<Record<string, string>>;
  readonly rawBody: Uint8Array;
  readonly rawBodyText: string;
  readonly query: Readonly<Record<string, string>>;
} => ({
  headers,
  rawBody: new TextEncoder().encode(rawBodyText),
  rawBodyText,
  query: {},
});

const hmacSignature = (secret: string, body: Uint8Array | string): string => {
  const bytes = typeof body === "string" ? new TextEncoder().encode(body) : body;
  return `sha256=${NodeCrypto.createHmac("sha256", secret).update(Buffer.from(bytes)).digest("hex")}`;
};

const sha256Hex = (body: string): string =>
  NodeCrypto.createHash("sha256").update(Buffer.from(body, "utf8")).digest("hex");

const headerValuesFor = (
  headers: Readonly<Record<string, string>> | undefined,
  name: string,
): Array<string> => {
  if (headers === undefined) return [];
  const wanted = name.toLowerCase();
  return Object.entries(headers)
    .filter(([key]) => key.toLowerCase() === wanted)
    .map(([, value]) => value);
};

describe("customHttpDriver config validation", () => {
  it.effect("accepts a valid config and keeps healthPath", () =>
    Effect.gen(function* () {
      const validated = yield* customHttpDriver.validateConfig(
        httpConfig({ healthPath: "/health", defaultHeaders: { "X-Trace": "1" } }),
      );
      assert.strictEqual(validated["baseUrl"], "https://api.example.com/v1");
      assert.strictEqual(validated["healthPath"], "/health");
      assert.deepStrictEqual(validated["defaultHeaders"], { "X-Trace": "1" });
      assert.deepStrictEqual(validated["operations"], OPERATIONS);

      const none = yield* customHttpDriver.validateConfig({
        baseUrl: "http://127.0.0.1:9000/api/",
        authType: "none",
        allowPrivateNetwork: true,
      });
      assert.strictEqual(none["allowPrivateNetwork"], true);
      assert.deepStrictEqual(none["operations"], []);
    }),
  );

  it.effect("rejects unsafe base URLs, auth settings, paths and headers", () =>
    Effect.gen(function* () {
      const invalidConfigs: ReadonlyArray<Readonly<Record<string, unknown>>> = [
        { baseUrl: "ftp://api.example.com", authType: "none" },
        { baseUrl: "https://user:pass@api.example.com", authType: "none" },
        { baseUrl: "https://user@api.example.com", authType: "none" },
        { baseUrl: "https://api.example.com/v1?token=1", authType: "none" },
        { baseUrl: "https://api.example.com/v1#frag", authType: "none" },
        { baseUrl: "https://api.example.com/v1", authType: "api-key" },
        {
          baseUrl: "https://api.example.com/v1",
          authType: "none",
          defaultHeaders: { "Bad Header": "x" },
        },
        {
          baseUrl: "https://api.example.com/v1",
          authType: "none",
          defaultHeaders: { "X-Test": "a\r\nb" },
        },
        {
          baseUrl: "https://api.example.com/v1",
          authType: "none",
          operations: [{ name: "a", method: "GET", pathTemplate: "users" }],
        },
        {
          baseUrl: "https://api.example.com/v1",
          authType: "none",
          operations: [{ name: "a", method: "GET", pathTemplate: "/users/../admin" }],
        },
        {
          baseUrl: "https://api.example.com/v1",
          authType: "none",
          operations: [{ name: "a", method: "GET", pathTemplate: "/users?x=1" }],
        },
        {
          baseUrl: "https://api.example.com/v1",
          authType: "none",
          operations: [{ name: "a", method: "GET", pathTemplate: "/users#frag" }],
        },
        {
          baseUrl: "https://api.example.com/v1",
          authType: "none",
          operations: [{ name: "a", method: "GET", pathTemplate: "/users\\x" }],
        },
        {
          baseUrl: "https://api.example.com/v1",
          authType: "none",
          operations: [{ name: "a", method: "GET", pathTemplate: "https://evil.example/a" }],
        },
        {
          baseUrl: "https://api.example.com/v1",
          authType: "none",
          operations: [{ name: "a", method: "GET", pathTemplate: "/bad/{na-me}" }],
        },
        {
          baseUrl: "https://api.example.com/v1",
          authType: "none",
          operations: [
            { name: "dup", method: "GET", pathTemplate: "/a" },
            { name: "dup", method: "GET", pathTemplate: "/b" },
          ],
        },
        { baseUrl: "https://api.example.com/v1", authType: "none", healthPath: "health" },
        { baseUrl: "https://api.example.com/v1", authType: "none", healthPath: "/health/{id}" },
      ];
      for (const config of invalidConfigs) {
        yield* expectDriverError(customHttpDriver.validateConfig(config), "HTTP_INVALID_CONFIG");
      }
    }),
  );
});

describe("customHttpDriver.test", () => {
  it.effect("sends a safe authenticated GET probe and reports the host", () =>
    Effect.gen(function* () {
      const http = fakeHttp(() => jsonResponse(200, { status: "ok" }));
      const result = yield* customHttpDriver.test({
        connectionId: "conn-1",
        config: httpConfig({
          authType: "bearer",
          healthPath: "/health",
          defaultHeaders: { "X-Trace": "probe", Authorization: "Bearer agent-supplied" },
        }),
        credentials: fakeCredentials({ "bearer-token": "probe-token" }),
        http: http.client,
      });
      assert.deepStrictEqual(result, { ok: true, accountLabel: "api.example.com" });
      assert.strictEqual(http.requests.length, 1);
      const request = http.requests[0]!;
      assert.strictEqual(request.method, "GET");
      assert.strictEqual(request.url, "https://api.example.com/v1/health");
      assert.deepStrictEqual(headerValuesFor(request.headers, "authorization"), [
        "Bearer probe-token",
      ]);
      assert.strictEqual(request.headers?.["X-Trace"], "probe");
      assert.strictEqual(request.allowPrivateNetwork, false);
      assert.isUndefined(request.allowHttpOnPrivate);
      assert.isUndefined(request.body);
    }),
  );

  it.effect("propagates private network and http flags for local probes", () =>
    Effect.gen(function* () {
      const http = fakeHttp(() => textResponse(204, ""));
      const result = yield* customHttpDriver.test({
        connectionId: "conn-1",
        config: httpConfig({
          baseUrl: "http://127.0.0.1:9000/api/",
          allowPrivateNetwork: true,
        }),
        credentials: fakeCredentials({}),
        http: http.client,
      });
      assert.isTrue(result.ok);
      assert.strictEqual(http.requests[0]!.url, "http://127.0.0.1:9000/api");
      assert.strictEqual(http.requests[0]!.allowPrivateNetwork, true);
      assert.strictEqual(http.requests[0]!.allowHttpOnPrivate, true);
    }),
  );

  it.effect("maps probe failures and missing credentials into structured results", () =>
    Effect.gen(function* () {
      const successHttp = fakeHttp(() => jsonResponse(200, { ok: true }));

      const missing = yield* customHttpDriver.test({
        connectionId: "conn-1",
        config: httpConfig({ authType: "bearer" }),
        credentials: fakeCredentials({}),
        http: successHttp.client,
      });
      assert.isFalse(missing.ok);
      assert.strictEqual(missing.errorCode, "HTTP_AUTH_MISSING");
      assert.strictEqual(successHttp.requests.length, 0);

      const apiKeyMissingHeader = yield* customHttpDriver.test({
        connectionId: "conn-1",
        config: httpConfig({ authType: "api-key" }),
        credentials: fakeCredentials({ "api-key": "k" }),
        http: successHttp.client,
      });
      assert.isFalse(apiKeyMissingHeader.ok);
      assert.strictEqual(apiKeyMissingHeader.errorCode, "HTTP_INVALID_CONFIG");

      const unauthorizedHttp = fakeHttp(() => textResponse(401, "no"));
      const unauthorized = yield* customHttpDriver.test({
        connectionId: "conn-1",
        config: httpConfig({ authType: "bearer" }),
        credentials: fakeCredentials({ "bearer-token": "bad" }),
        http: unauthorizedHttp.client,
      });
      assert.isFalse(unauthorized.ok);
      assert.strictEqual(unauthorized.errorCode, "HTTP_AUTH_FAILED");

      const forbiddenHttp = fakeHttp(() => textResponse(403, "no"));
      const forbidden = yield* customHttpDriver.test({
        connectionId: "conn-1",
        config: httpConfig({ authType: "bearer" }),
        credentials: fakeCredentials({ "bearer-token": "bad" }),
        http: forbiddenHttp.client,
      });
      assert.isFalse(forbidden.ok);
      assert.strictEqual(forbidden.errorCode, "HTTP_AUTH_FAILED");

      const failing = failingHttp();
      const probeFailed = yield* customHttpDriver.test({
        connectionId: "conn-1",
        config: httpConfig(),
        credentials: fakeCredentials({}),
        http: failing.client,
      });
      assert.isFalse(probeFailed.ok);
      assert.strictEqual(probeFailed.errorCode, "HTTP_PROBE_FAILED");

      const serverErrorHttp = fakeHttp(() => textResponse(503, "down"));
      const serverError = yield* customHttpDriver.test({
        connectionId: "conn-1",
        config: httpConfig(),
        credentials: fakeCredentials({}),
        http: serverErrorHttp.client,
      });
      assert.isFalse(serverError.ok);
      assert.strictEqual(serverError.errorCode, "HTTP_PROBE_FAILED");

      const invalidConfig = yield* customHttpDriver.test({
        connectionId: "conn-1",
        config: { baseUrl: "not-a-url", authType: "none" },
        credentials: fakeCredentials({}),
        http: successHttp.client,
      });
      assert.isFalse(invalidConfig.ok);
      assert.strictEqual(invalidConfig.errorCode, "HTTP_INVALID_CONFIG");
    }),
  );
});

describe("customHttpDriver.listOperations", () => {
  it.effect("derives operation descriptors from the declared operations", () =>
    Effect.gen(function* () {
      const http = fakeHttp(() => jsonResponse(200, {}));
      const descriptors = yield* customHttpDriver.listOperations({
        connectionId: "conn-1",
        config: httpConfig(),
        credentials: fakeCredentials({}),
        http: http.client,
      });
      assert.deepStrictEqual(
        descriptors.map((descriptor) => [
          descriptor.name,
          descriptor.readOnly,
          descriptor.destructive,
        ]),
        [
          ["getUser", true, false],
          ["createItem", false, false],
          ["updateItem", false, true],
          ["deleteItem", false, true],
        ],
      );
      assert.strictEqual(descriptors[0]!.description, "Fetch a user");
      assert.strictEqual(descriptors[1]!.description, "POST /items");

      const getUserSchema = descriptors[0]!.inputSchema as {
        readonly properties: Record<string, Record<string, unknown>>;
      };
      assert.deepStrictEqual(getUserSchema.properties["path"]?.["required"], ["id"]);
      const getUserPathProperties = getUserSchema.properties["path"]?.["properties"] as
        | Record<string, unknown>
        | undefined;
      assert.deepStrictEqual(getUserPathProperties?.["id"], { type: "string" });
      assert.deepStrictEqual(getUserSchema.properties["query"]?.["required"], ["page"]);
      assert.isUndefined(getUserSchema.properties["body"]);

      const createSchema = descriptors[1]!.inputSchema as {
        readonly properties: Record<string, Record<string, unknown>>;
      };
      assert.deepStrictEqual(createSchema.properties["body"], {
        type: "object",
        properties: { name: { type: "string" } },
      });
    }),
  );

  it.effect("rejects invalid configs", () =>
    Effect.gen(function* () {
      const http = fakeHttp(() => jsonResponse(200, {}));
      yield* expectDriverError(
        customHttpDriver.listOperations({
          connectionId: "conn-1",
          config: { baseUrl: "https://user:pass@api.example.com", authType: "none" },
          credentials: fakeCredentials({}),
          http: http.client,
        }),
        "HTTP_INVALID_CONFIG",
      );
    }),
  );
});

describe("customHttpDriver.invoke", () => {
  it.effect("interpolates path params, encodes query args and keeps the base path", () =>
    Effect.gen(function* () {
      const http = fakeHttp(() => jsonResponse(200, { id: "user-1", name: "Ada" }));
      const result = yield* invokeHttp({
        http,
        operation: "getUser",
        arguments: {
          path: { id: "user 42" },
          query: { include: "roles&teams", page: 2 },
        },
      }).effect;
      assert.deepStrictEqual(result, {
        ok: true,
        data: { id: "user-1", name: "Ada" },
        externalResultId: "user-1",
      });
      assert.strictEqual(http.requests.length, 1);
      const request = http.requests[0]!;
      assert.strictEqual(request.method, "GET");
      assert.strictEqual(
        request.url,
        "https://api.example.com/v1/users/user%2042?include=roles%26teams&page=2",
      );
      assert.isUndefined(request.body);
      assert.strictEqual(request.allowPrivateNetwork, false);

      const optional = yield* invokeHttp({
        http,
        operation: "getUser",
        arguments: { path: { id: 7 }, query: { page: "3" } },
      }).effect;
      assert.isTrue(optional.ok);
      assert.strictEqual(http.requests[1]!.url, "https://api.example.com/v1/users/7?page=3");
    }),
  );

  it.effect("sends JSON bodies for write operations and parses text responses", () =>
    Effect.gen(function* () {
      const http = fakeHttp((request) =>
        request.method === "DELETE"
          ? textResponse(200, "deleted")
          : jsonResponse(201, { id: 42, name: "Widget" }),
      );
      const created = yield* invokeHttp({
        http,
        operation: "createItem",
        arguments: { body: { name: "Widget" } },
      }).effect;
      assert.deepStrictEqual(created, {
        ok: true,
        data: { id: 42, name: "Widget" },
        externalResultId: "42",
      });
      const createRequest = http.requests[0]!;
      assert.strictEqual(createRequest.method, "POST");
      assert.strictEqual(createRequest.url, "https://api.example.com/v1/items");
      assert.strictEqual(createRequest.body, '{"name":"Widget"}');
      assert.strictEqual(createRequest.headers?.["Content-Type"], "application/json");

      const updated = yield* invokeHttp({
        http,
        operation: "updateItem",
        arguments: { path: { id: "42" }, body: { name: "Renamed" } },
      }).effect;
      assert.isTrue(updated.ok);
      assert.strictEqual(http.requests[1]!.method, "PATCH");
      assert.strictEqual(http.requests[1]!.body, '{"name":"Renamed"}');

      const deleted = yield* invokeHttp({
        http,
        operation: "deleteItem",
        arguments: { path: { id: "42" } },
      }).effect;
      assert.deepStrictEqual(deleted, { ok: true, data: "deleted" });
      assert.strictEqual(http.requests[2]!.method, "DELETE");
      assert.isUndefined(http.requests[2]!.body);
      assert.strictEqual(http.requests[2]!.url, "https://api.example.com/v1/items/42");
    }),
  );

  it.effect("rejects path traversal, arbitrary URLs and undeclared arguments", () =>
    Effect.gen(function* () {
      const http = fakeHttp(() => jsonResponse(200, { ok: true }));

      for (const id of ["..", ".", "../admin", "a/b", "a\\b", "a\nb", ""]) {
        yield* expectDriverError(
          invokeHttp({
            http,
            operation: "getUser",
            arguments: { path: { id }, query: { page: 1 } },
          }).effect,
          "HTTP_INVALID_ARGUMENTS",
        );
      }
      for (const args of [
        { url: "https://evil.example/steal", path: { id: "1" }, query: { page: 1 } },
        { headers: { Host: "evil.example" }, path: { id: "1" }, query: { page: 1 } },
        { method: "POST", path: { id: "1" }, query: { page: 1 } },
      ]) {
        yield* expectDriverError(
          invokeHttp({ http, operation: "getUser", arguments: args }).effect,
          "HTTP_INVALID_ARGUMENTS",
        );
      }
      yield* expectDriverError(
        invokeHttp({
          http,
          operation: "getUser",
          arguments: { path: { id: "1" }, query: { page: 1, extra: "x" } },
        }).effect,
        "HTTP_INVALID_ARGUMENTS",
      );
      yield* expectDriverError(
        invokeHttp({
          http,
          operation: "getUser",
          arguments: { path: { id: "1" } },
        }).effect,
        "HTTP_INVALID_ARGUMENTS",
      );
      yield* expectDriverError(
        invokeHttp({
          http,
          operation: "getUser",
          arguments: { path: { id: "1", other: "2" }, query: { page: 1 } },
        }).effect,
        "HTTP_INVALID_ARGUMENTS",
      );
      yield* expectDriverError(
        invokeHttp({
          http,
          operation: "getUser",
          arguments: { path: { id: "1" }, query: { page: 1 }, body: { x: 1 } },
        }).effect,
        "HTTP_INVALID_ARGUMENTS",
      );
      yield* expectDriverError(
        invokeHttp({ http, operation: "notDeclared", arguments: {} }).effect,
        "HTTP_OPERATION_NOT_FOUND",
      );
      assert.strictEqual(http.requests.length, 0);
    }),
  );

  it.effect("injects bearer, api-key, basic and oauth auth headers last", () =>
    Effect.gen(function* () {
      const http = fakeHttp(() => jsonResponse(200, { ok: true }));
      const args = { path: { id: "1" }, query: { page: 1 } };

      yield* invokeHttp({
        http,
        config: httpConfig({
          authType: "bearer",
          defaultHeaders: { authorization: "Bearer agent", "X-Trace": "t1" },
        }),
        credentials: fakeCredentials({ "bearer-token": "real-bearer" }),
        operation: "getUser",
        arguments: args,
      }).effect;
      assert.deepStrictEqual(headerValuesFor(http.requests[0]!.headers, "authorization"), [
        "Bearer real-bearer",
      ]);
      assert.strictEqual(http.requests[0]!.headers?.["X-Trace"], "t1");

      yield* invokeHttp({
        http,
        config: httpConfig({ authType: "bearer" }),
        credentials: fakeCredentials({ token: "token-fallback" }),
        operation: "createItem",
        arguments: { body: { name: "x" } },
      }).effect;
      assert.deepStrictEqual(headerValuesFor(http.requests[1]!.headers, "authorization"), [
        "Bearer token-fallback",
      ]);

      yield* invokeHttp({
        http,
        config: httpConfig({
          authType: "api-key",
          apiKeyHeader: "X-Api-Key",
          defaultHeaders: { "x-api-key": "agent", "X-Other": "keep" },
        }),
        credentials: fakeCredentials({ "api-key": "real-key" }),
        operation: "getUser",
        arguments: args,
      }).effect;
      assert.deepStrictEqual(headerValuesFor(http.requests[2]!.headers, "x-api-key"), ["real-key"]);
      assert.strictEqual(http.requests[2]!.headers?.["X-Other"], "keep");

      yield* invokeHttp({
        http,
        config: httpConfig({
          authType: "basic",
          defaultHeaders: { Authorization: "Bearer agent" },
        }),
        credentials: fakeCredentials({ username: "alice", password: "s3cret" }),
        operation: "getUser",
        arguments: args,
      }).effect;
      const expectedBasic = `Basic ${Buffer.from("alice:s3cret", "utf8").toString("base64")}`;
      assert.deepStrictEqual(headerValuesFor(http.requests[3]!.headers, "authorization"), [
        expectedBasic,
      ]);

      yield* invokeHttp({
        http,
        config: httpConfig({ authType: "oauth" }),
        credentials: fakeCredentials({ "oauth-token": "oauth-access" }),
        operation: "getUser",
        arguments: args,
      }).effect;
      assert.deepStrictEqual(headerValuesFor(http.requests[4]!.headers, "authorization"), [
        "Bearer oauth-access",
      ]);

      yield* invokeHttp({
        http,
        config: httpConfig({ authType: "none", defaultHeaders: { "X-Trace": "none" } }),
        credentials: fakeCredentials({}),
        operation: "getUser",
        arguments: args,
      }).effect;
      assert.deepStrictEqual(headerValuesFor(http.requests[5]!.headers, "authorization"), []);
      assert.strictEqual(http.requests[5]!.headers?.["X-Trace"], "none");
    }),
  );

  it.effect("propagates network flags, requires credentials and maps HTTP failures", () =>
    Effect.gen(function* () {
      const localHttp = fakeHttp(() => jsonResponse(200, { ok: true }));
      yield* invokeHttp({
        http: localHttp,
        config: httpConfig({
          baseUrl: "http://localhost:8080/api",
          allowPrivateNetwork: true,
        }),
        operation: "getUser",
        arguments: { path: { id: "1" }, query: { page: 1 } },
      }).effect;
      assert.strictEqual(localHttp.requests[0]!.url, "http://localhost:8080/api/users/1?page=1");
      assert.strictEqual(localHttp.requests[0]!.allowPrivateNetwork, true);
      assert.strictEqual(localHttp.requests[0]!.allowHttpOnPrivate, true);

      const httpsHttp = fakeHttp(() => jsonResponse(200, { ok: true }));
      yield* invokeHttp({
        http: httpsHttp,
        config: httpConfig({ allowPrivateNetwork: true }),
        operation: "getUser",
        arguments: { path: { id: "1" }, query: { page: 1 } },
      }).effect;
      assert.strictEqual(httpsHttp.requests[0]!.allowPrivateNetwork, true);
      assert.isUndefined(httpsHttp.requests[0]!.allowHttpOnPrivate);

      yield* expectDriverError(
        invokeHttp({
          http: httpsHttp,
          config: httpConfig({ authType: "oauth" }),
          operation: "getUser",
          arguments: { path: { id: "1" }, query: { page: 1 } },
        }).effect,
        "HTTP_AUTH_MISSING",
      );

      const limitedHttp = fakeHttp(() => textResponse(429, "slow down"));
      const limited = yield* expectDriverError(
        invokeHttp({
          http: limitedHttp,
          operation: "getUser",
          arguments: { path: { id: "1" }, query: { page: 1 } },
        }).effect,
        "HTTP_RATE_LIMITED",
      );
      assert.isTrue(limited.retryable);

      const serverErrorHttp = fakeHttp(() => textResponse(500, "boom"));
      const serverError = yield* expectDriverError(
        invokeHttp({
          http: serverErrorHttp,
          operation: "getUser",
          arguments: { path: { id: "1" }, query: { page: 1 } },
        }).effect,
        "HTTP_REQUEST_FAILED",
      );
      assert.isTrue(serverError.retryable);

      const notFoundHttp = fakeHttp(() => jsonResponse(404, { error: "missing" }));
      const notFound = yield* expectDriverError(
        invokeHttp({
          http: notFoundHttp,
          operation: "getUser",
          arguments: { path: { id: "1" }, query: { page: 1 } },
        }).effect,
        "HTTP_REQUEST_FAILED",
      );
      assert.isFalse(notFound.retryable);
    }),
  );
});

describe("customHttpDriver.verifyInbound", () => {
  it.effect("verifies HMAC-SHA256 signatures over raw bytes across supported headers", () =>
    Effect.gen(function* () {
      const credentials = fakeCredentials({ "webhook-secret": "whsec_test" });
      const body = '{"event":"created","name":"héllo"}';
      const signature = hmacSignature("whsec_test", body);

      for (const header of ["x-webhook-signature-256", "x-hub-signature-256", "x-signature"]) {
        const result = yield* customHttpDriver.verifyInbound!({
          config: httpConfig(),
          credentials,
          request: inboundRequest({ [header]: signature }, body),
        });
        assert.deepStrictEqual(result, { verified: true }, header);
      }

      const upperHex = yield* customHttpDriver.verifyInbound!({
        config: httpConfig(),
        credentials,
        request: inboundRequest({ "x-webhook-signature-256": signature.toUpperCase() }, body),
      });
      assert.deepStrictEqual(upperHex, { verified: true });

      const tampered = yield* customHttpDriver.verifyInbound!({
        config: httpConfig(),
        credentials,
        request: inboundRequest({ "x-webhook-signature-256": signature }, `${body} `),
      });
      assert.deepStrictEqual(tampered, {
        verified: false,
        errorCode: "HTTP_WEBHOOK_SIGNATURE_INVALID",
      });

      const wrongFormat = yield* customHttpDriver.verifyInbound!({
        config: httpConfig(),
        credentials,
        request: inboundRequest(
          { "x-webhook-signature-256": signature.slice("sha256=".length) },
          body,
        ),
      });
      assert.deepStrictEqual(wrongFormat, {
        verified: false,
        errorCode: "HTTP_WEBHOOK_SIGNATURE_INVALID",
      });

      const camelSlot = yield* customHttpDriver.verifyInbound!({
        config: httpConfig(),
        credentials: fakeCredentials({ webhookSecret: "camel-secret" }),
        request: inboundRequest({ "x-signature": hmacSignature("camel-secret", body) }, body),
      });
      assert.deepStrictEqual(camelSlot, { verified: true });
    }),
  );

  it.effect("accepts a shared secret header or bearer token and rejects bad secrets", () =>
    Effect.gen(function* () {
      const credentials = fakeCredentials({ "webhook-secret": "shared-secret" });
      const request = inboundRequest({}, '{"id":"evt-1"}');

      const viaHeader = yield* customHttpDriver.verifyInbound!({
        config: httpConfig(),
        credentials,
        request: { ...request, headers: { "X-Webhook-Secret": "shared-secret" } },
      });
      assert.deepStrictEqual(viaHeader, { verified: true });

      const viaBearer = yield* customHttpDriver.verifyInbound!({
        config: httpConfig(),
        credentials,
        request: { ...request, headers: { authorization: "Bearer shared-secret" } },
      });
      assert.deepStrictEqual(viaBearer, { verified: true });

      const wrongHeader = yield* customHttpDriver.verifyInbound!({
        config: httpConfig(),
        credentials,
        request: { ...request, headers: { "x-webhook-secret": "nope" } },
      });
      assert.deepStrictEqual(wrongHeader, {
        verified: false,
        errorCode: "HTTP_WEBHOOK_UNAUTHORIZED",
      });

      const wrongBearer = yield* customHttpDriver.verifyInbound!({
        config: httpConfig(),
        credentials,
        request: { ...request, headers: { authorization: "Bearer nope" } },
      });
      assert.deepStrictEqual(wrongBearer, {
        verified: false,
        errorCode: "HTTP_WEBHOOK_UNAUTHORIZED",
      });

      const noCredentials = yield* customHttpDriver.verifyInbound!({
        config: httpConfig(),
        credentials: fakeCredentials({}),
        request,
      });
      assert.deepStrictEqual(noCredentials, {
        verified: false,
        errorCode: "HTTP_WEBHOOK_SECRET_MISSING",
      });

      const anonymous = yield* customHttpDriver.verifyInbound!({
        config: httpConfig(),
        credentials,
        request,
      });
      assert.deepStrictEqual(anonymous, {
        verified: false,
        errorCode: "HTTP_WEBHOOK_UNAUTHORIZED",
      });
    }),
  );
});

describe("customHttpDriver.normalizeInbound", () => {
  it.effect("extracts normalized fields from JSON webhook payloads", () =>
    Effect.gen(function* () {
      const body = JSON.stringify({
        id: "evt_123",
        type: "message.created",
        summary: "Hello\r\nworld\u0000",
        channel_id: "C9",
        sender_id: 77,
        user_name: "Ada",
        timestamp: 1_700_000_000,
        thread_id: "thr-1",
        workspace_id: "ws-1",
      });
      const event = yield* customHttpDriver.normalizeInbound!({
        config: httpConfig(),
        request: inboundRequest({ "x-webhook-id": "hdr_123" }, body),
      });
      assert.deepStrictEqual(event, {
        externalEventId: "hdr_123",
        externalAccountId: "ws-1",
        externalChannelId: "C9",
        externalThreadId: "thr-1",
        senderId: "77",
        senderName: "Ada",
        isSelfEvent: false,
        eventType: "message.created",
        text: "Hello\nworld",
        timestamp: "1700000000",
        metadata: {},
      });

      const fromPayloadId = yield* customHttpDriver.normalizeInbound!({
        config: httpConfig(),
        request: inboundRequest({}, body),
      });
      assert.strictEqual(fromPayloadId?.externalEventId, "evt_123");

      const fromEventId = yield* customHttpDriver.normalizeInbound!({
        config: httpConfig(),
        request: inboundRequest({}, JSON.stringify({ event_id: "evt_456", text: "plain" })),
      });
      assert.strictEqual(fromEventId?.externalEventId, "evt_456");
      assert.strictEqual(fromEventId?.eventType, "webhook");
      assert.strictEqual(fromEventId?.text, "plain");

      const hashedBody = "no id in this body";
      const hashed = yield* customHttpDriver.normalizeInbound!({
        config: httpConfig(),
        request: inboundRequest({}, hashedBody),
      });
      assert.strictEqual(hashed?.externalEventId, sha256Hex(hashedBody));
      assert.strictEqual(hashed?.text, hashedBody);
      assert.strictEqual(hashed?.isSelfEvent, false);
    }),
  );

  it.effect("returns null for empty requests without a header id and uses header metadata", () =>
    Effect.gen(function* () {
      const empty = yield* customHttpDriver.normalizeInbound!({
        config: httpConfig(),
        request: inboundRequest({}, ""),
      });
      assert.isNull(empty);

      const headerOnly = yield* customHttpDriver.normalizeInbound!({
        config: httpConfig(),
        request: inboundRequest({ "x-webhook-id": "evt_hdr", "x-webhook-event": "ping" }, ""),
      });
      assert.strictEqual(headerOnly?.externalEventId, "evt_hdr");
      assert.strictEqual(headerOnly?.eventType, "ping");
      assert.strictEqual(headerOnly?.text, "");
      assert.strictEqual(headerOnly?.isSelfEvent, false);

      const textBody = "line one\r\nline two\u0007";
      const plain = yield* customHttpDriver.normalizeInbound!({
        config: httpConfig(),
        request: inboundRequest(
          { "x-webhook-event-type": "deploy.finished", "x-webhook-id": "evt_text" },
          textBody,
        ),
      });
      assert.strictEqual(plain?.eventType, "deploy.finished");
      assert.strictEqual(plain?.text, "line one\nline two");
      assert.strictEqual(plain?.externalEventId, "evt_text");
    }),
  );
});
