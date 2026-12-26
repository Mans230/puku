// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-date, effecttsgo/global-console, effecttsgo/global-fetch, effecttsgo/global-timers, t3code/no-global-process-runtime -- A local proof run that drives real relay and server processes over loopback in wall-clock time.
// Run from `infra/relay` with `node scripts/node-host-server-e2e.ts`. A real Up.computer server
// links to the real relay process and the shared client code connects to it and opens a session.
// Clerk, Cloudflare and the tunnel connector are stand-ins on loopback. Nothing leaves this machine.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeHttp from "node:http";
import * as NodeNet from "node:net";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import type * as NodeStream from "node:stream";
import * as NodeURL from "node:url";

import { TokenStore } from "@t3tools/client-runtime/authorization";
import {
  CredentialStore,
  ProfileStore,
  RelayConnectionTarget,
} from "@t3tools/client-runtime/connection";
import { ClientCapabilities } from "@t3tools/client-runtime/platform";
import { DpopProof, ManagedRelay } from "@t3tools/client-runtime/relay";
import { EnvironmentId } from "@t3tools/contracts";
import { RelayWebClientId } from "@t3tools/contracts/relay";
import * as Digest from "effect/crypto/Digest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as Layer from "effect/Layer";
import * as ManagedRuntime from "effect/ManagedRuntime";
import * as Option from "effect/Option";
import * as Socket from "effect/socket/Socket";

// The client's authorization, resolver and session services have no package export of their own.
import * as RemoteEnvironmentAuthorization from "../../../packages/client-runtime/src/authorization/service.ts";
import * as ConnectionResolver from "../../../packages/client-runtime/src/connection/resolver.ts";
import * as RpcSession from "../../../packages/client-runtime/src/rpc/session.ts";
import * as FakeCloudflareApi from "../testkit/nodeHost/FakeCloudflareApi.ts";
import type * as Boundaries from "../testkit/story/Boundaries.ts";
import * as Crypto from "../testkit/story/Crypto.ts";

const RELAY_DIR = NodeURL.fileURLToPath(new URL("..", import.meta.url));
const REPO_DIR = NodeURL.fileURLToPath(new URL("../../..", import.meta.url));
const PUBLIC_ORIGIN = Crypto.TEST_RELAY_ISSUER;
const TUNNEL_ZONE = Crypto.TEST_TUNNEL_DOMAIN;
const CLERK_FRONTEND_HOST = "clerk.example.test";
const CLERK_SECRET = `sk_test_${NodeCrypto.randomBytes(18).toString("hex")}`;
const CLERK_PUBLISHABLE = `pk_test_${Buffer.from(`${CLERK_FRONTEND_HOST}$`).toString("base64")}`;
const CLOUDFLARE_TOKEN = `cf-e2e-${NodeCrypto.randomBytes(18).toString("hex")}`;
const CLI_OAUTH_CLIENT_ID = "e2e-cli-client";
const ACCOUNT_ID = "e2e-account";
const ZONE_ID = "e2e-zone";
const KEEP = process.env.RELAY_E2E_KEEP === "1";

const results: Array<{ readonly name: string; readonly ok: boolean }> = [];
const check = (name: string, ok: boolean, detail?: unknown) => {
  results.push({ name, ok });
  console.log(
    `${ok ? "PASS" : "FAIL"}  ${name}${ok || detail === undefined ? "" : `  (${JSON.stringify(detail)})`}`,
  );
};

