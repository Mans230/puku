// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-date, effecttsgo/global-console, effecttsgo/global-fetch, effecttsgo/global-timers -- A local proof run that drives a real relay process over loopback HTTP in wall-clock time.
// Run from `infra/relay` with `node scripts/node-host-e2e.ts`. Starts the real relay process on
// loopback with a throwaway data folder, with Clerk and Cloudflare faked at their HTTP APIs and
// the environment played by the story testkit. Nothing leaves this machine.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeHttp from "node:http";
import type * as NodeNet from "node:net";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  RelayAccessTokenType,
  RelayDpopTokenExchangeGrantType,
  RelayEnvironmentConnectScope,
  RelayEnvironmentStatusScope,
  RelayJwtSubjectTokenType,
  RelayMobileClientId,
  RelayMobileRegistrationScope,
} from "@t3tools/contracts/relay";
import * as Effect from "effect/Effect";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as Scope from "effect/Scope";

import * as FakeCloudflareApi from "../testkit/nodeHost/FakeCloudflareApi.ts";
import * as Boundaries from "../testkit/story/Boundaries.ts";
import * as Crypto from "../testkit/story/Crypto.ts";

const RELAY_DIR = NodeURL.fileURLToPath(new URL("..", import.meta.url));
const PUBLIC_ORIGIN = Crypto.TEST_RELAY_ISSUER;
const TUNNEL_ZONE = Crypto.TEST_TUNNEL_DOMAIN;
const CLERK_SECRET = `sk_test_${NodeCrypto.randomBytes(18).toString("hex")}`;
const CLERK_PUBLISHABLE = `pk_test_${Buffer.from("clerk.example.test$").toString("base64")}`;
const CLOUDFLARE_TOKEN = `cf-e2e-${NodeCrypto.randomBytes(18).toString("hex")}`;
const ACCOUNT_ID = "e2e-account";
const ZONE_ID = "e2e-zone";

const results: Array<{ readonly name: string; readonly ok: boolean }> = [];
const check = (name: string, ok: boolean, detail?: unknown) => {
  results.push({ name, ok });
  console.log(
    `${ok ? "PASS" : "FAIL"}  ${name}${ok || detail === undefined ? "" : `  (${JSON.stringify(detail)})`}`,
  );
};

const listen = (server: NodeHttp.Server) =>
  new Promise<number>((resolve) =>
    server.listen(0, "127.0.0.1", () => resolve((server.address() as NodeNet.AddressInfo).port)),
  );

const readBody = (request: NodeHttp.IncomingMessage) =>
  new Promise<Buffer>((resolve) => {
    const chunks: Array<Buffer> = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => resolve(Buffer.concat(chunks)));
  });

const freePort = async () => {
  const server = NodeHttp.createServer();
  const port = await listen(server);
  await new Promise((resolve) => server.close(resolve));
  return port;
};

// ── Fake Clerk: the Backend API calls the Clerk SDK makes ────────────────────────────────────

const clerkKeys = NodeCrypto.generateKeyPairSync("rsa", { modulusLength: 2048 });
const strangerKeys = NodeCrypto.generateKeyPairSync("rsa", { modulusLength: 2048 });
const CLERK_KID = "ins_e2e_key";

const base64Url = (value: Buffer | string) => Buffer.from(value).toString("base64url");

const mintSessionToken = (input: {
  readonly sub: string;
  readonly audience?: string;
  readonly key?: NodeCrypto.KeyObject;
  readonly expiresInSeconds?: number;
}) => {
  const now = Math.floor(Date.now() / 1_000);
  // `cat` marks a JWT template token, which is what the clients request (template `t3-relay`).
  const header = base64Url(
    JSON.stringify({ alg: "RS256", typ: "JWT", kid: CLERK_KID, cat: "cl_B7d4PD222AAA" }),
  );
  const payload = base64Url(
    JSON.stringify({
      iss: "https://clerk.example.test",
      sub: input.sub,
      aud: input.audience ?? "t3-code-relay",
      sid: `sess_${input.sub}`,
      iat: now - 5,
      nbf: now - 5,
      exp: now + (input.expiresInSeconds ?? 120),
    }),
  );
  const signature = NodeCrypto.sign(
    "RSA-SHA256",
    Buffer.from(`${header}.${payload}`),
    input.key ?? clerkKeys.privateKey,
  );
  return `${header}.${payload}.${base64Url(signature)}`;
};

