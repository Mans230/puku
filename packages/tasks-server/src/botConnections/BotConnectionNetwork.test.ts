// oxlint-disable-next-line effecttsgo/node-builtin-import -- The live client tests run against a local Node HTTP server.
import * as NodeHttp from "node:http";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";

import {
  BotConnectionNetworkError,
  BotSafeHttpClient,
  BotSafeHttpClientLive,
  isGloballyRoutableIp,
  makeBotSafeHttpClient,
  sanitizeHeaders,
  validateDestinationUrl,
} from "./BotConnectionNetwork.ts";

const expectError = <A>(
  effect: Effect.Effect<A, BotConnectionNetworkError>,
  code: string,
): Effect.Effect<BotConnectionNetworkError> =>
  Effect.map(
    Effect.match(effect, {
      onFailure: (error) => error,
      onSuccess: () => {
        assert.fail(`Expected error ${code}, but the effect succeeded.`);
      },
    }),
    (error) => {
      assert.instanceOf(error, BotConnectionNetworkError);
      assert.equal(error.code, code);
      return error;
    },
  );

interface RecordedRequest {
  readonly method: string | undefined;
  readonly url: string | undefined;
  readonly headers: NodeHttp.IncomingHttpHeaders;
  readonly bodyText: string;
}

type TestServerHandler = (
  req: NodeHttp.IncomingMessage,
  res: NodeHttp.ServerResponse,
  bodyText: string,
) => void | Promise<void>;

interface TestServer {
  readonly port: number;
  readonly requests: Array<RecordedRequest>;
  readonly close: () => Promise<void>;
}

const startServer = (handler: TestServerHandler): Promise<TestServer> =>
  new Promise((resolve, reject) => {
    const requests: Array<RecordedRequest> = [];
    const server = NodeHttp.createServer((req, res) => {
      const chunks: Array<Buffer> = [];
      req.on("error", () => {});
      res.on("error", () => {});
      req.on("data", (chunk: Buffer) => chunks.push(chunk));
      req.on("end", () => {
        const bodyText = Buffer.concat(chunks).toString("utf8");
        requests.push({ method: req.method, url: req.url, headers: req.headers, bodyText });
        Promise.resolve(handler(req, res, bodyText)).catch(() => {
          res.destroy();
        });
      });
    });
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (address === null || typeof address === "string") {
        reject(new Error("Test server did not bind to a TCP port."));
        return;
      }
      resolve({
        port: address.port,
        requests,
        close: () =>
          new Promise<void>((done) => {
            server.closeAllConnections();
            server.close(() => done());
          }),
      });
    });
  });

const withServer = <A, E, R>(
  handler: TestServerHandler,
  use: (server: TestServer) => Effect.Effect<A, E, R>,
): Effect.Effect<A, E, R> =>
  Effect.flatMap(
    Effect.promise(() => startServer(handler)),
    (server) => use(server).pipe(Effect.ensuring(Effect.promise(() => server.close()))),
  );

const localOptions = (server: TestServer, path: string) => ({
  url: `http://127.0.0.1:${server.port}${path}`,
  allowPrivateNetwork: true,
  allowHttpOnPrivate: true,
});

it("isGloballyRoutableIp accepts only public unicast addresses", () => {
  for (const address of [
    "8.8.8.8",
    "1.1.1.1",
    "93.184.216.34",
    "172.32.0.1",
    "100.128.0.1",
    "2606:4700:4700::1111",
    "2001:4860:4860::8888",
  ]) {
    assert.isTrue(isGloballyRoutableIp(address), address);
  }
  for (const address of [
    "0.0.0.0",
    "0.1.2.3",
    "10.0.0.1",
    "100.64.0.1",
    "100.127.255.254",
    "127.0.0.1",
    "169.254.169.254",
    "172.16.0.1",
    "172.31.255.255",
    "192.0.0.1",
    "192.0.2.1",
    "192.88.99.1",
    "192.168.1.1",
    "198.18.0.1",
    "198.19.255.255",
    "198.51.100.1",
    "203.0.113.1",
    "224.0.0.1",
    "239.255.255.255",
    "240.0.0.1",
    "255.255.255.255",
    "::",
    "::1",
    "fe80::1",
    "fc00::1",
    "fd12:3456::1",
    "ff02::1",
    "::ffff:127.0.0.1",
    "::ffff:8.8.8.8",
    "2001::1",
    "2001:db8::1",
    "2002:0808:0808::1",
    "3fff::1",
    "64:ff9b::808:808",
    "",
    "localhost",
    "example.com",
  ]) {
    assert.isFalse(isGloballyRoutableIp(address), address);
  }
});

