import Constants from "expo-constants";

// Supply the same build value as the bundled server before shared link matchers initialize.
const hostedAppUrl = Constants.expoConfig?.extra?.hostedAppUrl;
if (typeof hostedAppUrl === "string") {
  Object.assign(globalThis, { __T3CODE_BUILD_HOSTED_APP_URL__: hostedAppUrl });
}
