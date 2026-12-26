import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";

export interface RateLimit {
  readonly limit: number;
  readonly periodSeconds: number;
}

const MAX_TRACKED_KEYS = 50_000;

/**
 * A fixed-window counter per key, in memory, in place of Cloudflare's rate limit binding.
 * Counts reset when the process restarts. Past the key cap the oldest window is dropped, so a
 * flood of distinct keys cannot grow memory without bound.
 */
export const makeRateLimiter = (rule: RateLimit) => {
  const windows = new Map<string, { readonly startedAt: number; count: number }>();
  const periodMs = rule.periodSeconds * 1_000;
  return (key: string): Effect.Effect<boolean> =>
    Effect.map(Clock.currentTimeMillis, (now) => {
      const current = windows.get(key);
      if (current === undefined || now - current.startedAt >= periodMs) {
        windows.delete(key);
        if (windows.size >= MAX_TRACKED_KEYS) {
          for (const [candidate, window] of windows) {
            if (now - window.startedAt >= periodMs) windows.delete(candidate);
          }
          const oldest = windows.keys().next();
          if (windows.size >= MAX_TRACKED_KEYS && !oldest.done) windows.delete(oldest.value);
        }
        windows.set(key, { startedAt: now, count: 1 });
        return rule.limit >= 1;
      }
      current.count += 1;
      return current.count <= rule.limit;
    });
};
