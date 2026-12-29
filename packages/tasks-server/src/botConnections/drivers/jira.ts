// oxlint-disable-next-line effecttsgo/node-builtin-import -- HMAC verification uses Node's crypto module.
import * as NodeCrypto from "node:crypto";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";

import {
  BotDriverError,
  type BotConnectorDriver,
  type DriverCredentialHandle,
  type DriverHttpClient,
  type DriverHttpMethod,
  type DriverHttpResponse,
  type DriverOperationDescriptor,
} from "./types.ts";

const PROJECT_KEY_PATTERN = /^[A-Za-z][A-Za-z0-9_]*$/;
const ISSUE_KEY_PATTERN = /^([A-Za-z][A-Za-z0-9_]*)-(\d+)$/;
const SITE_HOST_PATTERN = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.atlassian\.net$/i;

const stringifyJson = (value: unknown): string => JSON.stringify(value);

const parseUrlOrNull = (value: string): URL | null => {
  try {
    return new URL(value);
  } catch {
    return null;
  }
};

const driverError = (
  code: string,
  message: string,
  options: {
    readonly retryable?: boolean;
    readonly statusCode?: number;
    readonly cause?: unknown;
  } = {},
): BotDriverError =>
  new BotDriverError({
    code,
    message,
    retryable: options.retryable ?? false,
    ...(options.statusCode === undefined ? {} : { statusCode: options.statusCode }),
    ...(options.cause === undefined ? {} : { cause: options.cause as never }),
  });

const asRecord = (value: unknown): Record<string, unknown> | null =>
  typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;

const asString = (value: unknown): string | null =>
  typeof value === "string" && value.length > 0 ? value : null;

const asNumber = (value: unknown): number | null =>
  typeof value === "number" && Number.isFinite(value) ? value : null;

const parseJson = (text: string): unknown => {
  if (text.trim().length === 0) return null;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return null;
  }
};

const headerValue = (headers: Readonly<Record<string, string>>, name: string): string | null => {
  const lower = name.toLowerCase();
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === lower) return value;
  }
  return null;
};

const firstString = (...values: ReadonlyArray<unknown>): string | null => {
  for (const value of values) {
    const found = asString(value);
    if (found !== null) return found;
  }
  return null;
};

const configStringList = (
  config: Readonly<Record<string, unknown>>,
  key: string,
): Array<string> => {
  const value = config[key];
  if (!Array.isArray(value)) return [];
  return value.filter((entry): entry is string => typeof entry === "string" && entry.length > 0);
};

const stringListFrom = (value: unknown): Array<string> => {
  if (Array.isArray(value)) {
    return value
      .filter((entry): entry is string => typeof entry === "string" && entry.trim().length > 0)
      .map((entry) => entry.trim());
  }
  if (typeof value === "string") {
    return value
      .split(",")
      .map((entry) => entry.trim())
      .filter((entry) => entry.length > 0);
  }
  return [];
};

const jiraSiteUrl = (config: Readonly<Record<string, unknown>>): string => {
  const site = asString(config.siteUrl);
  return site === null ? "" : site.replace(/\/+$/, "");
};

const jiraApiVersion = (config: Readonly<Record<string, unknown>>): string =>
  config.apiVersion === "2" ? "2" : "3";

const jiraAuthorization = Effect.fn("jira.authorization")(function* (
  credentials: DriverCredentialHandle,
  config: Readonly<Record<string, unknown>>,
) {
  const oauthToken = yield* credentials.get("oauth-token");
  if (oauthToken !== null && oauthToken.length > 0) {
    return `Bearer ${oauthToken}`;
  }
  const slotEmail = yield* credentials.get("email");
  const configEmail = firstString(config.email);
  const email = slotEmail ?? configEmail ?? (yield* credentials.require("email"));
  const apiToken = yield* credentials.require("api-token");
  return `Basic ${Buffer.from(`${email}:${apiToken}`, "utf8").toString("base64")}`;
});