it.effect("validateDestinationUrl allows public https destinations after public DNS answers", () =>
  Effect.gen(function* () {
    let lookups = 0;
    const url = yield* validateDestinationUrl("https://api.example.com/v1/items?q=1", {
      dnsLookup: () => {
        lookups += 1;
        return [{ address: "93.184.216.34", family: 4 }];
      },
    });
    assert.equal(url.href, "https://api.example.com/v1/items?q=1");
    assert.equal(lookups, 1);

    const literal = yield* validateDestinationUrl("https://8.8.8.8/dns", {
      dnsLookup: () => {
        assert.fail("IP literals must not trigger DNS lookups.");
      },
    });
    assert.equal(literal.href, "https://8.8.8.8/dns");
  }),
);

it.effect("validateDestinationUrl rejects bad URLs, credentials, schemes, and plain http", () =>
  Effect.gen(function* () {
    yield* expectError(validateDestinationUrl("not a url"), "INVALID_URL");
    yield* expectError(validateDestinationUrl(""), "INVALID_URL");
    yield* expectError(
      validateDestinationUrl("https://user:pass@example.com/"),
      "USERINFO_NOT_ALLOWED",
    );
    yield* expectError(validateDestinationUrl("https://user@example.com/"), "USERINFO_NOT_ALLOWED");
    yield* expectError(validateDestinationUrl("ftp://example.com/"), "PROTOCOL_NOT_ALLOWED");
    yield* expectError(validateDestinationUrl("file:///etc/passwd"), "PROTOCOL_NOT_ALLOWED");
    yield* expectError(validateDestinationUrl("http://example.com/"), "HTTP_NOT_ALLOWED");
    yield* expectError(
      validateDestinationUrl("http://example.com/", { allowPrivateNetwork: true }),
      "HTTP_NOT_ALLOWED",
    );
    yield* expectError(
      validateDestinationUrl("http://example.com/", { allowHttpOnPrivate: true }),
      "HTTP_NOT_ALLOWED",
    );
    const allowed = yield* validateDestinationUrl("http://example.com/", {
      allowPrivateNetwork: true,
      allowHttpOnPrivate: true,
    });
    assert.equal(allowed.protocol, "http:");
  }),
);

it.effect(
  "validateDestinationUrl rejects local hostnames and private addresses unless allowed",
  () =>
    Effect.gen(function* () {
      const failLookup = () => {
        assert.fail("Blocked destinations must not be resolved.");
      };
      yield* expectError(
        validateDestinationUrl("https://localhost/", { dnsLookup: failLookup }),
        "PRIVATE_HOSTNAME_BLOCKED",
      );
      yield* expectError(
        validateDestinationUrl("https://LOCALHOST./", { dnsLookup: failLookup }),
        "PRIVATE_HOSTNAME_BLOCKED",
      );
      yield* expectError(
        validateDestinationUrl("https://printer.local/", { dnsLookup: failLookup }),
        "PRIVATE_HOSTNAME_BLOCKED",
      );
      yield* expectError(
        validateDestinationUrl("https://metadata.internal/", { dnsLookup: failLookup }),
        "PRIVATE_HOSTNAME_BLOCKED",
      );
      for (const address of [
        "127.0.0.1",
        "169.254.169.254",
        "10.0.0.5",
        "172.16.4.2",
        "192.168.1.10",
        "[::1]",
        "[::ffff:127.0.0.1]",
        "[fe80::1]",
      ]) {
        yield* expectError(
          validateDestinationUrl(`https://${address}/`, { dnsLookup: failLookup }),
          "ADDRESS_NOT_ALLOWED",
        );
      }
      for (const raw of [
        "https://localhost/",
        "https://printer.local/",
        "https://127.0.0.1/",
        "https://169.254.169.254/",
        "https://10.0.0.5/",
        "https://[::1]/",
      ]) {
        const url = yield* validateDestinationUrl(raw, {
          allowPrivateNetwork: true,
          dnsLookup: failLookup,
        });
        assert.equal(url.protocol, "https:");
      }
      const httpLocal = yield* validateDestinationUrl("http://localhost:8080/health", {
        allowPrivateNetwork: true,
        allowHttpOnPrivate: true,
        dnsLookup: failLookup,
      });
      assert.equal(httpLocal.href, "http://localhost:8080/health");
    }),
);

