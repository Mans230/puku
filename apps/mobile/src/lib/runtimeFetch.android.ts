import { fetch as expoFetch } from "expo/fetch";

import { explicitCookieFetch } from "./explicitCookieFetch";

// React Native's XMLHttpRequest-based fetch does not pass redirect mode to OkHttp.
// Expo's native client does.
export const fetchRuntimeApi = explicitCookieFetch(expoFetch);