const mapJiraHttpError = (response: DriverHttpResponse): BotDriverError => {
  const status = response.status;
  const body = asRecord(parseJson(response.bodyText));
  const errorMessages = Array.isArray(body?.errorMessages)
    ? body.errorMessages.filter((entry): entry is string => typeof entry === "string")
    : [];
  const detail = errorMessages.length > 0 ? errorMessages.join("; ") : asString(body?.message);
  const code =
    status === 400
      ? "bad_request"
      : status === 401
        ? "unauthorized"
        : status === 403
          ? "forbidden"
          : status === 404
            ? "not_found"
            : status === 429
              ? "rate_limited"
              : "http_error";
  const message =
    detail === null
      ? `Jira API returned HTTP ${status}.`
      : `Jira API returned HTTP ${status}: ${detail}`;
  return driverError(code, message, {
    retryable: status === 429 || status >= 500,
    statusCode: status,
  });
};

const jiraRequest = Effect.fn("jira.request")(function* (
  http: DriverHttpClient,
  authorization: string,
  baseUrl: string,
  apiVersion: string,
  method: DriverHttpMethod,
  path: string,
  body?: unknown,
) {
  const headers: Record<string, string> = {
    Authorization: authorization,
    Accept: "application/json",
  };
  if (body !== undefined) headers["Content-Type"] = "application/json";
  const response = yield* http.request({
    method,
    url: `${baseUrl}/rest/api/${apiVersion}${path}`,
    headers,
    ...(body === undefined ? {} : { body: stringifyJson(body) }),
  });
  if (response.status < 200 || response.status >= 300) {
    return yield* mapJiraHttpError(response);
  }
  return parseJson(response.bodyText);
});

const operation = (
  name: string,
  title: string,
  description: string,
  readOnly: boolean,
  properties: Readonly<Record<string, unknown>>,
  required: ReadonlyArray<string> = [],
  destructive = false,
): DriverOperationDescriptor => ({
  name,
  title,
  description,
  readOnly,
  destructive,
  inputSchema: {
    type: "object",
    properties,
    ...(required.length > 0 ? { required: [...required] } : {}),
  },
});

const issueKeyProperty = {
  type: "string",
  description: "Jira issue key such as PROJ-123.",
};

const jiraOperations: ReadonlyArray<DriverOperationDescriptor> = [
  operation(
    "jira.search_issues",
    "Search issues",
    "Search Jira issues with JQL, scoped to allowed projects.",
    true,
    {
      jql: { type: "string", description: "JQL query." },
      projectKey: { type: "string", description: "Project key filter." },
      maxResults: { type: "integer", minimum: 1, maximum: 100 },
      fields: { type: "array", items: { type: "string" } },
    },
  ),
  operation(
    "jira.get_issue",
    "Get issue",
    "Read a Jira issue by key.",
    true,
    { issueKey: issueKeyProperty },
    ["issueKey"],
  ),
  operation(
    "jira.create_issue",
    "Create issue",
    "Create an issue in an allowed Jira project.",
    false,
    {
      projectKey: {
        type: "string",
        description: "Project key. Defaults to the configured project.",
      },
      issueType: { type: "string", description: "Issue type name (default Task)." },
      summary: { type: "string" },
      description: { type: "string" },
      priority: { type: "string" },
      labels: { type: "array", items: { type: "string" } },
      assigneeAccountId: { type: "string" },
    },
    ["summary"],
  ),
  operation(
    "jira.comment_issue",
    "Comment on issue",
    "Add a comment to a Jira issue.",
    false,
    { issueKey: issueKeyProperty, body: { type: "string" } },
    ["issueKey", "body"],
  ),
  operation(
    "jira.update_issue",
    "Update issue",
    "Update fields on a Jira issue.",
    false,
    {
      issueKey: issueKeyProperty,
      summary: { type: "string" },
      description: { type: "string" },
      priority: { type: "string" },
      labels: { type: "array", items: { type: "string" } },
      assigneeAccountId: { type: "string" },
    },
    ["issueKey"],
  ),
];