it.effect("validateDestinationUrl rejects private DNS answers and resolution failures", () =>
  Effect.gen(function* () {
    yield* expectError(
      validateDestinationUrl("https://api.example.com/", {
        dnsLookup: () => [{ address: "10.1.2.3", family: 4 }],
      }),
      "ADDRESS_NOT_ALLOWED",
    );
    yield* expectError(
      validateDestinationUrl("https://api.example.com/", {
        dnsLookup: () => [
          { address: "93.184.216.34", family: 4 },
          { address: "192.168.0.10", family: 4 },
        ],
      }),
      "ADDRESS_NOT_ALLOWED",
    );
    yield* expectError(
      validateDestinationUrl("https://api.example.com/", {
        dnsLookup: () => [{ address: "127.0.0.1", family: 4 }],
      }),
      "ADDRESS_NOT_ALLOWED",
    );
    yield* expectError(
      validateDestinationUrl("https://api.example.com/", { dnsLookup: () => [] }),
      "DNS_RESOLUTION_FAILED",
    );
    yield* expectError(
      validateDestinationUrl("https://api.example.com/", {
        dnsLookup: () => Promise.reject(new Error("NXX")),
      }),
      "DNS_RESOLUTION_FAILED",
    );
    yield* expectError(
      validateDestinationUrl("https://api.example.com/", {
        dnsLookup: () => {
          throw new Error("sync failure");
        },
      }),
      "DNS_RESOLUTION_FAILED",
    );
    const publicV6 = yield* validateDestinationUrl("https://api.example.com/", {
      dnsLookup: () => [{ address: "2606:4700:4700::1111", family: 6 }],
    });
    assert.equal(publicV6.hostname, "api.example.com");
    const allowedPrivate = yield* validateDestinationUrl("https://api.example.com/", {
      allowPrivateNetwork: true,
      dnsLookup: () => {
        assert.fail("Private network mode must not resolve the host.");
      },
    });
    assert.equal(allowedPrivate.hostname, "api.example.com");
  }),
);

it.effect("sanitizeHeaders preserves safe headers and rejects invalid or forbidden ones", () =>
  Effect.gen(function* () {
    const headers = yield* sanitizeHeaders({
      "Content-Type": "application/json",
      "X-Custom-Header": "one, two",
    });
    assert.deepEqual(headers, {
      "Content-Type": "application/json",
      "X-Custom-Header": "one, two",
    });

    const badHeaders: ReadonlyArray<Record<string, string>> = [
      { "X-Test": "value\r\nX-Injected: evil" },
      { "X-Test": "value\nX-Injected: evil" },
      { "X-Test": "value\r" },
      { "X-Test": "value\u0000" },
      { "Bad Header": "value" },
      { "X-Test:": "value" },
      { "": "value" },
      { "X-Test": "a", "x-test": "b" },
    ];
    for (const bad of badHeaders) {
      yield* expectError(sanitizeHeaders(bad), "INVALID_HEADER");
    }

    for (const name of [
      "Host",
      "Content-Length",
      "Transfer-Encoding",
      "Connection",
      "Keep-Alive",
      "Upgrade",
      "Proxy-Authorization",
      "Proxy-Connection",
      "TE",
      "Trailer",
      "Cookie",
      "Forwarded",
      "X-Forwarded-For",
      "X-Forwarded-Host",
      "X-Forwarded-Proto",
    ]) {
      yield* expectError(sanitizeHeaders({ [name]: "value" }), "FORBIDDEN_HEADER");
    }

    yield* expectError(
      sanitizeHeaders({ Authorization: "Bearer token" }),
      "AUTHORIZATION_HEADER_NOT_ALLOWED",
    );
    yield* expectError(
      sanitizeHeaders({ authorization: "Bearer token" }, { allowAuthorization: false }),
      "AUTHORIZATION_HEADER_NOT_ALLOWED",
    );
    const allowed = yield* sanitizeHeaders(
      { Authorization: "Bearer token", Accept: "*/*" },
      { allowAuthorization: true },
    );
    assert.deepEqual(allowed, { Authorization: "Bearer token", Accept: "*/*" });
    assert.deepEqual(yield* sanitizeHeaders(undefined), {});
  }),
);

