import { layerRemoteHttpClient } from "@t3tools/client-runtime/rpc";
import * as Effect from "effect/Effect";
import { FetchHttpClient, HttpClient } from "effect/http";
import { expect, it } from "vite-plus/test";

import { explicitCookieFetch } from "./explicitCookieFetch";

const request = (transport: typeof globalThis.fetch, init: RequestInit) =>
  HttpClient.post("https://computer.example.test/oauth/token").pipe(
    Effect.provideService(FetchHttpClient.RequestInit, init),
    Effect.provide(layerRemoteHttpClient(explicitCookieFetch(transport))),
    Effect.runPromise,
  );

it.each([{}, { credentials: "same-origin" }, { credentials: "omit" }] as const)(
  "refuses redirects and omits implicit native cookies for %j",
  async (options) => {
    const calls: RequestInit[] = [];
    const blocked: typeof globalThis.fetch = (_input, init) => {
      calls.push(init ?? {});
      return Promise.reject(new TypeError("Redirect blocked"));
    };
    await expect(request(blocked, { ...options, redirect: "follow" })).rejects.toThrow();
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({
      method: "POST",
      credentials: "omit",
      redirect: "error",
    });
  },
);

it("retains explicit session cookies and cancellation while refusing redirects", async () => {
  const calls: RequestInit[] = [];
  const accepted: typeof globalThis.fetch = (_input, init) => {
    calls.push(init ?? {});
    return Promise.resolve(Response.json({ ok: true }));
  };
  await request(accepted, { credentials: "include" });
  expect(calls).toHaveLength(1);
  expect(calls[0]).toMatchObject({
    credentials: "include",
    redirect: "error",
    signal: expect.any(AbortSignal),
  });
});