const jiraAliasOperations: ReadonlyArray<DriverOperationDescriptor> = [
  operation(
    "issues.read",
    "Read issues",
    "Alias for jira.search_issues or jira.get_issue.",
    true,
    {},
  ),
  operation("issues.create", "Create issue", "Alias for jira.create_issue.", false, {}),
  operation("issues.update", "Update issue", "Alias for jira.update_issue.", false, {}),
  operation("comments.create", "Create comment", "Alias for jira.comment_issue.", false, {}),
];

const JIRA_ALIASES: Readonly<Record<string, string>> = {
  "issues.read": "jira.read_issue_alias",
  "issues.create": "jira.create_issue",
  "issues.update": "jira.update_issue",
  "comments.create": "jira.comment_issue",
};

const issueKeyFrom = (args: Readonly<Record<string, unknown>>): string | null =>
  firstString(args.issueKey, args.issue_key, args.issueIdOrKey, args.key, args.issue);

const projectAllowedError = (
  config: Readonly<Record<string, unknown>>,
  allowedDestinations: ReadonlyArray<string>,
  projectKey: string,
): BotDriverError | null => {
  const key = projectKey.toLowerCase();
  const configured = configStringList(config, "projectKeys").map((entry) => entry.toLowerCase());
  if (configured.length > 0 && !configured.includes(key)) {
    return driverError(
      "destination_not_allowed",
      `Jira project ${projectKey} is not in the connection's allowed projects.`,
    );
  }
  const destinations = allowedDestinations.map((entry) => entry.trim().toLowerCase());
  if (destinations.length > 0 && !destinations.includes("*") && !destinations.includes(key)) {
    return driverError(
      "destination_not_allowed",
      `Jira project ${projectKey} is not in the connection's allowed destinations.`,
    );
  }
  return null;
};

const issueKeyAllowedError = (
  config: Readonly<Record<string, unknown>>,
  allowedDestinations: ReadonlyArray<string>,
  issueKey: string,
): BotDriverError | null => {
  const match = ISSUE_KEY_PATTERN.exec(issueKey.trim());
  if (match === null) {
    return driverError("invalid_arguments", `Invalid Jira issue key ${issueKey}.`);
  }
  return projectAllowedError(config, allowedDestinations, match[1]!);
};

const scopedProjectKeys = (
  config: Readonly<Record<string, unknown>>,
  allowedDestinations: ReadonlyArray<string>,
): { readonly keys: Array<string>; readonly error?: BotDriverError } => {
  const configured = configStringList(config, "projectKeys");
  const destinations = allowedDestinations.map((entry) => entry.trim());
  const allowAllDestinations = destinations.length === 0 || destinations.includes("*");
  const destinationKeys = destinations.filter(
    (entry) => entry !== "*" && PROJECT_KEY_PATTERN.test(entry),
  );
  if (configured.length > 0) {
    if (allowAllDestinations) return { keys: configured };
    const keys = configured.filter((key) =>
      destinationKeys.some((entry) => entry.toLowerCase() === key.toLowerCase()),
    );
    if (keys.length === 0) {
      return {
        keys: [],
        error: driverError(
          "destination_not_allowed",
          "No configured Jira project matches the connection's allowed destinations.",
        ),
      };
    }
    return { keys };
  }
  if (!allowAllDestinations) {
    if (destinationKeys.length === 0) {
      return {
        keys: [],
        error: driverError(
          "destination_not_allowed",
          "Allowed destinations do not name any Jira project.",
        ),
      };
    }
    return { keys: destinationKeys };
  }
  return { keys: [] };
};