it.effect(
  "makeBotSafeHttpClient rejects gated headers and oversized request bodies before connecting",
  () =>
    Effect.gen(function* () {
      const client = makeBotSafeHttpClient({ maxRequestBytes: 8 });
      yield* expectError(
        client.request({
          url: "http://127.0.0.1:1/",
          allowPrivateNetwork: true,
          allowHttpOnPrivate: true,
          headers: { Authorization: "Bearer token" },
        }),
        "AUTHORIZATION_HEADER_NOT_ALLOWED",
      );
      yield* expectError(
        client.request({
          url: "http://127.0.0.1:1/",
          allowPrivateNetwork: true,
          allowHttpOnPrivate: true,
          headers: { Host: "evil.test" },
        }),
        "FORBIDDEN_HEADER",
      );
      yield* expectError(
        client.request({
          url: "http://127.0.0.1:1/",
          method: "POST",
          body: "x".repeat(9),
          allowPrivateNetwork: true,
          allowHttpOnPrivate: true,
        }),
        "REQUEST_BODY_TOO_LARGE",
      );
    }),
);

it.live("sends buffered GET and POST requests through a local server", () =>
  withServer(
    (req, res, bodyText) => {
      if (req.method === "POST") {
        res.writeHead(201, { "content-type": "text/plain", "x-reply": "created" });
        res.end(`echo:${bodyText}`);
        return;
      }
      res.writeHead(200, { "content-type": "text/plain" });
      res.end("hello");
    },
    (server) =>
      Effect.gen(function* () {
        const client = makeBotSafeHttpClient();
        const get = yield* client.request({
          ...localOptions(server, "/hello"),
          headers: { "X-Test": "yes" },
        });
        assert.equal(get.status, 200);
        assert.equal(get.statusText, "OK");
        assert.equal(get.bodyText, "hello");
        assert.deepEqual([...get.body], [...new TextEncoder().encode("hello")]);
        assert.equal(get.headers["content-type"], "text/plain");
        assert.equal(get.url, `http://127.0.0.1:${server.port}/hello`);

        const post = yield* client.request({
          ...localOptions(server, "/echo"),
          method: "POST",
          headers: { "Content-Type": "text/plain" },
          body: "ping",
        });
        assert.equal(post.status, 201);
        assert.equal(post.bodyText, "echo:ping");
        assert.equal(post.headers["x-reply"], "created");
        assert.equal(server.requests.length, 2);
        assert.equal(server.requests[0]!.headers["x-test"], "yes");
        assert.equal(server.requests[1]!.bodyText, "ping");
        assert.equal(server.requests[1]!.headers["content-length"], "4");
        assert.equal(server.requests[1]!.headers["content-type"], "text/plain");
      }),
  ),
);

it.live("serves requests through BotSafeHttpClientLive", () =>
  withServer(
    (_req, res) => {
      res.writeHead(200, { "content-type": "text/plain" });
      res.end("via-layer");
    },
    (server) =>
      Effect.gen(function* () {
        const client = yield* BotSafeHttpClient;
        const response = yield* client.request(localOptions(server, "/"));
        assert.equal(response.status, 200);
        assert.equal(response.bodyText, "via-layer");
      }),
  ).pipe(Effect.provide(BotSafeHttpClientLive)),
);

it.live("enforces the response body cap for chunked and declared-length responses", () =>
  Effect.gen(function* () {
    const client = makeBotSafeHttpClient({ maxResponseBytes: 100 });
    yield* withServer(
      (req, res) => {
        if (req.url === "/exact") {
          res.writeHead(200, { "content-type": "text/plain" });
          res.end("x".repeat(100));
          return;
        }
        if (req.url === "/declared") {
          res.writeHead(200, { "content-type": "text/plain", "content-length": "500" });
          res.end("y".repeat(500));
          return;
        }
        res.writeHead(200, { "content-type": "text/plain" });
        for (let index = 0; index < 8; index += 1) res.write("z".repeat(32));
        res.end();
      },
      (server) =>
        Effect.gen(function* () {
          const exact = yield* client.request(localOptions(server, "/exact"));
          assert.equal(exact.body.byteLength, 100);
          yield* expectError(
            client.request(localOptions(server, "/declared")),
            "RESPONSE_BODY_TOO_LARGE",
          );
          yield* expectError(
            client.request(localOptions(server, "/chunked")),
            "RESPONSE_BODY_TOO_LARGE",
          );
        }),
    );
  }),
);

