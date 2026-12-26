/// <reference types="vite-plus/client" />

import { parseUrl } from "./url.ts";

declare const __T3CODE_BUILD_HOSTED_APP_URL__: string | undefined;

function configuredHostedAppOrigin() {
  const runtime = typeof process === "undefined" ? undefined : process.env;
  const value =
    runtime?.UPCOMPUTER_HOSTED_APP_URL?.trim() ||
    runtime?.T3CODE_HOSTED_APP_URL?.trim() ||
    (typeof __T3CODE_BUILD_HOSTED_APP_URL__ === "string" && __T3CODE_BUILD_HOSTED_APP_URL__) ||
    import.meta.env?.VITE_HOSTED_APP_URL;
  if (!value) return undefined;
  const url = parseUrl(value);
  if (!url || url.username || url.password || url.pathname !== "/" || url.search || url.hash) {
    return undefined;
  }
  const localHttp =
    url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  return (url.protocol === "https:" || localHttp) && !url.hostname.includes("*")
    ? url.origin
    : undefined;
}

export const hostedAppOrigin = configuredHostedAppOrigin();