const clerkUsers = new Map([
  ["user_alice", "alice@example.test"],
  ["user_bob", "bob@example.test"],
  ["user_carol", "carol@example.test"],
]);
const oauthTokens = new Map([["oat_e2e_alice_cli_token", "user_alice"]]);
const clerkRequests: Array<string> = [];

const clerkServer = NodeHttp.createServer(async (request, response) => {
  const path = (request.url ?? "").split("?")[0]!;
  clerkRequests.push(`${request.method} ${path}`);
  const body = (await readBody(request)).toString("utf8");
  const reply = (status: number, value: unknown) => {
    response.writeHead(status, { "content-type": "application/json" });
    response.end(JSON.stringify(value));
  };
  if (request.headers.authorization !== `Bearer ${CLERK_SECRET}`) {
    return reply(401, { errors: [{ code: "authentication_invalid", message: "Invalid key" }] });
  }
  if (request.method === "GET" && path === "/v1/jwks") {
    return reply(200, {
      keys: [
        {
          ...clerkKeys.publicKey.export({ format: "jwk" }),
          kid: CLERK_KID,
          alg: "RS256",
          use: "sig",
        },
      ],
    });
  }
  if (request.method === "POST" && path.endsWith("/oauth_applications/access_tokens/verify")) {
    const token = (JSON.parse(body || "{}") as { readonly access_token?: string }).access_token;
    const subject = token === undefined ? undefined : oauthTokens.get(token);
    if (subject === undefined) {
      return reply(404, { errors: [{ code: "token_invalid", message: "Token not found" }] });
    }
    return reply(200, {
      object: "clerk_idp_oauth_access_token",
      id: "oat_id_e2e",
      client_id: "e2e-cli-client",
      type: "oauth_token",
      subject,
      scopes: ["profile", "email"],
      revoked: false,
      revocation_reason: null,
      expired: false,
      expiration: Date.now() + 600_000,
      created_at: Date.now(),
      updated_at: Date.now(),
    });
  }
  const user = /^\/v1\/users\/([^/]+)$/u.exec(path)?.[1];
  if (request.method === "GET" && user !== undefined) {
    const email = clerkUsers.get(user);
    if (email === undefined) {
      return reply(404, { errors: [{ code: "resource_not_found", message: "Not found" }] });
    }
    return reply(200, {
      object: "user",
      id: user,
      primary_email_address_id: `idn_${user}`,
      email_addresses: [
        {
          object: "email_address",
          id: `idn_${user}`,
          email_address: email,
          verification: { status: "verified", strategy: "email_code" },
          linked_to: [],
        },
      ],
      phone_numbers: [],
      web3_wallets: [],
      external_accounts: [],
      saml_accounts: [],
      enterprise_accounts: [],
      public_metadata: {},
      private_metadata: {},
      unsafe_metadata: {},
    });
  }
  return reply(404, { errors: [{ code: "resource_not_found", message: `No fake for ${path}` }] });
});

// ── Fake Cloudflare: the tunnel and DNS API over HTTP ─────────────────────────────────────────

const cloudflareState: Boundaries.FakeCloudflareState = {
  tunnels: new Map(),
  dnsRecords: new Map(),
  calls: [],
};
const cloudflareApi = FakeCloudflareApi.make(cloudflareState, {
  accountId: ACCOUNT_ID,
  zoneId: ZONE_ID,
  apiToken: CLOUDFLARE_TOKEN,
});
const cloudflareServer = NodeHttp.createServer(async (request, response) => {
  const bodyText = (await readBody(request)).toString("utf8");
  try {
    const answer = await Effect.runPromise(
      cloudflareApi.handle({
        method: request.method ?? "GET",
        url: `http://cloudflare.invalid${request.url ?? "/"}`,
        authorization: request.headers.authorization,
        bodyText,
      }),
    );
    response.writeHead(answer.status, answer.headers);
    response.end(answer.body);
  } catch {
    // An interrupted handler (the relay was killed mid-call) just drops the connection.
    response.destroy();
  }
});

// ── The environment: the story testkit's host responder behind a stand-in for the tunnel ────

const hostScope = Scope.makeUnsafe();
let hostHttp: Boundaries.RelayTestContext["http"] | undefined;

