// oxlint-disable effecttsgo/node-builtin-import -- The tests speak HTTP to the real loopback listener.
import * as NodeHttp from "node:http";
import type * as NodeNet from "node:net";

import { describe, expect, it } from "@effect/vitest";

import * as HttpFront from "./HttpFront.ts";

const settings: HttpFront.HttpFrontSettings = {
  publicOrigin: "https://relay.example.test",
  trustedProxyHops: 1,
  maxBodyBytes: 1024,
};

const convert = (
  url: string,
  rawHeaders: ReadonlyArray<string>,
  overrides: Partial<HttpFront.HttpFrontSettings> = {},
  peerAddress = "127.0.0.1",
) =>
  HttpFront.toRelayRequest({ method: "GET", url, rawHeaders, peerAddress }, undefined, {
    ...settings,
    ...overrides,
  });

describe("Node relay HTTP front", () => {
  it("takes the request URL from the configured origin, never from the client", () => {
    const request = convert("/v1/environments?x=1", [
      "Host",
      "attacker.example",
      "X-Forwarded-Host",
      "attacker.example",
      "X-Forwarded-Proto",
      "http",
      "Forwarded",
      "host=attacker.example;proto=http",
      "X-Original-URL",
      "/admin",
    ]);
    expect(request?.url).toBe("https://relay.example.test/v1/environments?x=1");
    expect(request?.headers.get("host")).toBe("relay.example.test");
    for (const name of ["x-forwarded-host", "x-forwarded-proto", "forwarded", "x-original-url"]) {
      expect(request?.headers.get(name)).toBeNull();
    }
  });

  it("keeps a target that looks like another host on the public origin", () => {
    expect(convert("//attacker.example/v1/x", [])?.url).toBe(
      "https://relay.example.test//attacker.example/v1/x",
    );
    expect(
      convert("/\\attacker.example/x", [])?.url.startsWith("https://relay.example.test/"),
    ).toBe(true);
    expect(convert("https://attacker.example/v1/x", [])).toBeNull();
    expect(convert("attacker.example:443", [])).toBeNull();
  });

  const addressCases: ReadonlyArray<{
    readonly name: string;
    readonly headers: ReadonlyArray<string>;
    readonly peer: string;
    readonly hops: number;
    readonly expected: string;
  }> = [
    {
      name: "a client cannot name its own address",
      headers: ["CF-Connecting-IP", "9.9.9.9", "X-Real-IP", "9.9.9.9", "True-Client-IP", "9.9.9.9"],
      peer: "127.0.0.1",
      hops: 1,
      expected: "127.0.0.1",
    },
    {
      name: "the proxy's entry wins over entries the client sent",
      headers: ["X-Forwarded-For", "9.9.9.9, 8.8.8.8", "X-Forwarded-For", "203.0.113.5"],
      peer: "127.0.0.1",
      hops: 1,
      expected: "203.0.113.5",
    },
    {
      name: "a caller that is not the proxy gets its socket address",
      headers: ["X-Forwarded-For", "9.9.9.9"],
      peer: "198.51.100.7",
      hops: 1,
      expected: "198.51.100.7",
    },
    {
      name: "with no proxy configured the header is ignored",
      headers: ["X-Forwarded-For", "9.9.9.9"],
      peer: "127.0.0.1",
      hops: 0,
      expected: "127.0.0.1",
    },
    {
      name: "a forwarded value that is not an address falls back to the peer",
      headers: ["X-Forwarded-For", "not-an-address"],
      peer: "::ffff:127.0.0.1",
      hops: 1,
      expected: "127.0.0.1",
    },
  ];
  it.each(addressCases)("client address: $name", ({ headers, peer, hops, expected }) => {
    const request = convert("/health", headers, { trustedProxyHops: hops }, peer);
    expect(request?.headers.get("cf-connecting-ip")).toBe(expected);
    expect(request?.headers.get("x-real-ip")).toBeNull();
    expect(request?.headers.get("true-client-ip")).toBeNull();
  });
});

interface Reply {
  readonly status: number;
  readonly headers: NodeHttp.IncomingHttpHeaders;
  readonly body: string;
}

const send = (
  port: number,
  options: {
    readonly method?: string;
    readonly path: string;
    readonly headers?: NodeHttp.OutgoingHttpHeaders;
    /** Written one by one with no declared length, so the body goes out chunked. */
    readonly chunks?: ReadonlyArray<Buffer>;
    readonly agent?: NodeHttp.Agent;
  },
) =>
  new Promise<Reply>((resolve, reject) => {
    const request = NodeHttp.request(
      {
        host: "127.0.0.1",
        port,
        method: options.method ?? "GET",
        path: options.path,
        ...(options.headers === undefined ? {} : { headers: options.headers }),
        ...(options.agent === undefined ? {} : { agent: options.agent }),
      },
      (response) => {
        const parts: Array<Buffer> = [];
        response.on("data", (part: Buffer) => parts.push(part));
        response.on("end", () =>
          resolve({
            status: response.statusCode ?? 0,
            headers: response.headers,
            body: Buffer.concat(parts).toString("utf8"),
          }),
        );
      },
    );
    request.on("error", reject);
    for (const chunk of options.chunks ?? []) request.write(chunk);
    request.end();
  });