it.live("times out a request when the server never responds", () =>
  withServer(
    () => {},
    (server) =>
      Effect.gen(function* () {
        const client = makeBotSafeHttpClient({ timeoutMs: 100 });
        yield* expectError(client.request(localOptions(server, "/hang")), "REQUEST_TIMEOUT");
      }),
  ),
);

it.live("blocks redirects without forwarding credentials to the redirect target", () =>
  withServer(
    (_req, res) => {
      res.writeHead(200, { "content-type": "text/plain" });
      res.end("target reached");
    },
    (target) =>
      withServer(
        (_req, res) => {
          res.writeHead(302, { location: `http://127.0.0.1:${target.port}/steal` });
          res.end();
        },
        (origin) =>
          Effect.gen(function* () {
            const client = makeBotSafeHttpClient();
            yield* expectError(
              client.request({
                ...localOptions(origin, "/redirect"),
                headers: { Authorization: "Bearer secret-token" },
                allowAuthorization: true,
              }),
              "REDIRECT_BLOCKED",
            );
            assert.equal(origin.requests.length, 1);
            assert.equal(origin.requests[0]!.headers.authorization, "Bearer secret-token");
            assert.equal(target.requests.length, 0);
          }),
      ),
  ),
);

it.live("re-checks DNS at connection time and blocks a rebinding answer", () =>
  Effect.gen(function* () {
    const client = makeBotSafeHttpClient();
    let calls = 0;
    const dnsLookup = () => {
      calls += 1;
      return calls === 1
        ? [{ address: "93.184.216.34", family: 4 }]
        : [{ address: "127.0.0.1", family: 4 }];
    };
    yield* expectError(
      client.request({ url: "https://rebind.test/collect", dnsLookup }),
      "ADDRESS_NOT_ALLOWED",
    );
    assert.equal(calls, 2);
  }),
);

it.live("streams response chunks through requestStream", () =>
  withServer(
    (_req, res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write("event: one\n\n");
      res.write("event: two\n\n");
      res.end();
    },
    (server) =>
      Effect.gen(function* () {
        const client = makeBotSafeHttpClient();
        const streamed = yield* client.requestStream(localOptions(server, "/events"));
        assert.equal(streamed.status, 200);
        assert.equal(streamed.headers["content-type"], "text/event-stream");
        const chunks = yield* Stream.runCollect(streamed.body);
        const text = chunks.map((chunk) => new TextDecoder().decode(chunk)).join("");
        assert.equal(text, "event: one\n\nevent: two\n\n");
        yield* streamed.close;
      }),
  ),
);

it.live("enforces the response cap on requestStream", () =>
  withServer(
    (_req, res) => {
      res.writeHead(200, { "content-type": "text/plain" });
      for (let index = 0; index < 8; index += 1) res.write("w".repeat(32));
      res.end();
    },
    (server) =>
      Effect.gen(function* () {
        const client = makeBotSafeHttpClient({ maxResponseBytes: 64 });
        const streamed = yield* client.requestStream(localOptions(server, "/big"));
        yield* expectError(Stream.runCollect(streamed.body), "RESPONSE_BODY_TOO_LARGE");
      }),
  ),
);

it.live("blocks redirects and times out while opening a stream", () =>
  Effect.gen(function* () {
    yield* withServer(
      (_req, res) => {
        res.writeHead(302, { location: "http://127.0.0.1:1/steal" });
        res.end();
      },
      (redirectServer) =>
        Effect.gen(function* () {
          const client = makeBotSafeHttpClient();
          yield* expectError(
            client.requestStream(localOptions(redirectServer, "/redirect")),
            "REDIRECT_BLOCKED",
          );
        }),
    );
    yield* withServer(
      () => {},
      (hangServer) =>
        Effect.gen(function* () {
          const client = makeBotSafeHttpClient({ timeoutMs: 100 });
          yield* expectError(
            client.requestStream(localOptions(hangServer, "/hang")),
            "REQUEST_TIMEOUT",
          );
        }),
    );
  }),
);
