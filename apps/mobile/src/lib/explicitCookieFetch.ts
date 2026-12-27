// Native clients can treat same-origin as include. Device-token requests must not
// pick up the system cookie jar unless the caller asked for session cookies.
export const explicitCookieFetch =
  (transport: typeof globalThis.fetch): typeof globalThis.fetch =>
  (input, init) =>
    transport(input, {
      ...init,
      credentials: init?.credentials === "include" ? "include" : "omit",
    });
