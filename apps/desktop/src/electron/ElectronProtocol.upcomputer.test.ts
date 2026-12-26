import { expect, it, vi } from "vite-plus/test";
import { claimsDesktopSchemeHandler, getDesktopUrl } from "./ElectronProtocol.ts";

it("only claims the dedicated localtest callback when packaged for Connect", () => {
  const version = "0.0.46-localtest.1";
  vi.stubGlobal("__UPCOMPUTER_LOCAL_TEST_CONNECT__", true);
  try {
    expect(getDesktopUrl(false)).toBe("upcomputer-localtest://app/");
    expect(claimsDesktopSchemeHandler(version)).toBe(true);
    expect(claimsDesktopSchemeHandler("0.0.46-demo.1")).toBe(false);
  } finally {
    vi.unstubAllGlobals();
  }
  expect(getDesktopUrl(false)).toBe("upcomputer://app/");
  expect(claimsDesktopSchemeHandler(version)).toBe(false);
});
