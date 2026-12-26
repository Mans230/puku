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
