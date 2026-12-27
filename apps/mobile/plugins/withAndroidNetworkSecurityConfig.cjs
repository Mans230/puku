const fs = require("node:fs");
const path = require("node:path");
const {
  withAndroidManifest,
  withDangerousMod,
  withMainApplication,
} = require("expo/config-plugins");

// Manual computer pairing supports private CAs and HTTP. Keep production Connect and sign-in
// hosts separate, even when a native client makes a request before the JS runtime has started.
function networkSecurityConfig(managedHosts, managedTunnelZone) {
  const hosts = new Set(managedHosts);
  if (managedTunnelZone) hosts.add(managedTunnelZone);
  const domains = [...hosts].map((host) => {
    if (!/^[a-z0-9.:-]+$/iu.test(host) && !/^\[[a-f0-9:]+\]$/iu.test(host)) {
      throw new Error("Invalid Android network security hostname.");
    }
    return `    <domain includeSubdomains="${host === managedTunnelZone}">${host}</domain>`;
  });
  const managed =
    domains.length === 0
      ? ""
      : `
  <domain-config cleartextTrafficPermitted="false">
${domains.join("\n")}
    <trust-anchors>
      <certificates src="system" />
    </trust-anchors>
  </domain-config>`;
  return `<?xml version="1.0" encoding="utf-8"?>
<network-security-config>
  <base-config cleartextTrafficPermitted="true">
    <trust-anchors>
      <certificates src="system" />
      <certificates src="user" />
    </trust-anchors>
  </base-config>${managed}
</network-security-config>
`;
}

// Match browser WebSockets. The handshake must stay on the endpoint that received
// the ticket. This is separate from the Expo fetch client used for HTTP requests.
const webSocketPolicy = `com.facebook.react.modules.websocket.WebSocketModule.setCustomClientBuilder { builder ->
      builder.followRedirects(false).followSslRedirects(false)
    }`;

function installWebSocketPolicy(contents) {
  if (contents.replaceAll("\r\n", "\n").includes(webSocketPolicy)) return contents;
  if (contents.includes("WebSocketModule.setCustomClientBuilder")) {
    throw new Error(
      "Merge the existing WebSocket client policy before adding redirect protection.",
    );
  }
  const load = /^([ \t]*)loadReactNative\(this\)[ \t]*\r?$/m;
  if (!load.test(contents)) {
    throw new Error("Cannot install WebSocket redirect protection before loadReactNative.");
  }
  return contents.replace(load, `$1${webSocketPolicy}\n$&`);
}

function withWebSocketPolicy(config) {
  return withMainApplication(config, (nextConfig) => {
    const application = nextConfig.modResults;
    if (application.language !== "kt") {
      throw new Error("WebSocket redirect protection requires a Kotlin MainApplication.");
    }
    application.contents = installWebSocketPolicy(application.contents);
    return nextConfig;
  });
}

function withNetworkSecurityConfigManifest(config) {
  return withAndroidManifest(config, (nextConfig) => {
    const application = nextConfig.modResults.manifest.application?.[0];

    if (application == null) {
      throw new Error(
        "AndroidManifest.xml is missing the application element required for network security configuration.",
      );
    }

    application.$ ??= {};
    application.$["android:networkSecurityConfig"] = "@xml/network_security_config";

    return nextConfig;
  });
}

function withNetworkSecurityConfigResource(config, managedHosts, managedTunnelZone) {
  return withDangerousMod(config, [
    "android",
    async (config) => {
      const xmlDir = path.join(
        config.modRequest.platformProjectRoot,
        "app",
        "src",
        "main",
        "res",
        "xml",
      );
      fs.mkdirSync(xmlDir, { recursive: true });
      fs.writeFileSync(
        path.join(xmlDir, "network_security_config.xml"),
        networkSecurityConfig(managedHosts, managedTunnelZone),
      );
      return config;
    },
  ]);
}

module.exports = function withAndroidNetworkSecurityConfig(
  config,
  { managedHosts = [], managedTunnelZone } = {},
) {
  return withNetworkSecurityConfigResource(
    withWebSocketPolicy(withNetworkSecurityConfigManifest(config)),
    managedHosts,
    managedTunnelZone,
  );
};
module.exports.networkSecurityConfig = networkSecurityConfig;
module.exports.installWebSocketPolicy = installWebSocketPolicy;
