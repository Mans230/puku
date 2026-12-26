import { assert, it } from "@effect/vitest";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import { vi } from "vite-plus/test";

it.effect(
  "uses the bundled hosted origin for login, agent approvals and links unless overridden",
  () =>
    Effect.gen(function* () {
      vi.stubGlobal("__T3CODE_BUILD_HOSTED_APP_URL__", "https://app.example.test/");
      try {
        const { hostedAppUrlConfig, agentApprovalAppUrlConfig, threadLinkAppUrlConfig } =
          yield* Effect.promise(() => import("./publicConfig.ts"));
        for (const config of [
          hostedAppUrlConfig,
          agentApprovalAppUrlConfig,
          threadLinkAppUrlConfig,
        ]) {
          const read = (env: Record<string, string>) =>
            config.pipe(Effect.provide(ConfigProvider.layer(ConfigProvider.fromEnv({ env }))));
          assert.equal(yield* read({}), "https://app.example.test");
          assert.equal(
            yield* read({ T3CODE_HOSTED_APP_URL: "https://override.example.test" }),
            "https://override.example.test",
          );
        }
      } finally {
        vi.unstubAllGlobals();
      }
    }),
);