const edgeServer = NodeHttp.createServer(async (request, response) => {
  const hostname = String(request.headers["x-e2e-original-host"] ?? "");
  const body = await readBody(request);
  if (hostHttp === undefined) {
    response.writeHead(530).end();
    return;
  }
  const headers: Record<string, string> = {};
  for (const [name, value] of Object.entries(request.headers)) {
    if (typeof value === "string" && name !== "host" && name !== "x-e2e-original-host") {
      headers[name] = value;
    }
  }
  let outgoing = HttpClientRequest.make((request.method ?? "GET") as "GET" | "POST")(
    `https://${hostname}${request.url ?? "/"}`,
    { headers },
  );
  if (body.length > 0) {
    outgoing = HttpClientRequest.bodyUint8Array(outgoing, body, headers["content-type"]);
  }
  try {
    const upstream = await Effect.runPromise(
      hostHttp.client
        .execute(outgoing)
        .pipe(
          Effect.flatMap((answer) =>
            Effect.map(answer.arrayBuffer, (buffer) => ({ answer, buffer })),
          ),
        ),
    );
    response.writeHead(upstream.answer.status, {
      "content-type": upstream.answer.headers["content-type"] ?? "application/json",
    });
    response.end(Buffer.from(upstream.buffer));
  } catch {
    response.writeHead(502).end();
  }
});

// ── The reverse proxy stand-in: appends the caller's address as Caddy does ───────────────────

let relayPort = 0;
const proxyServer = NodeHttp.createServer((request, response) => {
  const forwardedFor = [request.headers["x-forwarded-for"], request.socket.remoteAddress]
    .flat()
    .filter((entry) => entry !== undefined)
    .join(", ");
  const upstream = NodeHttp.request(
    {
      host: "127.0.0.1",
      port: relayPort,
      method: request.method,
      path: request.url,
      headers: { ...request.headers, "x-forwarded-for": forwardedFor },
    },
    (answer) => {
      response.writeHead(answer.statusCode ?? 502, answer.headers);
      answer.pipe(response);
    },
  );
  upstream.on("error", () => response.writeHead(502).end());
  request.pipe(upstream);
});

// ── The relay process ────────────────────────────────────────────────────────────────────────

const workDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "relay-node-e2e-"));
// Not created here: the relay makes its data folder itself, closed to other accounts.
const dataDir = NodePath.join(workDir, "data");
const preloadPath = NodePath.join(workDir, "reroute-fetch.mjs");
const relayOutput = NodePath.join(workDir, "relay-stdout.log");
let relayEnv: NodeJS.ProcessEnv = {};
let relay: NodeChildProcess.ChildProcess | undefined;

// Test only, written to the throwaway folder: sends the relay's calls to Clerk's API and to
// tunnel hostnames to the fakes on loopback. The relay's own code is not changed.
const preloadSource = (routes: Record<string, string>, tunnelSuffix: string, edge: string) => `
const routes = ${JSON.stringify(routes)};
const realFetch = globalThis.fetch;
globalThis.fetch = (input, init) => {
  const request = new Request(input, init);
  const url = new URL(request.url);
  const target = routes[url.origin] ?? (url.hostname.endsWith(${JSON.stringify(tunnelSuffix)}) ? ${JSON.stringify(edge)} : undefined);
  if (target === undefined) return realFetch(request);
  const headers = new Headers(request.headers);
  headers.set("x-e2e-original-host", url.hostname);
  return realFetch(target + url.pathname + url.search, {
    method: request.method,
    headers,
    body: request.body,
    redirect: request.redirect,
    signal: request.signal,
    ...(request.body ? { duplex: "half" } : {}),
  });
};
`;

