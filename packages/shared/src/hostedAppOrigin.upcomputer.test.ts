import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

const origin = "https://app.example.test:8443";
const ref = { environmentId: EnvironmentId.make("local"), threadId: ThreadId.make("task:1") };
const path = "/threads/local/task%3A1";

beforeEach(() => {
  vi.resetModules();
  vi.stubEnv("T3CODE_HOSTED_APP_URL", undefined);
  vi.stubEnv("UPCOMPUTER_HOSTED_APP_URL", undefined);
  vi.stubEnv("VITE_HOSTED_APP_URL", undefined);
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

it.each(["T3CODE_HOSTED_APP_URL", "UPCOMPUTER_HOSTED_APP_URL", "VITE_HOSTED_APP_URL", "build"])(
  "recognizes the exact %s origin for sign-in and Markdown while keeping the two defaults",
  async (source) => {
    if (source === "build") vi.stubGlobal("__T3CODE_BUILD_HOSTED_APP_URL__", origin);
    else vi.stubEnv(source, ` ${origin}/ `);
    const { providerAuthReturnUrl } = await import("./providerAuthReturnUrl.ts");
    const { hostedThreadLink, parseThreadLinkHref, replaceThreadLinks, hasThreadLinks } =
      await import("./threadLinks.ts");
    expect(providerAuthReturnUrl(`${origin}/settings/providers?code=secret&instanceId=dev`)).toBe(
      `${origin}/settings/providers?instanceId=dev`,
    );
    expect(providerAuthReturnUrl(`${origin}/other`)).toBeUndefined();
    expect(providerAuthReturnUrl("https://app.zekohost.com/welcome")).toBe(
      "https://app.zekohost.com/welcome",
    );
    expect(hostedThreadLink(ref)).toBe(origin + path);
    for (const base of [origin, "https://app.zekohost.com"]) {
      const link = base + path;
      expect(hasThreadLinks(link)).toBe(true);
      expect(parseThreadLinkHref(link)).toEqual({ ...ref, hosted: true });
      expect(
        replaceThreadLinks(
          `${link} [read](${link}) <${link}> [a [b]](${link}) \`${link}\``,
          (thread) => thread.threadId,
        ),
      ).toBe(`task:1 task:1 task:1 task:1 \`${link}\``);
    }
    for (const other of [
      "https://app.example.test",
      "https://app.example.test:8444",
      "https://app.example.test.evil.test:8443",
      "https://appXexample.test:8443",
      "https://other.app.example.test:8443",
      "http://app.example.test:8443",
      "https://app.example.test:8443@evil.test",
      "https://user@app.example.test:8443",
    ]) {
      expect(providerAuthReturnUrl(other + "/welcome")).toBeUndefined();
      expect(parseThreadLinkHref(other + path)).toBeNull();
      expect(replaceThreadLinks(other + path, () => "wrong")).toBe(other + path);
    }
  },
);

it("prefers the product alias and ignores invalid hosted origins", async () => {
  vi.stubEnv("T3CODE_HOSTED_APP_URL", origin);
  vi.stubEnv("UPCOMPUTER_HOSTED_APP_URL", "https://preferred.test");
  expect((await import("./hostedAppOrigin.ts")).hostedAppOrigin).toBe("https://preferred.test");
  for (const invalid of [
    "invalid",
    "https://*.example.test",
    "http://example.test",
    origin + "/path",
    "https://user:pass@example.test",
  ]) {
    vi.resetModules();
    vi.stubEnv("UPCOMPUTER_HOSTED_APP_URL", invalid);
    expect((await import("./hostedAppOrigin.ts")).hostedAppOrigin).toBeUndefined();
  }
});
