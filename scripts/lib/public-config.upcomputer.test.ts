import { expect, it } from "vite-plus/test";
import { loadRepoEnv } from "./public-config.ts";

it("keeps the hosted browser on the CLI's origin with either public prefix", () => {
  for (const prefix of ["UPCOMPUTER", "T3CODE"]) {
    const env = loadRepoEnv({
      repoRoot: import.meta.dirname,
      baseEnv: { [`${prefix}_HOSTED_APP_URL`]: " https://app.example.test " },
    });
    expect(env.VITE_HOSTED_APP_URL).toBe("https://app.example.test");
    expect(env.T3CODE_HOSTED_APP_URL).toBe(env.VITE_HOSTED_APP_URL);
  }
});