const startRelay = async () => {
  const output = NodeFS.openSync(relayOutput, "a");
  relay = NodeChildProcess.spawn(
    process.execPath,
    ["--import", NodeURL.pathToFileURL(preloadPath).href, "src/nodeHost/bin.ts", "serve"],
    { cwd: RELAY_DIR, env: relayEnv, stdio: ["ignore", output, output], windowsHide: true },
  );
  NodeFS.closeSync(output);
  for (let attempt = 0; attempt < 240; attempt++) {
    try {
      const health = await fetch(`http://127.0.0.1:${relayPort}/health`);
      if (health.ok) return;
    } catch {
      // Not listening yet.
    }
    if (relay.exitCode !== null) throw new Error("The relay exited during start.");
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  throw new Error("The relay did not start.");
};

const cli = (command: string) =>
  NodeChildProcess.spawnSync(process.execPath, ["src/nodeHost/bin.ts", command], {
    cwd: RELAY_DIR,
    env: relayEnv,
    encoding: "utf8",
    windowsHide: true,
  });

// ── Client helpers ───────────────────────────────────────────────────────────────────────────

let proxyPort = 0;
const call = async (
  method: string,
  path: string,
  init: { readonly headers?: Record<string, string>; readonly body?: string } = {},
) => {
  const response = await fetch(`http://127.0.0.1:${proxyPort}${path}`, {
    method,
    headers: init.headers ?? {},
    ...(init.body === undefined ? {} : { body: init.body }),
  });
  const text = await response.text();
  return { status: response.status, body: Boundaries.decodeJsonOrText(text) as never, text };
};

// For methods `fetch` refuses to send.
const rawCall = (method: string, path: string) =>
  new Promise<number>((resolve, reject) => {
    const request = NodeHttp.request(
      { host: "127.0.0.1", port: proxyPort, method, path, agent: false },
      (answer) => {
        answer.resume();
        resolve(answer.statusCode ?? 0);
      },
    );
    request.on("error", reject);
    request.end();
  });

const bearerJson = (token: string) => ({
  authorization: `Bearer ${token}`,
  "content-type": "application/json",
});
const nowSeconds = () => Math.floor(Date.now() / 1_000);
const LINK_OPTIONS = JSON.stringify({
  notificationsEnabled: false,
  liveActivitiesEnabled: false,
  managedTunnelsEnabled: true,
});

const linkEnvironment = async (token: string, host: Crypto.TestHostIdentity) => {
  const challenge = await call("POST", "/v1/client/environment-link-challenges", {
    headers: bearerJson(token),
    body: LINK_OPTIONS,
  });
  if (challenge.status !== 200) return challenge;
  const proof = await Effect.runPromise(
    Crypto.signLinkProof({
      host,
      challenge: (challenge.body as { readonly challenge: string }).challenge,
      nowSeconds: nowSeconds(),
      notificationsEnabled: false,
      liveActivitiesEnabled: false,
      managedTunnelsEnabled: true,
    }),
  );
  return call("POST", "/v1/client/environment-links", {
    headers: bearerJson(token),
    body: JSON.stringify({
      proof,
      notificationsEnabled: false,
      liveActivitiesEnabled: false,
      managedTunnelsEnabled: true,
    }),
  });
};

const exchangeDpopToken = (
  sessionToken: string,
  key: Crypto.TestDpopKey,
  proofUrl = `${PUBLIC_ORIGIN}/v1/client/dpop-token`,
  extraHeaders: Record<string, string> = {},
) =>
  call("POST", "/v1/client/dpop-token", {
    headers: {
      "content-type": "application/x-www-form-urlencoded",
      dpop: key.signProof({ method: "POST", url: proofUrl, iat: nowSeconds() }),
      ...extraHeaders,
    },
    body: new URLSearchParams({
      grant_type: RelayDpopTokenExchangeGrantType,
      subject_token: sessionToken,
      subject_token_type: RelayJwtSubjectTokenType,
      requested_token_type: RelayAccessTokenType,
      resource: PUBLIC_ORIGIN,
      scope: `${RelayEnvironmentConnectScope} ${RelayEnvironmentStatusScope} ${RelayMobileRegistrationScope}`,
      client_id: RelayMobileClientId,
    }).toString(),
  });

const dpopCall = (
  accessToken: string,
  key: Crypto.TestDpopKey,
  path: string,
  body: unknown,
  proofKey: Crypto.TestDpopKey = key,
) =>
  call("POST", path, {
    headers: {
      authorization: `DPoP ${accessToken}`,
      dpop: proofKey.signProof({
        method: "POST",
        url: `${PUBLIC_ORIGIN}${path}`,
        iat: nowSeconds(),
        accessToken,
      }),
      "content-type": "application/json",
    },
    body: JSON.stringify(body),
  });

// ── The run ──────────────────────────────────────────────────────────────────────────────────

const main = async () => {
  const clerkPort = await listen(clerkServer);
  const cloudflarePort = await listen(cloudflareServer);
  const edgePort = await listen(edgeServer);
  relayPort = await freePort();
  proxyPort = await listen(proxyServer);
  NodeFS.writeFileSync(
    preloadPath,
    preloadSource(
      { "https://api.clerk.com": `http://127.0.0.1:${clerkPort}` },
      `.${TUNNEL_ZONE}`,
      `http://127.0.0.1:${edgePort}`,
    ),
  );
  relayEnv = {
    ...process.env,
    RELAY_PUBLIC_ORIGIN: PUBLIC_ORIGIN,
    RELAY_DATA_DIR: dataDir,
    RELAY_LISTEN_PORT: String(relayPort),
    RELAY_TRUSTED_PROXY_HOPS: "1",
    // Every refused sign-in of this run comes from one address, so the limit is raised for it.
    RELAY_AUTH_FAILURES_PER_MINUTE: "40",
    RELAY_ALLOWED_EMAILS: "alice@example.test, carol@example.test",
    RELAY_BACKUP_INTERVAL_HOURS: "0",
    RELAY_TUNNEL_NAMESPACE: "e2e",
    RELAY_TUNNEL_CLEANUP_MODE: "enabled",
    RELAY_TUNNEL_ZONE_NAME: TUNNEL_ZONE,
    RELAY_TUNNEL_ZONE_ID: ZONE_ID,
    CLOUDFLARE_ACCOUNT_ID: ACCOUNT_ID,
    CLOUDFLARE_API_TOKEN: CLOUDFLARE_TOKEN,
    CLOUDFLARE_API_BASE_URL: `http://127.0.0.1:${cloudflarePort}/client/v4`,
    CLERK_SECRET_KEY: CLERK_SECRET,
    CLERK_PUBLISHABLE_KEY: CLERK_PUBLISHABLE,
  };
  console.log(`data folder: ${dataDir}`);
  await startRelay();
  console.log(`relay process ${relay?.pid} is up on 127.0.0.1:${relayPort}`);

  const relayKeys = JSON.parse(
    NodeFS.readFileSync(NodePath.join(dataDir, "keys", "relay-keys.json"), "utf8"),
  ) as { readonly cloudMintPublicKey: string };
  const base = await Effect.runPromise(
    Boundaries.makeRelayTestContext({
      config: { cloudMintPublicKey: relayKeys.cloudMintPublicKey, relayIssuer: PUBLIC_ORIGIN },
    }).pipe(Scope.provide(hostScope), Effect.provide(NodeServices.layer)),
  );
  hostHttp = base.http;

  const alice = mintSessionToken({ sub: "user_alice" });
  const bob = mintSessionToken({ sub: "user_bob" });
  const carol = mintSessionToken({ sub: "user_carol" });
  const hostA = Crypto.makeTestHost();
  const hostB = Crypto.makeTestHost();
  const secrets = [alice, bob, carol, CLERK_SECRET, CLOUDFLARE_TOKEN, "oat_e2e_alice_cli_token"];

  // Sign-in boundary, with the real Clerk SDK verifying real signatures.
  const refusedChallenge = async (name: string, token: string) => {
    const response = await call("POST", "/v1/client/environment-link-challenges", {
      headers: bearerJson(token),
      body: LINK_OPTIONS,
    });
    check(name, response.status === 401 || response.status === 403, response.status);
  };
  await refusedChallenge("no token is refused", "");
  await refusedChallenge(
    "a session token for another audience is refused",
    mintSessionToken({ sub: "user_alice", audience: "some-other-api" }),
  );
  await refusedChallenge(
    "a session token signed by another key is refused",
    mintSessionToken({ sub: "user_alice", key: strangerKeys.privateKey }),
  );
  await refusedChallenge(
    "an expired session token is refused",
    mintSessionToken({ sub: "user_alice", expiresInSeconds: -3_600 }),
  );
  await refusedChallenge(
    "a tampered session token is refused",
    Crypto.tamperJwtPayload(alice, { sub: "user_carol" }),
  );
  await refusedChallenge("a valid account that is not on the allowed list is refused", bob);
  await refusedChallenge("an unknown OAuth token is refused", "oat_e2e_unknown_token");

  // Junk in the Authorization header is refused by its shape, before Clerk is asked.
  const clerkCallsBeforeJunk = clerkRequests.length;
  await refusedChallenge("a bearer token that is not Clerk's is refused", "not-a-clerk-token");
  check(
    "junk bearer: no call to Clerk was made for it",
    clerkRequests.length === clerkCallsBeforeJunk,
    clerkRequests.slice(clerkCallsBeforeJunk),
  );

  // The API description pages are for the public deploy.
  for (const path of ["/", "/docs", "/openapi.json"]) {
    const page = await call("GET", path);
    check(`hidden: GET ${path} answers 404`, page.status === 404, page.status);
  }

  // Requests the relay cannot handle are answered, and the process stays up.
  const traced = await rawCall("TRACE", "/v1/environments");
  const afterTrace = await call("GET", "/health");
  check(
    "methods: TRACE answers 405 and the relay keeps running",
    traced === 405 && afterTrace.status === 200 && relay?.exitCode === null,
    { traced, health: afterTrace.status },
  );
  for (const path of ["/v1/host-requests", "/v1/host-requests/abc/approve"]) {
    const closed = await call("POST", path, { body: "{}" });
    check(`closed: POST ${path} answers 404`, closed.status === 404, closed.status);
  }
  const dotted = await rawCall("GET", "/x/../docs");
  check("hidden: GET /x/../docs answers 404", dotted === 404, dotted);

  // Link: the relay provisions a tunnel, its configuration and a DNS record at Cloudflare.
  const linkedA = await linkEnvironment(alice, hostA);
  check("link: alice links environment A", linkedA.status === 200, linkedA.text.slice(0, 200));
  const linkA = linkedA.body as {
    readonly endpoint: { readonly httpBaseUrl: string };
    readonly endpointRuntime?: { readonly tunnelId: string; readonly connectorToken: string };
  };
  const hostnameA = new URL(linkA.endpoint.httpBaseUrl).hostname;
  secrets.push(linkA.endpointRuntime?.connectorToken ?? "missing-connector-token");
  base.http.registerHost(hostnameA, hostA);
  const tunnelA = cloudflareState.tunnels.get(linkA.endpointRuntime?.tunnelId ?? "");
  check(
    "link: the tunnel hostname is one level under the configured zone",
    hostnameA.endsWith(`.${TUNNEL_ZONE}`) &&
      hostnameA.split(".").length === TUNNEL_ZONE.split(".").length + 1,
    hostnameA,
  );
  check(
    "link: Cloudflare has the tunnel, its ingress and a proxied DNS record",
    tunnelA !== undefined &&
      tunnelA.ingress.some((rule) => rule.hostname === hostnameA) &&
      [...cloudflareState.dnsRecords.values()].some(
        (record) => record.name === hostnameA && record.proxied,
      ),
    cloudflareState.calls.map((entry) => entry.op),
  );

  const linkedB = await linkEnvironment(alice, hostB);
  check("link: alice links environment B", linkedB.status === 200, linkedB.text.slice(0, 200));
  const linkB = linkedB.body as { readonly endpoint: { readonly httpBaseUrl: string } };
  base.http.registerHost(new URL(linkB.endpoint.httpBaseUrl).hostname, hostB);

  const cliChallenge = await call("POST", "/v1/client/environment-link-challenges", {
    headers: bearerJson("oat_e2e_alice_cli_token"),
    body: LINK_OPTIONS,
  });
  check("the CLI's OAuth token is accepted for an allowed account", cliChallenge.status === 200);

  const listed = await call("GET", "/v1/environments", { headers: bearerJson(alice) });
  const environmentIds = (
    (listed.body as { readonly environments?: ReadonlyArray<{ readonly environmentId: string }> })
      .environments ?? []
  ).map((entry) => entry.environmentId);
  check(
    "list: alice sees both environments",
    listed.status === 200 &&
      environmentIds.includes(hostA.environmentId) &&
      environmentIds.includes(hostB.environmentId),
    listed.text.slice(0, 200),
  );
  const carolList = await call("GET", "/v1/environments", { headers: bearerJson(carol) });
  check(
    "list: another allowed account sees none of them",
    carolList.status === 200 && !carolList.text.includes(hostA.environmentId),
  );

  // DPoP exchange. Proofs are bound to the public URL, whatever headers a client sends.
  const aliceKey = Crypto.makeTestDpopKey();
  const wrongUrl = await exchangeDpopToken(
    alice,
    aliceKey,
    `http://127.0.0.1:${proxyPort}/v1/client/dpop-token`,
  );
  check("dpop: a proof for the loopback URL is refused", wrongUrl.status >= 400, wrongUrl.status);
  const spoofedHost = await exchangeDpopToken(
    alice,
    aliceKey,
    "https://attacker.example/v1/client/dpop-token",
    {
      "x-forwarded-host": "attacker.example",
      "x-forwarded-proto": "https",
      forwarded: "host=attacker.example;proto=https",
    },
  );
  check(
    "dpop: forwarding headers cannot move the expected URL to another host",
    spoofedHost.status >= 400,
    spoofedHost.status,
  );
  const bobExchange = await exchangeDpopToken(bob, Crypto.makeTestDpopKey());
  check("dpop: an account off the allowed list gets no token", bobExchange.status >= 400);
  const exchanged = await exchangeDpopToken(alice, aliceKey);
  check(
    "dpop: alice exchanges her session for a relay token",
    exchanged.status === 200,
    exchanged.text.slice(0, 200),
  );
  const aliceAccess = (exchanged.body as { readonly access_token: string }).access_token;
  secrets.push(aliceAccess);

  const connectPath = `/v1/environments/${hostA.environmentId}/connect`;
  const connected = await dpopCall(aliceAccess, aliceKey, connectPath, {
    clientProofKeyThumbprint: aliceKey.thumbprint,
  });
  const connectBody = connected.body as {
    readonly environmentId?: string;
    readonly credential?: string;
    readonly endpoint?: { readonly httpBaseUrl: string };
  };
  check(
    "connect: alice gets a credential and the tunnel endpoint for environment A",
    connected.status === 200 &&
      connectBody.environmentId === hostA.environmentId &&
      typeof connectBody.credential === "string" &&
      connectBody.endpoint?.httpBaseUrl === linkA.endpoint.httpBaseUrl,
    connected.text.slice(0, 200),
  );
  if (typeof connectBody.credential === "string") secrets.push(connectBody.credential);
  const status = await dpopCall(
    aliceAccess,
    aliceKey,
    `/v1/environments/${hostA.environmentId}/status`,
    {},
  );
  check(
    "status: environment A is online through its tunnel",
    status.status === 200 && status.text.includes("online"),
    status.text.slice(0, 200),
  );

  const stolen = await dpopCall(aliceAccess, aliceKey, connectPath, {}, Crypto.makeTestDpopKey());
  check("connect: a token used with another key is refused", stolen.status === 401, stolen.status);
  const tampered = await dpopCall(`${aliceAccess.slice(0, -4)}AAAA`, aliceKey, connectPath, {});
  check("connect: a tampered relay token is refused", tampered.status === 401, tampered.status);
  const carolKey = Crypto.makeTestDpopKey();
  const carolAccess = (
    (await exchangeDpopToken(carol, carolKey)).body as { readonly access_token: string }
  ).access_token;
  secrets.push(carolAccess);
  const crossAccount = await dpopCall(carolAccess, carolKey, connectPath, {
    clientProofKeyThumbprint: carolKey.thumbprint,
  });
  check(
    "connect: another account cannot connect to alice's environment",
    crossAccount.status === 403 || crossAccount.status === 404,
    crossAccount.status,
  );

  // Crash mid-queue: unlink A, hold Cloudflare's delete, kill the relay, restart.
  let releaseDelete: (() => void) | undefined;
  let deleteSeen: (() => void) | undefined;
  const deleteReached = new Promise<void>((resolve) => (deleteSeen = resolve));
  const held = new Promise<void>((resolve) => (releaseDelete = resolve));
  cloudflareState.onTunnelOp = (op) => {
    if (op !== "tunnel.delete" && op !== "tunnel.disconnect") return undefined;
    deleteSeen?.();
    return Effect.promise(() => held);
  };
  const unlinked = await call("DELETE", `/v1/client/environment-links/${hostA.environmentId}`, {
    headers: bearerJson(alice),
  });
  // With Cloudflare not answering, the relay revokes first, queues the release and answers 500
  // (its own story "Unlink revokes ... even if Cloudflare delete fails" expects the same).
  const revoked = await call("GET", "/v1/environments", { headers: bearerJson(alice) });
  check(
    "unlink: access to environment A is revoked while Cloudflare has not answered",
    unlinked.status === 500 && !revoked.text.includes(hostA.environmentId),
    unlinked.status,
  );
  await Promise.race([deleteReached, new Promise((resolve) => setTimeout(resolve, 90_000))]);
  const stillThere = cloudflareState.tunnels.get(linkA.endpointRuntime?.tunnelId ?? "");
  check(
    "crash: the release job is in flight and the tunnel still exists",
    stillThere !== undefined && stillThere.deletedAt === null,
  );
  const killedPid = relay?.pid;
  relay?.kill("SIGKILL");
  await new Promise((resolve) => relay?.once("exit", resolve));
  console.log(`killed relay process ${killedPid} mid-queue`);
  cloudflareState.onTunnelOp = undefined;
  releaseDelete?.();

  await startRelay();
  console.log(`relay process ${relay?.pid} is up again`);
  let deleted = false;
  for (let attempt = 0; attempt < 240 && !deleted; attempt++) {
    deleted = cloudflareState.tunnels.get(linkA.endpointRuntime?.tunnelId ?? "")?.deletedAt != null;
    if (!deleted) await new Promise((resolve) => setTimeout(resolve, 500));
  }
  check("restart: the queued tunnel release ran after the restart", deleted);
  check(
    "restart: the DNS record of the released tunnel is gone",
    ![...cloudflareState.dnsRecords.values()].some((record) => record.name === hostnameA),
  );

  const afterRestart = await call("GET", "/v1/environments", { headers: bearerJson(alice) });
  check(
    "restart: environment B is still linked and A is gone",
    afterRestart.text.includes(hostB.environmentId) &&
      !afterRestart.text.includes(hostA.environmentId),
  );
  const connectB = await dpopCall(
    aliceAccess,
    aliceKey,
    `/v1/environments/${hostB.environmentId}/connect`,
    { clientProofKeyThumbprint: aliceKey.thumbprint },
  );
  check(
    "restart: the relay token issued before the kill still connects (same relay keys)",
    connectB.status === 200,
    connectB.text.slice(0, 200),
  );
  const connectGone = await dpopCall(aliceAccess, aliceKey, connectPath, {
    clientProofKeyThumbprint: aliceKey.thumbprint,
  });
  check("restart: the unlinked environment cannot be connected to", connectGone.status >= 400);

  // Backup while running, clean stop, and what the logs kept.
  const backup = cli("backup");
  check(
    "backup: written while the relay runs",
    backup.status === 0 && backup.stdout.includes("Backup written"),
    backup.stdout,
  );
  // Last, because it blocks this address: rejected credentials are limited per address. These
  // travel in the body of the token exchange, not in the Authorization header.
  let blockedAt = 0;
  for (let attempt = 1; attempt <= 60 && blockedAt === 0; attempt++) {
    const rejected = await exchangeDpopToken(
      `oat_e2e_made_up_token_${attempt}`,
      Crypto.makeTestDpopKey(),
    );
    if (rejected.status === 429) blockedAt = attempt;
  }
  const clerkCallsWhenBlocked = clerkRequests.length;
  const blockedValid = await call("POST", "/v1/client/environment-link-challenges", {
    headers: bearerJson(alice),
    body: LINK_OPTIONS,
  });
  const openHealth = await call("GET", "/health");
  check(
    "limit: repeated rejected credentials from one address get 429, and Clerk is not asked again",
    blockedAt > 1 &&
      blockedAt <= 41 &&
      blockedValid.status === 429 &&
      clerkRequests.length === clerkCallsWhenBlocked,
    { blockedAt, status: blockedValid.status },
  );
  check("limit: requests without credentials still pass", openHealth.status === 200);

  const stopped = cli("stop");
  await new Promise((resolve) =>
    relay?.exitCode === null ? relay.once("exit", resolve) : resolve(null),
  );
  check(
    "stop: the relay exits cleanly on request",
    stopped.status === 0 && relay?.exitCode === 0,
    relay?.exitCode,
  );

  const logs = [
    relayOutput,
    ...NodeFS.readdirSync(NodePath.join(dataDir, "logs")).map((name) =>
      NodePath.join(dataDir, "logs", name),
    ),
  ]
    .map((file) => NodeFS.readFileSync(file, "utf8"))
    .join("\n");
  check(
    "logs: no token, key or address was written",
    !secrets.some((secret) => logs.includes(secret)) &&
      !/alice@example\.test|bob@example\.test/u.test(logs),
  );
  check(
    "clerk: the SDK fetched keys, verified an OAuth token and read user addresses",
    [
      "GET /v1/jwks",
      "POST /oauth_applications/access_tokens/verify",
      "GET /v1/users/user_bob",
    ].every((entry) => clerkRequests.includes(entry)),
    [...new Set(clerkRequests)],
  );
};

let failed = false;
try {
  await main();
} catch (error) {
  failed = true;
  console.error("The run stopped early:", error);
} finally {
  if (relay !== undefined && relay.exitCode === null) relay.kill("SIGKILL");
  await Effect.runPromise(Scope.close(hostScope, Effect.void as never)).catch(() => undefined);
  for (const server of [clerkServer, cloudflareServer, edgeServer, proxyServer]) {
    server.closeAllConnections();
    server.close();
  }
  if (process.env.RELAY_E2E_KEEP !== "1") {
    NodeFS.rmSync(workDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 });
  }
}
const failures = results.filter((result) => !result.ok);
console.log(`\n${results.length - failures.length} passed, ${failures.length} failed`);
process.exit(failed || failures.length > 0 ? 1 : 0);