const buildJql = (
  config: Readonly<Record<string, unknown>>,
  allowedDestinations: ReadonlyArray<string>,
  jql: string | null,
  projectKeyArg: string | null,
): { readonly jql: string; readonly error?: BotDriverError } => {
  let constraint: string | null = null;
  if (projectKeyArg !== null) {
    if (!ISSUE_KEY_PATTERN.test(`${projectKeyArg}-1`) || !PROJECT_KEY_PATTERN.test(projectKeyArg)) {
      return {
        jql: "",
        error: driverError("invalid_arguments", `Invalid Jira project key ${projectKeyArg}.`),
      };
    }
    const denied = projectAllowedError(config, allowedDestinations, projectKeyArg);
    if (denied !== null) return { jql: "", error: denied };
    constraint = `project = "${projectKeyArg}"`;
  } else {
    const scoped = scopedProjectKeys(config, allowedDestinations);
    if (scoped.error !== undefined) return { jql: "", error: scoped.error };
    if (scoped.keys.length === 1) constraint = `project = "${scoped.keys[0]}"`;
    else if (scoped.keys.length > 1) {
      constraint = `project in (${scoped.keys.map((key) => `"${key}"`).join(", ")})`;
    }
  }
  if (jql === null) {
    return {
      jql: constraint === null ? "ORDER BY updated DESC" : `${constraint} ORDER BY updated DESC`,
    };
  }
  if (constraint === null) return { jql };
  const orderMatch = /\s+order\s+by\s+/i.exec(jql);
  if (orderMatch === null) return { jql: `(${jql}) AND ${constraint}` };
  const before = jql.slice(0, orderMatch.index);
  const order = jql.slice(orderMatch.index);
  return { jql: `(${before}) AND ${constraint}${order}` };
};

const toAdf = (text: string): Record<string, unknown> => ({
  type: "doc",
  version: 1,
  content: [
    {
      type: "paragraph",
      ...(text.length === 0 ? {} : { content: [{ type: "text", text }] }),
    },
  ],
});

const descriptionField = (value: unknown, apiVersion: string): unknown => {
  if (typeof value === "string") {
    return apiVersion === "3" ? toAdf(value) : value;
  }
  if (apiVersion === "3" && asRecord(value) !== null) return value;
  if (value !== undefined && value !== null) return JSON.stringify(value);
  return undefined;
};

const extractAtlassianText = (value: unknown): string => {
  if (typeof value === "string") return value;
  if (Array.isArray(value)) {
    return value
      .map((entry) => extractAtlassianText(entry))
      .filter((entry) => entry.length > 0)
      .join(" ");
  }
  const record = asRecord(value);
  if (record === null) return "";
  if (typeof record.text === "string") return record.text;
  if (Array.isArray(record.content)) {
    return record.content
      .map((entry) => extractAtlassianText(entry))
      .filter((entry) => entry.length > 0)
      .join(" ");
  }
  return "";
};

const timingSafeStringEqual = (left: string, right: string): boolean => {
  const leftDigest = NodeCrypto.createHash("sha256").update(left, "utf8").digest();
  const rightDigest = NodeCrypto.createHash("sha256").update(right, "utf8").digest();
  return NodeCrypto.timingSafeEqual(leftDigest, rightDigest);
};