const sleep = (millis: number) => new Promise((resolve) => setTimeout(resolve, millis));
const until = async (predicate: () => boolean | Promise<boolean>, timeoutMillis: number) => {
  const deadline = Date.now() + timeoutMillis;
  while (Date.now() < deadline) {
    if (await predicate()) return true;
    await sleep(500);
  }
  return false;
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

// ── Fake Clerk: the Backend API the relay's SDK calls and the OAuth routes the CLI calls ─────

const clerkKeys = NodeCrypto.generateKeyPairSync("rsa", { modulusLength: 2048 });
const CLERK_KID = "ins_e2e_key";
const base64Url = (value: Buffer | string) => Buffer.from(value).toString("base64url");

const mintSessionToken = (sub: string) => {
  const now = Math.floor(Date.now() / 1_000);
  // `cat` marks a JWT template token, which is what the clients request (template `t3-relay`).
  const header = base64Url(
    JSON.stringify({ alg: "RS256", typ: "JWT", kid: CLERK_KID, cat: "cl_B7d4PD222AAA" }),
  );
  const payload = base64Url(
    JSON.stringify({
      iss: `https://${CLERK_FRONTEND_HOST}`,
      sub,
      aud: "t3-code-relay",
      sid: `sess_${sub}`,
      iat: now - 5,
      nbf: now - 5,
      exp: now + 120,
    }),
  );
  const signature = NodeCrypto.sign(
    "RSA-SHA256",
    Buffer.from(`${header}.${payload}`),
    clerkKeys.privateKey,
  );
  return `${header}.${payload}.${base64Url(signature)}`;
};

const clerkUsers = new Map([
  ["user_alice", "alice@example.test"],
  ["user_bob", "bob@example.test"],
  ["user_carol", "carol@example.test"],
]);
const oauthTokens = new Map<string, string>();
const deviceCodes = new Map<string, number>();
const clerkRequests: Array<string> = [];
const secrets: Array<string> = [CLERK_SECRET, CLOUDFLARE_TOKEN];

const clerkServer = NodeHttp.createServer(async (request, response) => {
  const path = (request.url ?? "").split("?")[0]!;
  clerkRequests.push(`${request.method} ${path}`);
  const body = (await readBody(request)).toString("utf8");
  const reply = (status: number, value: unknown) => {
    response.writeHead(status, { "content-type": "application/json" });
    response.end(JSON.stringify(value));
  };
  // The device grant: the person approves in a browser, here on the second poll.
  if (request.method === "POST" && path === "/oauth/device_authorization") {
    const form = new URLSearchParams(body);
    if (form.get("client_id") !== CLI_OAUTH_CLIENT_ID)
      return reply(401, { error: "invalid_client" });
    const deviceCode = `dc_${NodeCrypto.randomBytes(12).toString("hex")}`;
    deviceCodes.set(deviceCode, 0);
    return reply(200, {
      device_code: deviceCode,
      user_code: "E2E-CODE",
      verification_uri: `https://${CLERK_FRONTEND_HOST}/activate`,
      verification_uri_complete: `https://${CLERK_FRONTEND_HOST}/activate?user_code=E2E-CODE`,
      expires_in: 300,
      interval: 1,
    });
  }
  if (request.method === "POST" && path === "/oauth/token") {
    const form = new URLSearchParams(body);
    const deviceCode = form.get("device_code") ?? "";
    const polls = deviceCodes.get(deviceCode);
    if (polls === undefined) return reply(400, { error: "invalid_grant" });
    deviceCodes.set(deviceCode, polls + 1);
    if (polls === 0) return reply(400, { error: "authorization_pending" });
    const accessToken = `oat_${NodeCrypto.randomBytes(18).toString("hex")}`;
    const refreshToken = `ort_${NodeCrypto.randomBytes(18).toString("hex")}`;
    oauthTokens.set(accessToken, "user_alice");
    secrets.push(accessToken, refreshToken);
    const claims = base64Url(JSON.stringify({ sub: "user_alice", email: "alice@example.test" }));
    return reply(200, {
      access_token: accessToken,
      refresh_token: refreshToken,
      id_token: `${base64Url('{"alg":"none"}')}.${claims}.`,
      token_type: "Bearer",
      expires_in: 3_600,
    });
  }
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
      client_id: CLI_OAUTH_CLIENT_ID,
      type: "oauth_token",
      subject,
      scopes: ["openid", "profile", "email", "offline_access"],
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
    response.destroy();
  }
});

// ── The tunnel stand-in: Cloudflare's edge in front of a connector the server starts ─────────

const connectorPids = new Set<number>();
const connectedTunnels = new Map<string, number>();
const edgeRequests: Array<string> = [];

const originFor = (hostname: string) => {
  const record = [...cloudflareState.dnsRecords.values()].find(
    (entry) => entry.name === hostname && entry.proxied,
  );
  const tunnelId = record?.content.replace(/\.cfargotunnel\.com$/u, "");
  const tunnel = tunnelId === undefined ? undefined : cloudflareState.tunnels.get(tunnelId);
  if (tunnelId === undefined || tunnel === undefined || tunnel.deletedAt !== null) return null;
  if ((connectedTunnels.get(tunnelId) ?? 0) === 0) return null;
  const service = tunnel.ingress.find((rule) => rule.hostname === hostname)?.service;
  return service === undefined ? null : new URL(service);
};

const edgeServer = NodeHttp.createServer((request, response) => {
  if (request.method === "POST" && request.url === "/__connector") {
    const token = String(request.headers["x-tunnel-token"] ?? "");
    const found = [...cloudflareState.tunnels.entries()].find(
      ([, tunnel]) => tunnel.token === token && tunnel.deletedAt === null,
    );
    const pid = Number(request.headers["x-connector-pid"]);
    if (Number.isInteger(pid) && pid > 0) connectorPids.add(pid);
    if (found === undefined) {
      response.writeHead(401).end();
      return;
    }
    const [tunnelId, tunnel] = found;
    connectedTunnels.set(tunnelId, (connectedTunnels.get(tunnelId) ?? 0) + 1);
    tunnel.connections = 4;
    response.writeHead(200, { "content-type": "application/x-ndjson" });
    response.write(`${JSON.stringify({ tunnelId, ingress: tunnel.ingress })}\n`);
    response.on("close", () => {
      connectedTunnels.set(tunnelId, Math.max(0, (connectedTunnels.get(tunnelId) ?? 1) - 1));
      if ((connectedTunnels.get(tunnelId) ?? 0) === 0) tunnel.connections = 0;
    });
    return;
  }
  const hostname = String(request.headers["x-e2e-original-host"] ?? "");
  const origin = originFor(hostname);
  edgeRequests.push(`${request.method} ${(request.url ?? "").split("?")[0]}`);
  if (origin === null) {
    response.writeHead(530, { "content-type": "text/plain" }).end("error code: 1033");
    return;
  }
  const headers: NodeHttp.OutgoingHttpHeaders = {
    ...request.headers,
    host: hostname,
    "x-forwarded-proto": "https",
  };
  delete headers["x-e2e-original-host"];
  const upstream = NodeHttp.request(
    {
      host: origin.hostname,
      port: origin.port,
      method: request.method,
      path: request.url,
      headers: { ...headers, "x-forwarded-for": "203.0.113.7", "cf-connecting-ip": "203.0.113.7" },
    },
    (answer) => {
      response.writeHead(answer.statusCode ?? 502, answer.headers);
      answer.pipe(response);
    },
  );
  upstream.on("error", () => response.writeHead(502).end());
  request.pipe(upstream);
});