const withServer = async <A>(
  handler: (request: Request) => Promise<Response>,
  overrides: Partial<HttpFront.HttpFrontSettings>,
  use: (port: number) => Promise<A>,
) => {
  const server = HttpFront.createServer(handler, { ...settings, ...overrides });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    return await use((server.address() as NodeNet.AddressInfo).port);
  } finally {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
};

const readsBody = async (request: Request) =>
  new Response(String((await request.arrayBuffer()).byteLength));

describe("Node relay HTTP front as a listener", () => {
  it("answers 413 to a chunked body past the limit and passes one within it", async () => {
    await withServer(readsBody, {}, async (port) => {
      const chunk = Buffer.alloc(400, "a");
      const within = await send(port, { method: "POST", path: "/v1/x", chunks: [chunk, chunk] });
      expect([within.status, within.body]).toEqual([200, "800"]);
      const past = await send(port, {
        method: "POST",
        path: "/v1/x",
        chunks: [chunk, chunk, chunk],
      });
      expect(past.status).toBe(413);
      // A declared length past the limit is refused before any of the body is read.
      const declared = await send(port, {
        method: "POST",
        path: "/v1/x",
        headers: { "content-length": "4096" },
      }).catch(() => ({ status: 413 }));
      expect(declared.status).toBe(413);
    });
  });

  it("an answer sent before the body was read leaves the connection usable", async () => {
    const seen: Array<string> = [];
    const agent = new NodeHttp.Agent({ keepAlive: true, maxSockets: 1 });
    try {
      await withServer(
        async (request) => {
          seen.push(request.method);
          return new Response(null, { status: request.method === "POST" ? 401 : 200 });
        },
        {},
        async (port) => {
          const chunk = Buffer.alloc(300, "b");
          const early = await send(port, {
            method: "POST",
            path: "/v1/x",
            chunks: [chunk, chunk],
            agent,
          });
          expect(early.status).toBe(401);
          expect((await send(port, { path: "/v1/x", agent })).status).toBe(200);
          expect(seen).toEqual(["POST", "GET"]);
        },
      );
    } finally {
      agent.destroy();
    }
  });

  it("hides the API description pages, however they are spelled", async () => {
    for (const target of [
      "/",
      "/?x=1",
      "/docs",
      "/docs/",
      "/docs/assets/app.js",
      "/DOCS",
      "//docs",
      "/%64ocs",
      "/openapi.json",
      "/openapi.json?download=1",
      "/OpenAPI.json/",
      "/v1/../docs",
      "/%2e%2e/docs",
      "/./openapi.json",
      "/v1/x/..\\..\\..\\docs/",
    ]) {
      expect([target, HttpFront.isApiDocsPath(target)]).toEqual([target, true]);
    }
    for (const target of ["/health", "/v1/docs", "/docsx", "/v1/environments", "/openapi.jsonx"]) {
      expect([target, HttpFront.isApiDocsPath(target)]).toEqual([target, false]);
    }
    const seen: Array<string> = [];
    const handler = async (request: Request) => {
      seen.push(new URL(request.url).pathname);
      return new Response("the relay answered");
    };
    await withServer(handler, { hideApiDocs: true }, async (port) => {
      for (const path of [
        "/",
        "/docs",
        "/openapi.json",
        "/v1/../docs",
        "/health/%2e%2e/openapi.json",
      ]) {
        const reply = await send(port, { path });
        expect([path, reply.status, reply.body]).toEqual([path, 404, ""]);
      }
      expect((await send(port, { path: "/health" })).status).toBe(200);
    });
    expect(seen).toEqual(["/health"]);
    // The public deploy's behavior stays available when the setting is off.
    await withServer(handler, {}, async (port) => {
      expect((await send(port, { path: "/docs" })).body).toBe("the relay answered");
    });
  });

  it("refuses an address after repeated rejections, wherever the credential travelled", async () => {
    let asked = 0;
    // The token exchange takes its token in the body and sends no Authorization header.
    const rejects = async (request: Request) => {
      asked += 1;
      const path = new URL(request.url).pathname;
      return new Response(null, { status: path === "/v1/client/dpop-token" ? 401 : 200 });
    };
    const exempt = (path: string) => path === "/health";
    await withServer(
      rejects,
      { authFailuresPerMinute: 3, isAuthLimitExempt: exempt },
      async (port) => {
        const from = (address: string, path: string) =>
          send(port, {
            method: path === "/v1/client/dpop-token" ? "POST" : "GET",
            path,
            headers: { "x-forwarded-for": address, "content-length": "0" },
          });
        for (let attempt = 0; attempt < 3; attempt++) {
          expect((await from("203.0.113.5", "/v1/client/dpop-token")).status).toBe(401);
        }
        const refused = await from("203.0.113.5", "/v1/client/dpop-token");
        expect(refused.status).toBe(429);
        expect(Number(refused.headers["retry-after"])).toBeGreaterThan(0);
        // Every other route is closed to that address too, so no route is left to probe.
        expect((await from("203.0.113.5", "/v1/client/devices")).status).toBe(429);
        expect(asked).toBe(3);
        // The exempt path and another caller are not affected.
        expect((await from("203.0.113.5", "/health")).status).toBe(200);
        expect((await from("203.0.113.5", "/v1/../health")).status).toBe(200);
        expect((await from("203.0.113.6", "/v1/client/dpop-token")).status).toBe(401);
      },
    );
  });

  it("answers 405, 400 or 500 and keeps running when a request cannot be handled", async () => {
    let asked = 0;
    const handler = async (request: Request) => {
      asked += 1;
      if (new URL(request.url).pathname === "/throws") throw new Error("handler failed");
      return new Response("ok");
    };
    await withServer(handler, {}, async (port) => {
      // `new Request` throws for these, which used to end the process.
      for (const method of ["TRACE", "PROPFIND", "PURGE", "MKCOL"]) {
        const reply = await send(port, { method, path: "/v1/x" });
        expect([method, reply.status]).toEqual([method, 405]);
        expect(reply.headers.allow).toContain("GET");
      }
      for (const path of ["http://attacker.example/v1/x", "*", "relay.example.test:443"]) {
        expect([path, (await send(port, { method: "OPTIONS", path })).status]).toEqual([path, 400]);
      }
      expect(asked).toBe(0);
      expect((await send(port, { path: "/throws" })).status).toBe(500);
      expect((await send(port, { path: "/v1/x" })).body).toBe("ok");
    });
    // A handler that throws before it returns a promise is answered too.
    const throwsAtOnce = (() => {
      throw new Error("handler failed at once");
    }) as (request: Request) => Promise<Response>;
    await withServer(throwsAtOnce, {}, async (port) => {
      expect((await send(port, { path: "/v1/x" })).status).toBe(500);
      expect((await send(port, { path: "/v1/x" })).status).toBe(500);
    });
  });

  it("closes paths this host turns off, and the connection of an unread body", async () => {
    for (const path of ["/v1/host-requests", "/v1/host-requests/hr_1/poll"]) {
      expect([path, HttpFront.isHostRequestPath(path)]).toEqual([path, true]);
    }
    for (const path of ["/v1/client/host-requests", "/v1/host-requestsx", "/v1/hooks/a/b/c"]) {
      expect([path, HttpFront.isHostRequestPath(path)]).toEqual([path, false]);
    }
    const seen: Array<string> = [];
    const handler = async (request: Request) => {
      seen.push(new URL(request.url).pathname);
      return new Response("the relay answered");
    };
    await withServer(handler, { isClosedPath: HttpFront.isHostRequestPath }, async (port) => {
      for (const path of [
        "/v1/host-requests",
        "/V1/Host-Requests/hr_1/link",
        "/v1//host-requests/",
        "/v1/client/../host-requests/hr_1/poll",
        "/v1/%68ost-requests",
      ]) {
        const reply = await send(port, { method: "POST", path, chunks: [Buffer.alloc(64, "c")] });
        expect([path, reply.status]).toEqual([path, 404]);
        // The body was never read, so the connection is not kept for another request.
        expect(reply.headers.connection).toBe("close");
      }
      expect((await send(port, { path: "/v1/client/host-requests" })).status).toBe(200);
    });
    expect(seen).toEqual(["/v1/client/host-requests"]);
  });

  it("counts rejections per address, per IPv6 /64, and forgets them after the window", () => {
    let now = 0;
    const limiter = HttpFront.makeAuthFailureLimiter(2, 60_000, () => now);
    limiter.recordFailure("2001:db8:1:2::10");
    limiter.recordFailure("2001:db8:1:2:aaaa:bbbb:cccc:dddd");
    expect(limiter.blockedForSeconds("2001:db8:1:2::99")).toBe(60);
    expect(limiter.blockedForSeconds("2001:db8:1:3::10")).toBe(0);
    limiter.recordFailure("198.51.100.7");
    expect(limiter.blockedForSeconds("198.51.100.7")).toBe(0);
    now = 59_000;
    expect(limiter.blockedForSeconds("2001:db8:1:2::10")).toBe(1);
    now = 60_000;
    expect(limiter.blockedForSeconds("2001:db8:1:2::10")).toBe(0);
    // Off: nothing is counted and nobody is blocked.
    const off = HttpFront.makeAuthFailureLimiter(0, 60_000, () => now);
    off.recordFailure("198.51.100.7");
    expect(off.blockedForSeconds("198.51.100.7")).toBe(0);
  });
});