const validateJiraConfig = Effect.fn("jira.validateConfig")(function* (
  config: Readonly<Record<string, unknown>>,
) {
  const normalized: Record<string, unknown> = {};
  const rawSiteUrl = config.siteUrl;
  if (typeof rawSiteUrl !== "string" || rawSiteUrl.trim().length === 0) {
    return yield* driverError("invalid_config", "siteUrl is required for a Jira connection.");
  }
  const parsed = parseUrlOrNull(rawSiteUrl.trim());
  if (parsed === null) {
    return yield* driverError("invalid_config", "siteUrl must be a valid URL.");
  }
  if (parsed.protocol !== "https:" || parsed.username !== "" || parsed.password !== "") {
    return yield* driverError(
      "invalid_config",
      "siteUrl must be an https Atlassian site URL without credentials.",
    );
  }
  if (!SITE_HOST_PATTERN.test(parsed.hostname)) {
    return yield* driverError(
      "invalid_config",
      "siteUrl must be an https://<site>.atlassian.net URL.",
    );
  }
  if (parsed.pathname !== "/" && parsed.pathname !== "") {
    return yield* driverError("invalid_config", "siteUrl must not include a path.");
  }
  normalized.siteUrl = parsed.origin;

  const email = config.email;
  if (email !== undefined && email !== null) {
    if (typeof email !== "string" || email.trim().length === 0) {
      return yield* driverError("invalid_config", "email must be a non-empty string.");
    }
    normalized.email = email.trim();
  }

  const rawProjects = config.projectKeys;
  if (rawProjects === undefined) {
    normalized.projectKeys = [];
  } else {
    if (
      !Array.isArray(rawProjects) ||
      rawProjects.some(
        (entry) => typeof entry !== "string" || !PROJECT_KEY_PATTERN.test(entry.trim()),
      )
    ) {
      return yield* driverError("invalid_config", "projectKeys must be an array of project keys.");
    }
    normalized.projectKeys = rawProjects.map((entry) => (entry as string).trim());
  }

  const defaultProjectKey = config.defaultProjectKey;
  if (defaultProjectKey !== undefined && defaultProjectKey !== null) {
    if (
      typeof defaultProjectKey !== "string" ||
      !PROJECT_KEY_PATTERN.test(defaultProjectKey.trim())
    ) {
      return yield* driverError("invalid_config", "defaultProjectKey must be a Jira project key.");
    }
    normalized.defaultProjectKey = defaultProjectKey.trim();
  }

  const apiVersion = config.apiVersion;
  if (apiVersion === undefined) {
    normalized.apiVersion = "3";
  } else if (apiVersion !== "2" && apiVersion !== "3") {
    return yield* driverError("invalid_config", "apiVersion must be 2 or 3.");
  } else {
    normalized.apiVersion = apiVersion;
  }

  const botAccountId = config.botAccountId;
  if (botAccountId !== undefined && botAccountId !== null) {
    if (typeof botAccountId !== "string" || botAccountId.trim().length === 0) {
      return yield* driverError("invalid_config", "botAccountId must be a non-empty string.");
    }
    normalized.botAccountId = botAccountId.trim();
  }

  return normalized;
});