// A client's socket arrives as `/__host/<tunnel hostname>/<path>`, since it cannot set `Host`.
edgeServer.on("upgrade", (request: NodeHttp.IncomingMessage, socket: NodeStream.Duplex, head) => {
  const match = /^\/__host\/([^/]+)(\/.*)$/u.exec(request.url ?? "");
  const origin = match === null ? null : originFor(match[1]!);
  if (match === null || origin === null) {
    socket.end("HTTP/1.1 530 Origin Unreachable\r\n\r\n");
    return;
  }
  edgeRequests.push(`UPGRADE ${match[2]!.split("?")[0]}`);
  const upstream = NodeNet.connect(Number(origin.port), origin.hostname, () => {
    const lines = [`GET ${match[2]} HTTP/1.1`, `host: ${match[1]}`, "x-forwarded-proto: https"];
    for (const [name, value] of Object.entries(request.headers)) {
      if (name !== "host" && typeof value === "string") lines.push(`${name}: ${value}`);
    }
    upstream.write(`${lines.join("\r\n")}\r\n\r\n`);
    if (head.length > 0) upstream.write(head);
    upstream.once("data", (chunk: Buffer) =>
      edgeRequests.push(`UPGRADE-REPLY ${chunk.toString("latin1").split("\r\n")[0]}`),
    );
    upstream.pipe(socket);
    socket.pipe(upstream);
  });
  upstream.on("error", () => socket.destroy());
  socket.on("error", () => upstream.destroy());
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

// ── Test only, written to the throwaway folder and loaded with `--import` ─────────────────────
// In the relay and the server it sends their HTTPS calls to the stand-ins and refuses any other
// address. Started as the server's tunnel connector, it plays cloudflared against the edge above.
const PRELOAD_SOURCE = `
import fs from "node:fs";
import http from "node:http";
import path from "node:path";

const config = JSON.parse(process.env.RELAY_E2E_PRELOAD ?? "null");
const entry = process.argv[1] === undefined ? "" : path.basename(process.argv[1]);

if (config !== null && (entry === "version" || entry === "tunnel")) {
  if (entry === "version") {
    fs.writeSync(1, "cloudflared version 2026.10.4 (built 2026-10-20-1200 UTC)\\n");
    process.exit(0);
  }
  const log = (level, message) =>
    fs.writeSync(2, new Date().toISOString() + " " + level + " " + message + "\\n");
  let ingress = [];
  let ready = 0;
  const metrics = http.createServer((request, response) => {
    const json = { "content-type": "application/json" };
    if (request.url === "/ready") {
      response.writeHead(ready > 0 ? 200 : 503, json);
      response.end(JSON.stringify({ status: ready > 0 ? 200 : 503, readyConnections: ready }));
    } else if (request.url === "/config") {
      response.writeHead(200, json);
      response.end(JSON.stringify({ version: 1, config: { ingress } }));
    } else {
      response.writeHead(404).end();
    }
  });
  await new Promise((resolve) => metrics.listen(0, "127.0.0.1", resolve));
  log("INF", "Starting metrics server on 127.0.0.1:" + metrics.address().port + "/metrics");
  const dial = () => {
    const request = http.request(
      config.edge + "/__connector",
      {
        method: "POST",
        headers: {
          "x-tunnel-token": process.env.TUNNEL_TOKEN ?? "",
          "x-connector-pid": String(process.pid),
        },
      },
      (response) => {
        if (response.statusCode !== 200) {
          log("ERR", "Register tunnel error from server side error=\\"Unauthorized: Invalid tunnel secret\\"");
          response.resume();
          setTimeout(dial, 2000);
          return;
        }
        response.setEncoding("utf8");
        response.once("data", (line) => {
          ingress = JSON.parse(line).ingress;
          ready = 4;
          for (let index = 0; index < 4; index++) {
            log("INF", "Registered tunnel connection connIndex=" + index + " connection=e2e-" + index + " event=0 ip=127.0.0.1 location=e2e protocol=quic");
          }
        });
        response.on("close", () => {
          ready = 0;
          setTimeout(dial, 1000);
        });
      },
    );
    // The edge is gone, so the run is over.
    request.on("error", () => process.exit(0));
    request.end();
  };
  dial();
  await new Promise(() => {});
}

if (config !== null && entry === "bin.ts") {
  const realFetch = globalThis.fetch;
  const loopback = new Set(["127.0.0.1", "localhost", "[::1]"]);
  globalThis.fetch = (input, init) => {
    const request = new Request(input, init);
    const url = new URL(request.url);
    const target =
      config.routes[url.origin] ??
      (url.hostname.endsWith(config.tunnelSuffix) ? config.edge : undefined);
    if (target === undefined) {
      if (loopback.has(url.hostname)) return realFetch(request);
      fs.appendFileSync(config.blockedLog, url.hostname + "\\n");
      return Promise.reject(new TypeError("fetch failed: " + url.hostname + " is outside this test"));
    }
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
}
`;

// ── Processes ────────────────────────────────────────────────────────────────────────────────

const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "relay-server-e2e-"));
const relayDataDir = NodePath.join(root, "relay");
const serverHome = NodePath.join(root, "server-home");
const workspace = NodePath.join(root, "workspace");
const preloadPath = NodePath.join(root, "preload.mjs");
const blockedLog = NodePath.join(root, "blocked-hosts.log");
const relayOutput = NodePath.join(root, "relay-stdout.log");
const serverOutput = NodePath.join(root, "server-stdout.log");
// The relay makes its data folder itself, closed to other accounts.
for (const folder of [serverHome, workspace]) NodeFS.mkdirSync(folder);

const inheritedEnv = Object.fromEntries(
  Object.entries(process.env).filter(
    ([name]) =>
      !/^(T3CODE_|UPCOMPUTER_|CLERK_|CLOUDFLARE_|RELAY_|VITE_|NODE_OPTIONS$)/iu.test(name),
  ),
);
let relayEnv: NodeJS.ProcessEnv = {};
let serverEnv: NodeJS.ProcessEnv = {};
let serverPort = 0;
let relay: NodeChildProcess.ChildProcess | undefined;
let server: NodeChildProcess.ChildProcess | undefined;

const startRelay = async () => {
  const output = NodeFS.openSync(relayOutput, "a");
  relay = NodeChildProcess.spawn(process.execPath, ["src/nodeHost/bin.ts", "serve"], {
    cwd: RELAY_DIR,
    env: relayEnv,
    stdio: ["ignore", output, output],
    windowsHide: true,
  });
  NodeFS.closeSync(output);
  const started = relay;
  const up = await until(async () => {
    if (started.exitCode !== null) throw new Error("The relay exited during start.");
    return fetch(`http://127.0.0.1:${relayPort}/health`).then(
      (health) => health.ok,
      () => false,
    );
  }, 120_000);
  if (!up) throw new Error("The relay did not start.");
};

const startServer = async () => {
  const output = NodeFS.openSync(serverOutput, "a");
  server = NodeChildProcess.spawn(
    process.execPath,
    [
      "apps/server/src/bin.ts",
      "serve",
      "--base-dir",
      serverHome,
      "--host",
      "127.0.0.1",
      "--port",
      String(serverPort),
      workspace,
    ],
    { cwd: REPO_DIR, env: serverEnv, stdio: ["ignore", output, output], windowsHide: true },
  );
  NodeFS.closeSync(output);
  const started = server;
  const up = await until(async () => {
    if (started.exitCode !== null) throw new Error("The server exited during start.");
    return fetch(`http://127.0.0.1:${serverPort}/.well-known/t3/environment`).then(
      (answer) => answer.ok,
      () => false,
    );
  }, 180_000);
  if (!up) throw new Error("The server did not start.");
};

// Windows ends only the one process on kill, so the server's own children are ended by PID too.
const stopTree = (child: NodeChildProcess.ChildProcess | undefined) => {
  if (child?.pid === undefined || child.exitCode !== null) return;
  if (process.platform === "win32") {
    NodeChildProcess.spawnSync("taskkill", ["/pid", String(child.pid), "/t", "/f"], {
      windowsHide: true,
    });
  } else {
    child.kill("SIGKILL");
  }
};

const stopConnectors = () => {
  for (const pid of connectorPids) {
    try {
      process.kill(pid);
    } catch {
      // Already gone.
    }
  }
  connectorPids.clear();
};

const serverCli = (args: ReadonlyArray<string>) =>
  new Promise<{ readonly code: number | null; readonly output: string }>((resolve) => {
    const child = NodeChildProcess.spawn(
      process.execPath,
      ["apps/server/src/bin.ts", ...args, "--base-dir", serverHome],
      { cwd: REPO_DIR, env: serverEnv, stdio: ["ignore", "pipe", "pipe"], windowsHide: true },
    );
    let output = "";
    child.stdout.on("data", (chunk: Buffer) => (output += chunk.toString("utf8")));
    child.stderr.on("data", (chunk: Buffer) => (output += chunk.toString("utf8")));
    child.on("exit", (code) => resolve({ code, output }));
  });