export const jiraDriver: BotConnectorDriver = {
  id: "jira",
  kind: "app",
  capabilities: {
    supportsInbound: true,
    supportsOutbound: true,
    supportsToolDiscovery: false,
    supportsOAuth: true,
  },
  validateConfig: validateJiraConfig,

  test: Effect.fn("jira.test")(function* (input) {
    const authorization = yield* jiraAuthorization(input.credentials, input.config);
    const response = yield* input.http.request({
      method: "GET",
      url: `${jiraSiteUrl(input.config)}/rest/api/${jiraApiVersion(input.config)}/myself`,
      headers: { Authorization: authorization, Accept: "application/json" },
    });
    if (response.status === 401 || response.status === 403) {
      return {
        ok: false,
        errorCode: "unauthorized",
        message: "Jira rejected the connection credentials.",
      };
    }
    if (response.status < 200 || response.status >= 300) {
      return {
        ok: false,
        errorCode: response.status === 429 ? "rate_limited" : "http_error",
        message: `Jira API returned HTTP ${response.status}.`,
      };
    }
    const body = asRecord(parseJson(response.bodyText));
    if (body === null) {
      return {
        ok: false,
        errorCode: "invalid_response",
        message: "Jira returned an invalid account response.",
      };
    }
    const accountId = asString(body.accountId);
    const displayName = asString(body.displayName);
    const emailAddress = asString(body.emailAddress);
    const label = displayName ?? emailAddress ?? accountId ?? undefined;
    return {
      ok: true,
      ...(label === undefined ? {} : { accountLabel: label }),
      ...(accountId === null ? {} : { externalAccountId: accountId }),
    };
  }),

  listOperations: () => Effect.succeed([...jiraOperations, ...jiraAliasOperations]),

  invoke: Effect.fn("jira.invoke")(function* (ctx) {
    let canonical = JIRA_ALIASES[ctx.operation] ?? ctx.operation;
    const args = ctx.arguments;
    const issueKeyArg = issueKeyFrom(args);
    if (canonical === "jira.read_issue_alias") {
      canonical = issueKeyArg !== null ? "jira.get_issue" : "jira.search_issues";
    }
    const baseUrl = jiraSiteUrl(ctx.config);
    const apiVersion = jiraApiVersion(ctx.config);

    switch (canonical) {
      case "jira.search_issues": {
        const authorization = yield* jiraAuthorization(ctx.credentials, ctx.config);
        const jqlInput = firstString(args.jql);
        const projectKeyArg = firstString(args.projectKey, args.project_key);
        const built = buildJql(ctx.config, ctx.allowedDestinations, jqlInput, projectKeyArg);
        if (built.error !== undefined) return yield* built.error;
        const rawMax = asNumber(args.maxResults) ?? asNumber(args.max_results);
        const maxResults = rawMax === null ? 50 : Math.max(1, Math.min(100, Math.floor(rawMax)));
        const query = new URLSearchParams({
          jql: built.jql,
          maxResults: String(maxResults),
        });
        const fields = stringListFrom(args.fields);
        if (fields.length > 0) query.set("fields", fields.join(","));
        const data = yield* jiraRequest(
          ctx.http,
          authorization,
          baseUrl,
          apiVersion,
          "GET",
          `/search?${query.toString()}`,
        );
        return { ok: true, data };
      }

      case "jira.get_issue": {
        if (issueKeyArg === null) {
          return yield* driverError("invalid_arguments", "issueKey is required.");
        }
        const denied = issueKeyAllowedError(ctx.config, ctx.allowedDestinations, issueKeyArg);
        if (denied !== null) return yield* denied;
        const authorization = yield* jiraAuthorization(ctx.credentials, ctx.config);
        const data = yield* jiraRequest(
          ctx.http,
          authorization,
          baseUrl,
          apiVersion,
          "GET",
          `/issue/${encodeURIComponent(issueKeyArg.trim())}`,
        );
        return { ok: true, data };
      }

      case "jira.create_issue": {
        const projectKey =
          firstString(args.projectKey, args.project_key) ??
          firstString(ctx.config.defaultProjectKey);
        if (projectKey === null) {
          return yield* driverError(
            "invalid_arguments",
            "projectKey is required when the connection has no defaultProjectKey configured.",
          );
        }
        if (!PROJECT_KEY_PATTERN.test(projectKey)) {
          return yield* driverError("invalid_arguments", `Invalid Jira project key ${projectKey}.`);
        }
        const denied = projectAllowedError(ctx.config, ctx.allowedDestinations, projectKey);
        if (denied !== null) return yield* denied;
        const summary = firstString(args.summary, args.title);
        if (summary === null)
          return yield* driverError("invalid_arguments", "summary is required.");
        const issueType = firstString(args.issueType, args.issue_type, args.type) ?? "Task";
        const description = descriptionField(args.description, apiVersion);
        const priorityName = firstString(args.priority);
        const labels = stringListFrom(args.labels);
        const assigneeAccountId = firstString(args.assigneeAccountId, args.assignee_account_id);
        const fields: Record<string, unknown> = {
          project: { key: projectKey },
          summary,
          issuetype: { name: issueType },
          ...(description === undefined ? {} : { description }),
          ...(priorityName === null ? {} : { priority: { name: priorityName } }),
          ...(labels.length === 0 ? {} : { labels }),
          ...(assigneeAccountId === null ? {} : { assignee: { accountId: assigneeAccountId } }),
        };
        const authorization = yield* jiraAuthorization(ctx.credentials, ctx.config);
        const data = yield* jiraRequest(
          ctx.http,
          authorization,
          baseUrl,
          apiVersion,
          "POST",
          "/issue",
          { fields },
        );
        const created = asRecord(data);
        const key = asString(created?.key) ?? asString(created?.id);
        return {
          ok: true,
          data,
          ...(key === null ? {} : { externalResultId: key }),
          summary: `Created Jira issue${key === null ? "" : ` ${key}`}.`,
        };
      }

      case "jira.comment_issue": {
        if (issueKeyArg === null) {
          return yield* driverError("invalid_arguments", "issueKey is required.");
        }
        const denied = issueKeyAllowedError(ctx.config, ctx.allowedDestinations, issueKeyArg);
        if (denied !== null) return yield* denied;
        const body = firstString(args.body, args.text, args.comment);
        if (body === null) return yield* driverError("invalid_arguments", "body is required.");
        const authorization = yield* jiraAuthorization(ctx.credentials, ctx.config);
        const data = yield* jiraRequest(
          ctx.http,
          authorization,
          baseUrl,
          apiVersion,
          "POST",
          `/issue/${encodeURIComponent(issueKeyArg.trim())}/comment`,
          { body: apiVersion === "3" ? toAdf(body) : body },
        );
        const created = asRecord(data);
        const id =
          asString(created?.id) ?? (asNumber(created?.id) === null ? null : String(created?.id));
        return {
          ok: true,
          data,
          ...(id === null ? {} : { externalResultId: id }),
          summary: `Commented on Jira issue ${issueKeyArg.trim()}.`,
        };
      }

      case "jira.update_issue": {
        if (issueKeyArg === null) {
          return yield* driverError("invalid_arguments", "issueKey is required.");
        }
        const denied = issueKeyAllowedError(ctx.config, ctx.allowedDestinations, issueKeyArg);
        if (denied !== null) return yield* denied;
        const fields: Record<string, unknown> = {};
        const summary = firstString(args.summary, args.title);
        if (summary !== null) fields.summary = summary;
        if (args.description !== undefined) {
          const description = descriptionField(args.description, apiVersion);
          if (description !== undefined) fields.description = description;
        }
        const priorityName = firstString(args.priority);
        if (priorityName !== null) fields.priority = { name: priorityName };
        const labels = stringListFrom(args.labels);
        if (labels.length > 0) fields.labels = labels;
        const assigneeAccountId = firstString(args.assigneeAccountId, args.assignee_account_id);
        if (assigneeAccountId !== null) fields.assignee = { accountId: assigneeAccountId };
        if (Object.keys(fields).length === 0) {
          return yield* driverError(
            "invalid_arguments",
            "At least one field to update is required.",
          );
        }
        const authorization = yield* jiraAuthorization(ctx.credentials, ctx.config);
        const data = yield* jiraRequest(
          ctx.http,
          authorization,
          baseUrl,
          apiVersion,
          "PUT",
          `/issue/${encodeURIComponent(issueKeyArg.trim())}`,
          { fields },
        );
        return {
          ok: true,
          data: data ?? { updated: true },
          externalResultId: issueKeyArg.trim(),
          summary: `Updated Jira issue ${issueKeyArg.trim()}.`,
        };
      }

      default:
        return yield* driverError(
          "unsupported_operation",
          `Jira driver does not support operation ${ctx.operation}.`,
        );
    }
  }),

  verifyInbound: Effect.fn("jira.verifyInbound")(function* (input) {
    const secret =
      (yield* input.credentials.get("webhook-secret")) ??
      (yield* input.credentials.get("webhookSecret"));
    if (secret === null || secret.length === 0) {
      return { verified: false, errorCode: "webhook_secret_not_configured" };
    }
    const secretHeader = headerValue(input.request.headers, "x-jira-webhook-secret");
    if (secretHeader !== null && secretHeader.length > 0) {
      return timingSafeStringEqual(secretHeader, secret)
        ? { verified: true }
        : { verified: false, errorCode: "invalid_signature" };
    }
    const signature = headerValue(input.request.headers, "x-hub-signature");
    if (signature === null || signature.length === 0) {
      return { verified: false, errorCode: "missing_signature" };
    }
    const trimmed = signature.trim();
    const hex = trimmed.toLowerCase().startsWith("sha256=") ? trimmed.slice(7) : trimmed;
    if (!/^[0-9a-fA-F]{64}$/.test(hex)) {
      return { verified: false, errorCode: "invalid_signature" };
    }
    const expected = NodeCrypto.createHmac("sha256", secret).update(input.request.rawBody).digest();
    const provided = Buffer.from(hex, "hex");
    if (expected.length !== provided.length || !NodeCrypto.timingSafeEqual(expected, provided)) {
      return { verified: false, errorCode: "invalid_signature" };
    }
    return { verified: true };
  }),

  normalizeInbound: (input) =>
    Effect.sync(() => {
      const request = input.request;
      const payload = asRecord(parseJson(request.rawBodyText));
      if (payload === null) return null;

      const webhookEvent = asString(payload.webhookEvent);
      const issue = asRecord(payload.issue);
      const fields = asRecord(issue?.fields);
      const issueKey = asString(issue?.key);
      const issueId = asString(issue?.id);
      const project = asRecord(fields?.project);
      const projectKey =
        asString(project?.key) ?? (issueKey === null ? null : (issueKey.split("-")[0] ?? null));
      const comment = asRecord(payload.comment);
      const commentId =
        asString(comment?.id) ?? (asNumber(comment?.id) === null ? null : String(comment?.id));
      const user = asRecord(payload.user);
      const commentAuthor = asRecord(comment?.author);
      const timestampMs = asNumber(payload.timestamp);
      const timestamp =
        timestampMs === null
          ? DateTime.formatIso(DateTime.nowUnsafe())
          : DateTime.formatIso(DateTime.makeUnsafe(timestampMs));
      const deliveryId =
        headerValue(request.headers, "x-atlassian-webhook-identifier") ??
        headerValue(request.headers, "x-jira-webhook-id");
      const externalEventId =
        deliveryId ??
        [
          webhookEvent ?? "jira",
          issueKey ?? "",
          commentId ?? "",
          timestampMs === null ? "" : String(timestampMs),
        ]
          .filter((part) => part.length > 0)
          .join(":");

      const summary = asString(fields?.summary);
      const descriptionText = extractAtlassianText(fields?.description);
      const commentText = extractAtlassianText(comment?.body);
      const text =
        commentText.length > 0
          ? commentText
          : [summary ?? "", descriptionText].filter((part) => part.length > 0).join("\n\n");

      const actorId = asString(user?.accountId) ?? asString(commentAuthor?.accountId);
      const actorName = asString(user?.displayName) ?? asString(commentAuthor?.displayName);
      const actorType = asString(user?.accountType)?.toLowerCase();
      const botAccountId = firstString(input.config.botAccountId);
      const isSelfEvent =
        actorType === "app" ||
        actorType === "bot" ||
        (actorId !== null && botAccountId !== null && actorId === botAccountId);

      return {
        externalEventId,
        externalAccountId: projectKey,
        externalChannelId: projectKey ?? issueKey,
        externalThreadId: issueKey,
        senderId: actorId,
        senderName: actorName,
        isSelfEvent,
        eventType: webhookEvent ?? "jira:unknown",
        text,
        timestamp,
        metadata: {
          webhookEvent,
          issueKey,
          issueId,
          projectKey,
          commentId,
          actorId,
          actorName,
          actorType,
          timestamp: timestampMs,
        },
      };
    }),
};