const relayCli = (command: string) =>
  new Promise<{ readonly code: number | null; readonly output: string }>((resolve) => {
    const child = NodeChildProcess.spawn(process.execPath, ["src/nodeHost/bin.ts", command], {
      cwd: RELAY_DIR,
      env: { ...relayEnv, NODE_OPTIONS: "" },
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    let output = "";
    child.stdout.on("data", (chunk: Buffer) => (output += chunk.toString("utf8")));
    child.stderr.on("data", (chunk: Buffer) => (output += chunk.toString("utf8")));
    child.on("exit", (code) => resolve({ code, output }));
  });

// ── The client: the shared client code the web and mobile apps run ───────────────────────────

let proxyPort = 0;
let edgePort = 0;

const clientFetch: typeof globalThis.fetch = (input, init) => {
  const request = new Request(input, init);
  const url = new URL(request.url);
  const target =
    url.origin === PUBLIC_ORIGIN
      ? `http://127.0.0.1:${proxyPort}`
      : url.hostname.endsWith(`.${TUNNEL_ZONE}`)
        ? `http://127.0.0.1:${edgePort}`
        : undefined;
  if (target === undefined) {
    return Promise.reject(new TypeError(`fetch failed: ${url.hostname} is outside this test`));
  }
  const headers = new Headers(request.headers);
  headers.set("x-e2e-original-host", url.hostname);
  return fetch(target + url.pathname + url.search, {
    method: request.method,
    headers,
    body: request.body,
    redirect: request.redirect,
    signal: request.signal,
    ...(request.body ? { duplex: "half" } : {}),
  } as RequestInit);
};

const makeProofKey = (): DpopProof.DpopProofKey => {
  const pair = NodeCrypto.generateKeyPairSync("ec", { namedCurve: "P-256" });
  const jwk = pair.publicKey.export({ format: "jwk" });
  return {
    publicJwk: { kty: "EC", crv: "P-256", x: String(jwk.x), y: String(jwk.y) },
    sign: (signingInput) =>
      Effect.sync(
        () =>
          new Uint8Array(
            NodeCrypto.sign("sha256", signingInput, {
              key: pair.privateKey,
              dsaEncoding: "ieee-p1363",
            }),
          ),
      ),
  };
};

const makeClient = (accountId: string, proofKey: DpopProof.DpopProofKey) => {
  const identity = { accountId };
  const tokens = new Map<string, TokenStore.RemoteDpopAccessToken>();
  const credentials = new Map<string, unknown>();
  const layerPlatform = Layer.mergeAll(
    Layer.succeed(ClientCapabilities.CloudSession, {
      identity: Effect.succeedSome(identity),
      clerkToken: Effect.sync(() => mintSessionToken(accountId)),
    }),
    Layer.succeed(ClientCapabilities.RelayDeviceIdentity, { deviceId: Effect.succeedNone }),
    Layer.succeed(ClientCapabilities.ClientPresentation, {
      metadata: { label: "Relay proof client" },
    }),
    Layer.succeed(
      TokenStore.RemoteDpopAccessTokenStore,
      TokenStore.make({
        get: (environmentId) => Effect.sync(() => Option.fromNullishOr(tokens.get(environmentId))),
        put: (token) => Effect.sync(() => void tokens.set(token.environmentId, token)),
        remove: (environmentId) => Effect.sync(() => void tokens.delete(environmentId)),
      }),
    ),
    Layer.succeed(
      CredentialStore.ConnectionCredentialStore,
      CredentialStore.make({
        get: (connectionId) =>
          Effect.sync(() => Option.fromNullishOr(credentials.get(connectionId) as never)),
        put: (connectionId, credential) =>
          Effect.sync(() => void credentials.set(connectionId, credential)),
        remove: (connectionId) => Effect.sync(() => void credentials.delete(connectionId)),
      }),
    ),
    Layer.succeed(ClientCapabilities.PrimaryEnvironmentAuth, { bearerToken: Effect.succeedNone }),
    // Only the relay route is used here, so the saved-address and SSH routes are never reached.
    Layer.succeed(ClientCapabilities.SshEnvironmentGateway, {} as never),
    Layer.succeed(
      ProfileStore.ConnectionProfileStore,
      ProfileStore.make({
        get: () => Effect.succeedNone,
        put: () => Effect.void,
        remove: () => Effect.void,
      }),
    ),
    Layer.succeed(Socket.WebSocketConstructor, (url, options) => {
      const target = new URL(url);
      const rerouted = `ws://127.0.0.1:${edgePort}/__host/${target.hostname}${target.pathname}${target.search}`;
      return new WebSocket(rerouted, options as Array<string> | undefined);
    }),
    Layer.succeed(FetchHttpClient.Fetch, clientFetch),
  );
  const layerRelay = ManagedRelay.layer({
    relayUrl: PUBLIC_ORIGIN,
    clientId: RelayWebClientId,
  }).pipe(
    Layer.provideMerge(
      DpopProof.layerSigner({ keyStore: "indexed-db", loadOrCreateKey: Effect.succeed(proofKey) }),
    ),
  );
  return ManagedRuntime.make(
    Layer.mergeAll(ConnectionResolver.layer, RpcSession.layer({})).pipe(
      Layer.provideMerge(RemoteEnvironmentAuthorization.layerWithOptions({})),
      Layer.provideMerge(layerRelay),
      Layer.provideMerge(FetchHttpClient.layer),
      Layer.provideMerge(layerPlatform),
      Layer.provideMerge(Digest.layerWebCrypto),
      Layer.provideMerge(SecureRandom.layerWebCrypto),
    ),
  );
};

type Client = ReturnType<typeof makeClient>;

const listEnvironments = (client: Client, accountId: string) =>
  client.runPromiseExit(
    Effect.gen(function* () {
      const relayClient = yield* ManagedRelay.ManagedRelayClient;
      return yield* relayClient.listEnvironments({ clerkToken: mintSessionToken(accountId) });
    }),
  );

const openSession = (client: Client, environmentId: EnvironmentId) =>
  client.runPromiseExit(
    Effect.gen(function* () {
      const resolver = yield* ConnectionResolver.ConnectionResolver;
      const authorized = yield* resolver.prepare({
        target: new RelayConnectionTarget({ environmentId, label: "Linked machine" }),
        profile: Option.none(),
        enabled: true,
      });
      const sessions = yield* RpcSession.RpcSessionFactory;
      const session = yield* sessions.connect(authorized);
      const config = yield* session.initialConfig;
      yield* session.probe;
      return {
        endpoint: authorized.httpBaseUrl,
        socketHost: new URL(authorized.socketUrl).hostname,
        cwd: config.cwd,
        frames: yield* session.inboundFrames,
      };
    }).pipe(Effect.scoped),
  );

const failureOf = (exit: Exit.Exit<unknown, unknown>) => {
  if (Exit.isSuccess(exit)) return undefined;
  const found = exit.cause.reasons.find((reason) => reason._tag === "Fail");
  return (found?._tag === "Fail" ? found.error : undefined) as
    | {
        readonly _tag?: string;
        readonly reason?: string;
        readonly verificationCode?: string;
        readonly detail?: string;
      }
    | undefined;
};
const describe = (exit: Exit.Exit<unknown, unknown>) =>
  Exit.isSuccess(exit) ? "ok" : (failureOf(exit) ?? String(exit.cause).slice(0, 400));

// ── The run ──────────────────────────────────────────────────────────────────────────────────

const clients: Array<Client> = [];

const main = async () => {
  const clerkPort = await listen(clerkServer);
  const cloudflarePort = await listen(cloudflareServer);
  edgePort = await listen(edgeServer);
  relayPort = await freePort();
  serverPort = await freePort();
  proxyPort = await listen(proxyServer);
  NodeFS.writeFileSync(preloadPath, PRELOAD_SOURCE);
  const preload = {
    NODE_OPTIONS: `--import ${NodeURL.pathToFileURL(preloadPath).href}`,
    RELAY_E2E_PRELOAD: JSON.stringify({
      routes: {
        "https://api.clerk.com": `http://127.0.0.1:${clerkPort}`,
        [`https://${CLERK_FRONTEND_HOST}`]: `http://127.0.0.1:${clerkPort}`,
        [PUBLIC_ORIGIN]: `http://127.0.0.1:${proxyPort}`,
      },
      tunnelSuffix: `.${TUNNEL_ZONE}`,
      edge: `http://127.0.0.1:${edgePort}`,
      blockedLog,
    }),
  };
  relayEnv = {
    ...inheritedEnv,
    ...preload,
    RELAY_PUBLIC_ORIGIN: PUBLIC_ORIGIN,
    RELAY_DATA_DIR: relayDataDir,
    RELAY_LISTEN_PORT: String(relayPort),
    RELAY_TRUSTED_PROXY_HOPS: "1",
    RELAY_ALLOWED_EMAILS: "alice@example.test, carol@example.test",
    RELAY_OAUTH_CLIENT_IDS: CLI_OAUTH_CLIENT_ID,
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
  serverEnv = {
    ...inheritedEnv,
    ...preload,
    T3CODE_HOME: serverHome,
    UPCOMPUTER_HOME: serverHome,
    T3CODE_RELAY_URL: PUBLIC_ORIGIN,
    T3CODE_CLERK_PUBLISHABLE_KEY: CLERK_PUBLISHABLE,
    T3CODE_CLERK_CLI_OAUTH_CLIENT_ID: CLI_OAUTH_CLIENT_ID,
    T3CODE_CLOUDFLARED_PATH: process.execPath,
    T3CODE_NO_BROWSER: "1",
  };
  console.log(`test folder: ${root}`);
  await startRelay();
  console.log(`relay process ${relay?.pid} is up on 127.0.0.1:${relayPort}`);

  // The owner signs the machine in with the CLI device grant and turns Connect on.
  const linked = await serverCli(["connect", "link", "--headless"]);
  check(
    "server CLI: `connect link` signs in with the device grant and enables Connect",
    linked.code === 0 && linked.output.includes("Authorized"),
    linked.output.slice(-600),
  );
  check(
    "server CLI: the tunnel connector at the configured path was accepted",
    linked.output.includes("cloudflared 2026.10.4"),
    linked.output.slice(0, 300),
  );

  await startServer();
  console.log(`server process ${server?.pid} is up on 127.0.0.1:${serverPort}`);
  const descriptor = (await fetch(`http://127.0.0.1:${serverPort}/.well-known/t3/environment`).then(
    (answer) => answer.json(),
  )) as { readonly environmentId: string };
  const environmentId = EnvironmentId.make(descriptor.environmentId);

  const aliceKey = makeProofKey();
  const alice = makeClient("user_alice", aliceKey);
  const carol = makeClient("user_carol", makeProofKey());
  const bob = makeClient("user_bob", makeProofKey());
  clients.push(alice, carol, bob);

  // The server links itself at start with the CLI's OAuth token, then starts its connector.
  let listed: ReadonlyArray<{ readonly environmentId: string }> = [];
  const appeared = await until(async () => {
    const exit = await listEnvironments(alice, "user_alice");
    listed = Exit.isSuccess(exit) ? exit.value : [];
    return listed.some((entry) => entry.environmentId === environmentId);
  }, 120_000);
  check("link: the server linked itself and the owner's client lists it", appeared, listed);
  const tunnelEntry = [...cloudflareState.tunnels.entries()].find(
    ([, tunnel]) => tunnel.deletedAt === null,
  );
  const hostname = tunnelEntry?.[1].ingress.find((rule) => rule.hostname !== undefined)?.hostname;
  check(
    "link: Cloudflare has one tunnel with ingress to the server and a proxied DNS record",
    tunnelEntry !== undefined &&
      hostname !== undefined &&
      hostname.endsWith(`.${TUNNEL_ZONE}`) &&
      tunnelEntry[1].ingress.some((rule) => rule.service.includes(String(serverPort))) &&
      [...cloudflareState.dnsRecords.values()].some(
        (record) => record.name === hostname && record.proxied,
      ),
    tunnelEntry?.[1].ingress,
  );
  if (tunnelEntry !== undefined) secrets.push(tunnelEntry[1].token);
  const connected = await until(
    () => tunnelEntry !== undefined && (connectedTunnels.get(tunnelEntry[0]) ?? 0) > 0,
    90_000,
  );
  check("link: the server started its connector with the tunnel token the relay issued", connected);

  const reachable = await until(async () => {
    const status = await serverCli(["connect", "status", "--json"]);
    return (
      /"status":\s*"reachable"/u.test(status.output) && /"linked":\s*true/u.test(status.output)
    );
  }, 150_000);
  check("server CLI: `connect status` reports linked and reachable through the tunnel", reachable);

  const strangers = await Promise.all([
    listEnvironments(carol, "user_carol"),
    listEnvironments(bob, "user_bob"),
  ]);
  check(
    "list: another allowed account sees no environment",
    Exit.isSuccess(strangers[0]) && strangers[0].value.length === 0,
    describe(strangers[0]),
  );
  check(
    "list: an account that is not on the allowed list is refused",
    Exit.isFailure(strangers[1]),
  );

  // Connect: relay DPoP token, relay connect, the environment's own token exchange, the socket.
  let session = await openSession(alice, environmentId);
  const pending = failureOf(session);
  if (pending?.reason === "approval-pending" && pending.verificationCode !== undefined) {
    check("connect: a new device waits for approval on the machine", true);
    const approved = await serverCli([
      "auth",
      "connect-device",
      "approve",
      pending.verificationCode,
    ]);
    check(
      "server CLI: the owner approves the device by the code it shows",
      approved.code === 0 && approved.output.includes("Approved"),
      approved.output.slice(-300),
    );
    session = await openSession(alice, environmentId);
  }
  check(
    "session: the client code connects through relay and tunnel and loads the server's config",
    Exit.isSuccess(session) &&
      session.value.socketHost === hostname &&
      NodePath.resolve(session.value.cwd) === NodePath.resolve(workspace) &&
      session.value.frames > 0,
    describe(session),
  );
  check(
    "session: the socket and the token exchange went through the tunnel stand-in",
    edgeRequests.includes("POST /oauth/token") &&
      edgeRequests.includes("UPGRADE-REPLY HTTP/1.1 101 Switching Protocols"),
    [...new Set(edgeRequests)],
  );

  const carolSession = await openSession(carol, environmentId);
  check(
    "connect: another allowed account cannot connect to this environment",
    Exit.isFailure(carolSession),
    describe(carolSession),
  );
  const bobSession = await openSession(bob, environmentId);
  check(
    "connect: an account that is not on the allowed list cannot connect",
    Exit.isFailure(bobSession),
    describe(bobSession),
  );

  // A relay crash and restart: the link, the approved device and the tunnel all still work.
  relay?.kill("SIGKILL");
  await new Promise((resolve) =>
    relay?.exitCode === null && relay.signalCode === null
      ? relay.once("exit", resolve)
      : resolve(null),
  );
  await startRelay();
  const aliceAgain = makeClient("user_alice", aliceKey);
  clients.push(aliceAgain);
  const afterRelayRestart = await openSession(aliceAgain, environmentId);
  check(
    "relay restart: a fresh client with the same device key opens a session",
    Exit.isSuccess(afterRelayRestart),
    describe(afterRelayRestart),
  );

  // A server restart: it stays linked without signing in again and its connector comes back.
  stopTree(server);
  stopConnectors();
  await until(
    () => tunnelEntry !== undefined && (connectedTunnels.get(tunnelEntry[0]) ?? 0) === 0,
    30_000,
  );
  const offlineClient = makeClient("user_alice", aliceKey);
  clients.push(offlineClient);
  const offline = await openSession(offlineClient, environmentId);
  check("server stopped: connecting fails cleanly", Exit.isFailure(offline), describe(offline));
  const loginsBefore = clerkRequests.filter((entry) =>
    entry.endsWith("/oauth/device_authorization"),
  );
  await startServer();
  let afterServerRestart = await openSession(aliceAgain, environmentId);
  await until(async () => {
    if (Exit.isSuccess(afterServerRestart)) return true;
    afterServerRestart = await openSession(aliceAgain, environmentId);
    return Exit.isSuccess(afterServerRestart);
  }, 150_000);
  check(
    "server restart: the same link works again with no new sign-in",
    Exit.isSuccess(afterServerRestart) &&
      clerkRequests.filter((entry) => entry.endsWith("/oauth/device_authorization")).length ===
        loginsBefore.length,
    describe(afterServerRestart),
  );

  // Unlink from the machine: the relay forgets it and releases the tunnel and DNS record.
  const unlinked = await serverCli(["connect", "unlink"]);
  check("server CLI: `connect unlink` succeeds", unlinked.code === 0, unlinked.output.slice(-400));
  const gone = await until(async () => {
    const exit = await listEnvironments(aliceAgain, "user_alice");
    return Exit.isSuccess(exit) && exit.value.length === 0;
  }, 60_000);
  check("unlink: the owner's client no longer lists the environment", gone);
  const released = await until(
    () =>
      [...cloudflareState.tunnels.values()].every((tunnel) => tunnel.deletedAt !== null) &&
      cloudflareState.dnsRecords.size === 0,
    120_000,
  );
  check(
    "unlink: the relay deleted the tunnel and the DNS record at Cloudflare",
    released,
    cloudflareState.calls.slice(-8).map((entry) => entry.op),
  );
  const afterUnlink = await openSession(aliceAgain, environmentId);
  check("unlink: the environment cannot be connected to", Exit.isFailure(afterUnlink));

  stopTree(server);
  stopConnectors();
  const stopped = await relayCli("stop");
  await new Promise((resolve) =>
    relay?.exitCode === null ? relay.once("exit", resolve) : resolve(null),
  );
  check(
    "stop: the relay exits cleanly on request",
    stopped.code === 0 && relay?.exitCode === 0,
    stopped.output.slice(-200),
  );

  const relayLogs = [
    relayOutput,
    ...NodeFS.readdirSync(NodePath.join(relayDataDir, "logs")).map((name) =>
      NodePath.join(relayDataDir, "logs", name),
    ),
  ]
    .map((file) => NodeFS.readFileSync(file, "utf8"))
    .join("\n");
  check(
    "relay logs: no token, key or address was written",
    !secrets.some((secret) => relayLogs.includes(secret)) && !/@example\.test/u.test(relayLogs),
  );
  const blocked = NodeFS.existsSync(blockedLog)
    ? [...new Set(NodeFS.readFileSync(blockedLog, "utf8").split("\n").filter(Boolean))]
    : [];
  console.log(
    `calls the relay or server tried to make outside the test, all refused: ${blocked.length === 0 ? "none" : blocked.join(", ")}`,
  );
};

let failed = false;
try {
  await main();
} catch (error) {
  failed = true;
  console.error("The run stopped early:", error);
} finally {
  for (const client of clients) await client.dispose().catch(() => undefined);
  stopTree(server);
  stopConnectors();
  if (relay !== undefined && relay.exitCode === null) relay.kill("SIGKILL");
  for (const fake of [clerkServer, cloudflareServer, edgeServer, proxyServer]) {
    fake.closeAllConnections();
    fake.close();
  }
  if (KEEP) {
    console.log(`kept: ${root}`);
  } else {
    NodeFS.rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 500 });
  }
}

const failures = results.filter((entry) => !entry.ok).length;
console.log(`\n${results.length - failures} passed, ${failures} failed`);
process.exit(failed || failures > 0 ? 1 : 0);
