// oxlint-disable-next-line effecttsgo/node-builtin-import -- HMAC verification uses Node's crypto module.
import * as NodeCrypto from "node:crypto";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";

import {
  BotDriverError,
  type BotConnectorDriver,
  type DriverHttpClient,
  type DriverHttpMethod,
  type DriverHttpResponse,
  type DriverOperationDescriptor,
} from "./types.ts";

const GITHUB_DEFAULT_API_BASE = "https://api.github.com";
const GITHUB_API_VERSION = "2022-11-28";
const GITHUB_USER_AGENT = "puku-bot-connector";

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

const REPO_NAME_PATTERN = /^[A-Za-z0-9_.-]+$/;
const REPO_PATTERN = /^[A-Za-z0-9_.-]+\/(?:[A-Za-z0-9_.-]+|\*)$/;

const normalizeRepo = (value: string): string | null => {
  const trimmed = value.trim().replace(/^\/+|\/+$/g, "");
  const parts = trimmed.split("/");
  if (parts.length !== 2) return null;
  const owner = parts[0];
  const name = parts[1];
  if (owner === undefined || name === undefined) return null;
  if (!REPO_NAME_PATTERN.test(owner) || !REPO_NAME_PATTERN.test(name)) return null;
  return `${owner}/${name}`;
};

const normalizeDestination = (value: string): string =>
  value
    .trim()
    .replace(/^https?:\/\/(?:www\.)?github\.com\//i, "")
    .replace(/^github\.com\//i, "")
    .replace(/^\/+|\/+$/g, "")
    .toLowerCase();

const repoPatternMatches = (pattern: string, repoLower: string): boolean => {
  if (pattern === "*") return true;
  if (pattern.endsWith("/*")) {
    const prefix = pattern.slice(0, -1);
    return repoLower.startsWith(prefix);
  }
  return pattern === repoLower;
};

const repoAllowedError = (
  config: Readonly<Record<string, unknown>>,
  allowedDestinations: ReadonlyArray<string>,
  repo: string,
): BotDriverError | null => {
  const lower = repo.toLowerCase();
  const owner = lower.split("/")[0] ?? "";
  const configuredOwner = asString(config.owner)?.toLowerCase();
  if (configuredOwner !== undefined && configuredOwner !== owner) {
    return driverError(
      "destination_not_allowed",
      `Repository ${repo} is outside the configured GitHub owner ${configuredOwner}.`,
    );
  }
  const configuredRepos = configStringList(config, "allowedRepositories").map((entry) =>
    entry.toLowerCase(),
  );
  if (
    configuredRepos.length > 0 &&
    !configuredRepos.some((pattern) => repoPatternMatches(pattern, lower))
  ) {
    return driverError(
      "destination_not_allowed",
      `Repository ${repo} is not in the connection's allowed repositories.`,
    );
  }
  const destinations = allowedDestinations.map(normalizeDestination);
  if (
    destinations.length > 0 &&
    !destinations.some((pattern) => repoPatternMatches(pattern, lower))
  ) {
    return driverError(
      "destination_not_allowed",
      `Repository ${repo} is not in the connection's allowed destinations.`,
    );
  }
  return null;
};

const mapGithubHttpError = (response: DriverHttpResponse): BotDriverError => {
  const status = response.status;
  const body = asRecord(parseJson(response.bodyText));
  const detail = asString(body?.message);
  const remaining = headerValue(response.headers, "x-ratelimit-remaining");
  const rateLimited = status === 429 || (status === 403 && remaining === "0");
  const code =
    status === 401
      ? "unauthorized"
      : rateLimited
        ? "rate_limited"
        : status === 403
          ? "forbidden"
          : status === 404
            ? "not_found"
            : status === 409
              ? "conflict"
              : status === 422
                ? "validation_failed"
                : "http_error";
  const message =
    detail === null
      ? `GitHub API returned HTTP ${status}.`
      : `GitHub API returned HTTP ${status}: ${detail}`;
  return driverError(code, message, {
    retryable: rateLimited || status >= 500,
    statusCode: status,
  });
};

const githubHeaders = (token: string, hasBody: boolean): Record<string, string> => ({
  Authorization: `Bearer ${token}`,
  Accept: "application/vnd.github+json",
  "X-GitHub-Api-Version": GITHUB_API_VERSION,
  "User-Agent": GITHUB_USER_AGENT,
  ...(hasBody ? { "Content-Type": "application/json" } : {}),
});

const githubRequest = Effect.fn("github.request")(function* (
  http: DriverHttpClient,
  token: string,
  apiBaseUrl: string,
  method: DriverHttpMethod,
  path: string,
  body?: unknown,
) {
  const response = yield* http.request({
    method,
    url: `${apiBaseUrl}${path}`,
    headers: githubHeaders(token, body !== undefined),
    ...(body === undefined ? {} : { body: stringifyJson(body) }),
  });
  if (response.status < 200 || response.status >= 300) {
    return yield* mapGithubHttpError(response);
  }
  return parseJson(response.bodyText);
});

const apiBaseUrlOf = (config: Readonly<Record<string, unknown>>): string => {
  const configured = asString(config.apiBaseUrl);
  return configured === null ? GITHUB_DEFAULT_API_BASE : configured.replace(/\/+$/, "");
};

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

const repoProperty = {
  type: "string",
  description: "Repository as owner/name. Defaults to the configured default repository.",
};
const issueNumberProperty = {
  type: "integer",
  minimum: 1,
  description: "Issue or pull request number.",
};
const stateProperty = {
  type: "string",
  enum: ["open", "closed", "all"],
  description: "Filter by state (default open).",
};
const perPageProperty = {
  type: "integer",
  minimum: 1,
  maximum: 100,
  description: "Results per page.",
};
const pageProperty = { type: "integer", minimum: 1, description: "Page number." };

const githubOperations: ReadonlyArray<DriverOperationDescriptor> = [
  operation(
    "github.list_issues",
    "List issues",
    "List issues in an allowed GitHub repository.",
    true,
    {
      repo: repoProperty,
      state: stateProperty,
      labels: { type: "string" },
      perPage: perPageProperty,
      page: pageProperty,
    },
  ),
  operation(
    "github.get_issue",
    "Get issue",
    "Read one issue from an allowed GitHub repository.",
    true,
    { repo: repoProperty, issueNumber: issueNumberProperty },
    ["issueNumber"],
  ),
  operation(
    "github.create_issue",
    "Create issue",
    "Create an issue in an allowed GitHub repository.",
    false,
    {
      repo: repoProperty,
      title: { type: "string" },
      body: { type: "string" },
      labels: { type: "array", items: { type: "string" } },
      assignees: { type: "array", items: { type: "string" } },
    },
    ["title"],
  ),
  operation(
    "github.comment_issue",
    "Comment on issue",
    "Add a comment to an issue or pull request in an allowed repository.",
    false,
    {
      repo: repoProperty,
      issueNumber: issueNumberProperty,
      body: { type: "string" },
    },
    ["issueNumber", "body"],
  ),
  operation(
    "github.list_pull_requests",
    "List pull requests",
    "List pull requests in an allowed GitHub repository.",
    true,
    { repo: repoProperty, state: stateProperty, perPage: perPageProperty, page: pageProperty },
  ),
  operation(
    "github.list_repositories",
    "List repositories",
    "List repositories visible to the GitHub token.",
    true,
    { perPage: perPageProperty, page: pageProperty },
  ),
  operation(
    "github.create_pull_request",
    "Create pull request",
    "Open a pull request in an allowed GitHub repository.",
    false,
    {
      repo: repoProperty,
      title: { type: "string" },
      head: { type: "string" },
      base: { type: "string" },
      body: { type: "string" },
      draft: { type: "boolean" },
    },
    ["title", "head", "base"],
  ),
  operation(
    "github.search_issues",
    "Search issues",
    "Search GitHub issues and pull requests.",
    true,
    { query: { type: "string" }, repo: repoProperty, perPage: perPageProperty, page: pageProperty },
    ["query"],
  ),
];

const githubAliasOperations: ReadonlyArray<DriverOperationDescriptor> = [
  operation(
    "repositories.read",
    "Read repositories",
    "Alias for github.list_repositories.",
    true,
    {},
  ),
  operation(
    "issues.read",
    "Read issues",
    "Alias for github.list_issues or github.get_issue.",
    true,
    {},
  ),
  operation(
    "issues.write",
    "Write issues",
    "Alias for github.create_issue or github.comment_issue.",
    false,
    {},
  ),
  operation(
    "pull-requests.read",
    "Read pull requests",
    "Alias for github.list_pull_requests.",
    true,
    {},
  ),
  operation(
    "pull-requests.write",
    "Write pull request",
    "Alias for github.create_pull_request.",
    false,
    {},
  ),
  operation("search", "Search", "Alias for github.search_issues.", true, {}),
];

const GITHUB_ALIASES: Readonly<Record<string, string>> = {
  "repositories.read": "github.list_repositories",
  "issues.read": "github.read_issue_alias",
  "issues.write": "github.write_issue_alias",
  "pull-requests.read": "github.list_pull_requests",
  "pull-requests.write": "github.create_pull_request",
  search: "github.search_issues",
};

const issueNumberFrom = (args: Readonly<Record<string, unknown>>): number | null => {
  const raw =
    asNumber(args.issueNumber) ??
    asNumber(args.issue_number) ??
    asNumber(args.number) ??
    asNumber(args.pullNumber) ??
    asNumber(args.pull_number);
  if (raw === null) return null;
  const value = Math.floor(raw);
  return value >= 1 ? value : null;
};

const repoFrom = (
  config: Readonly<Record<string, unknown>>,
  args: Readonly<Record<string, unknown>>,
): { readonly repo: string | null; readonly error?: BotDriverError } => {
  const raw =
    firstString(args.repo, args.repository, args.repoFullName, args.repo_full_name) ??
    asString(config.defaultRepository);
  if (raw === null) {
    return {
      repo: null,
      error: driverError(
        "invalid_arguments",
        "repo is required when the connection has no defaultRepository configured.",
      ),
    };
  }
  const normalized = normalizeRepo(raw);
  if (normalized === null) {
    return { repo: null, error: driverError("invalid_arguments", `Invalid repository ${raw}.`) };
  }
  return { repo: normalized };
};

const listQuery = (
  args: Readonly<Record<string, unknown>>,
  extra: Readonly<Record<string, string>> = {},
): string => {
  const query = new URLSearchParams(extra);
  const rawPerPage = asNumber(args.perPage) ?? asNumber(args.per_page);
  const perPage = rawPerPage === null ? 30 : Math.max(1, Math.min(100, Math.floor(rawPerPage)));
  const rawPage = asNumber(args.page);
  const page = rawPage === null ? 1 : Math.max(1, Math.floor(rawPage));
  query.set("per_page", String(perPage));
  query.set("page", String(page));
  return query.toString();
};

const stateFrom = (args: Readonly<Record<string, unknown>>): "open" | "closed" | "all" => {
  const raw = firstString(args.state);
  return raw === "closed" || raw === "all" ? raw : "open";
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

const extractGithubText = (payload: Record<string, unknown>): string => {
  const comment = asRecord(payload.comment);
  const commentBody = asString(comment?.body);
  if (commentBody !== null) return commentBody;

  const issue = asRecord(payload.issue);
  if (issue !== null) {
    const title = asString(issue.title) ?? "";
    const body = asString(issue.body) ?? "";
    return [title, body].filter((part) => part.length > 0).join("\n\n");
  }

  const pullRequest = asRecord(payload.pull_request);
  if (pullRequest !== null) {
    const title = asString(pullRequest.title) ?? "";
    const body = asString(pullRequest.body) ?? "";
    return [title, body].filter((part) => part.length > 0).join("\n\n");
  }

  const headCommit = asRecord(payload.head_commit);
  const commitMessage = asString(headCommit?.message);
  if (commitMessage !== null) return commitMessage;

  const release = asRecord(payload.release);
  if (release !== null) {
    const name = asString(release.name) ?? "";
    const body = asString(release.body) ?? "";
    return [name, body].filter((part) => part.length > 0).join("\n\n");
  }

  const discussion = asRecord(payload.discussion);
  if (discussion !== null) {
    const title = asString(discussion.title) ?? "";
    const body = asString(discussion.body) ?? "";
    return [title, body].filter((part) => part.length > 0).join("\n\n");
  }

  return "";
};

const eventTimestamp = (...values: ReadonlyArray<unknown>): string => {
  for (const value of values) {
    if (typeof value !== "string" || value.length === 0) continue;
    const millis = Date.parse(value);
    if (!Number.isNaN(millis)) return DateTime.formatIso(DateTime.makeUnsafe(millis));
  }
  return DateTime.formatIso(DateTime.nowUnsafe());
};

const validateGithubConfig = Effect.fn("github.validateConfig")(function* (
  config: Readonly<Record<string, unknown>>,
) {
  const normalized: Record<string, unknown> = {};

  const owner = config.owner;
  if (owner !== undefined && owner !== null) {
    if (typeof owner !== "string" || !REPO_NAME_PATTERN.test(owner.trim())) {
      return yield* driverError("invalid_config", "owner must be a GitHub owner login.");
    }
    normalized.owner = owner.trim();
  }

  const rawRepos = config.allowedRepositories;
  if (rawRepos === undefined) {
    normalized.allowedRepositories = [];
  } else {
    if (
      !Array.isArray(rawRepos) ||
      rawRepos.some((entry) => typeof entry !== "string" || !REPO_PATTERN.test(entry.trim()))
    ) {
      return yield* driverError(
        "invalid_config",
        "allowedRepositories must be an array of owner/name repositories.",
      );
    }
    normalized.allowedRepositories = rawRepos.map((entry) => (entry as string).trim());
  }

  const defaultRepository = config.defaultRepository;
  if (defaultRepository !== undefined && defaultRepository !== null) {
    if (
      typeof defaultRepository !== "string" ||
      !REPO_PATTERN.test(defaultRepository.trim()) ||
      defaultRepository.trim().endsWith("/*")
    ) {
      return yield* driverError("invalid_config", "defaultRepository must be owner/name.");
    }
    normalized.defaultRepository = defaultRepository.trim();
  }

  const apiBaseUrl = config.apiBaseUrl;
  if (apiBaseUrl !== undefined && apiBaseUrl !== null) {
    if (typeof apiBaseUrl !== "string" || apiBaseUrl.trim().length === 0) {
      return yield* driverError("invalid_config", "apiBaseUrl must be a URL.");
    }
    const parsed = parseUrlOrNull(apiBaseUrl.trim());
    if (parsed === null) {
      return yield* driverError("invalid_config", "apiBaseUrl must be a valid URL.");
    }
    if (parsed.protocol !== "https:" || parsed.username !== "" || parsed.password !== "") {
      return yield* driverError(
        "invalid_config",
        "apiBaseUrl must be an https URL without credentials.",
      );
    }
    normalized.apiBaseUrl = apiBaseUrl.trim().replace(/\/+$/, "");
  }

  const botLogin = config.botLogin;
  if (botLogin !== undefined && botLogin !== null) {
    if (typeof botLogin !== "string" || botLogin.trim().length === 0) {
      return yield* driverError("invalid_config", "botLogin must be a non-empty string.");
    }
    normalized.botLogin = botLogin.trim();
  }

  return normalized;
});

export const githubDriver: BotConnectorDriver = {
  id: "github",
  kind: "app",
  capabilities: {
    supportsInbound: true,
    supportsOutbound: true,
    supportsToolDiscovery: true,
    supportsOAuth: true,
  },
  validateConfig: validateGithubConfig,

  test: Effect.fn("github.test")(function* (input) {
    const token = yield* input.credentials.require("token");
    const response = yield* input.http.request({
      method: "GET",
      url: `${apiBaseUrlOf(input.config)}/user`,
      headers: githubHeaders(token, false),
    });
    if (response.status === 401 || response.status === 403) {
      return {
        ok: false,
        errorCode: "unauthorized",
        message: "GitHub rejected the access token.",
      };
    }
    if (response.status < 200 || response.status >= 300) {
      return {
        ok: false,
        errorCode: response.status === 429 ? "rate_limited" : "http_error",
        message: `GitHub API returned HTTP ${response.status}.`,
      };
    }
    const body = asRecord(parseJson(response.bodyText));
    if (body === null) {
      return {
        ok: false,
        errorCode: "invalid_response",
        message: "GitHub returned an invalid user response.",
      };
    }
    const login = asString(body.login);
    const name = asString(body.name);
    const id = asNumber(body.id);
    const label = name ?? login ?? (id === null ? undefined : String(id));
    return {
      ok: true,
      ...(label === undefined ? {} : { accountLabel: label }),
      ...(id === null ? {} : { externalAccountId: String(Math.floor(id)) }),
    };
  }),

  listOperations: () => Effect.succeed([...githubOperations, ...githubAliasOperations]),

  invoke: Effect.fn("github.invoke")(function* (ctx) {
    let canonical = GITHUB_ALIASES[ctx.operation] ?? ctx.operation;
    const args = ctx.arguments;
    const issueNumber = issueNumberFrom(args);
    if (canonical === "github.read_issue_alias") {
      canonical = issueNumber !== null ? "github.get_issue" : "github.list_issues";
    } else if (canonical === "github.write_issue_alias") {
      canonical =
        issueNumber !== null && firstString(args.body, args.comment) !== null
          ? "github.comment_issue"
          : "github.create_issue";
    }

    switch (canonical) {
      case "github.list_issues":
      case "github.get_issue":
      case "github.create_issue":
      case "github.comment_issue":
      case "github.list_pull_requests":
      case "github.create_pull_request": {
        const token = yield* ctx.credentials.require("token");
        const baseUrl = apiBaseUrlOf(ctx.config);
        const { repo, error } = repoFrom(ctx.config, args);
        if (error !== undefined) return yield* error;
        if (repo === null) {
          return yield* driverError("invalid_arguments", "repo is required.");
        }
        const denied = repoAllowedError(ctx.config, ctx.allowedDestinations, repo);
        if (denied !== null) return yield* denied;

        if (canonical === "github.list_issues") {
          const query = new URLSearchParams({ state: stateFrom(args) });
          const labels = stringListFrom(args.labels);
          if (labels.length > 0) query.set("labels", labels.join(","));
          const extra: Record<string, string> = {};
          query.forEach((value, key) => {
            extra[key] = value;
          });
          const data = yield* githubRequest(
            ctx.http,
            token,
            baseUrl,
            "GET",
            `/repos/${repo}/issues?${listQuery(args, extra)}`,
          );
          return { ok: true, data };
        }

        if (canonical === "github.get_issue") {
          if (issueNumber === null) {
            return yield* driverError(
              "invalid_arguments",
              "issueNumber must be a positive integer.",
            );
          }
          const data = yield* githubRequest(
            ctx.http,
            token,
            baseUrl,
            "GET",
            `/repos/${repo}/issues/${issueNumber}`,
          );
          return { ok: true, data };
        }

        if (canonical === "github.create_issue") {
          const title = firstString(args.title);
          if (title === null) return yield* driverError("invalid_arguments", "title is required.");
          const body = firstString(args.body, args.description);
          const labels = stringListFrom(args.labels);
          const assignees = stringListFrom(args.assignees);
          const payload: Record<string, unknown> = {
            title,
            ...(body === null ? {} : { body }),
            ...(labels.length === 0 ? {} : { labels }),
            ...(assignees.length === 0 ? {} : { assignees }),
          };
          const data = yield* githubRequest(
            ctx.http,
            token,
            baseUrl,
            "POST",
            `/repos/${repo}/issues`,
            payload,
          );
          const created = asRecord(data);
          const createdNumber = asNumber(created?.number);
          return {
            ok: true,
            data,
            ...(createdNumber === null
              ? {}
              : { externalResultId: String(Math.floor(createdNumber)) }),
            summary: `Created issue${createdNumber === null ? "" : ` #${Math.floor(createdNumber)}`} in ${repo}.`,
          };
        }

        if (canonical === "github.comment_issue") {
          if (issueNumber === null) {
            return yield* driverError(
              "invalid_arguments",
              "issueNumber must be a positive integer.",
            );
          }
          const body = firstString(args.body, args.comment, args.text);
          if (body === null) return yield* driverError("invalid_arguments", "body is required.");
          const data = yield* githubRequest(
            ctx.http,
            token,
            baseUrl,
            "POST",
            `/repos/${repo}/issues/${issueNumber}/comments`,
            { body },
          );
          const created = asRecord(data);
          const commentId = asNumber(created?.id);
          return {
            ok: true,
            data,
            ...(commentId === null ? {} : { externalResultId: String(Math.floor(commentId)) }),
            summary: `Commented on ${repo}#${issueNumber}.`,
          };
        }

        if (canonical === "github.list_pull_requests") {
          const query = new URLSearchParams({ state: stateFrom(args) });
          const extra: Record<string, string> = {};
          query.forEach((value, key) => {
            extra[key] = value;
          });
          const head = firstString(args.head);
          if (head !== null) extra.head = head;
          const data = yield* githubRequest(
            ctx.http,
            token,
            baseUrl,
            "GET",
            `/repos/${repo}/pulls?${listQuery(args, extra)}`,
          );
          return { ok: true, data };
        }

        // github.create_pull_request
        const title = firstString(args.title);
        const head = firstString(args.head);
        const base = firstString(args.base);
        if (title === null) return yield* driverError("invalid_arguments", "title is required.");
        if (head === null) return yield* driverError("invalid_arguments", "head is required.");
        if (base === null) return yield* driverError("invalid_arguments", "base is required.");
        const body = firstString(args.body, args.description);
        const draft = args.draft === true;
        const payload: Record<string, unknown> = {
          title,
          head,
          base,
          ...(body === null ? {} : { body }),
          ...(draft ? { draft: true } : {}),
        };
        const data = yield* githubRequest(
          ctx.http,
          token,
          baseUrl,
          "POST",
          `/repos/${repo}/pulls`,
          payload,
        );
        const created = asRecord(data);
        const prNumber = asNumber(created?.number);
        return {
          ok: true,
          data,
          ...(prNumber === null ? {} : { externalResultId: String(Math.floor(prNumber)) }),
          summary: `Opened pull request${prNumber === null ? "" : ` #${Math.floor(prNumber)}`} in ${repo}.`,
        };
      }

      case "github.list_repositories": {
        const token = yield* ctx.credentials.require("token");
        const data = yield* githubRequest(
          ctx.http,
          token,
          apiBaseUrlOf(ctx.config),
          "GET",
          `/user/repos?${listQuery(args, { sort: "updated" })}`,
        );
        return { ok: true, data };
      }

      case "github.search_issues": {
        const token = yield* ctx.credentials.require("token");
        const queryText = firstString(args.query, args.q);
        if (queryText === null)
          return yield* driverError("invalid_arguments", "query is required.");
        const baseUrl = apiBaseUrlOf(ctx.config);
        const explicitRepoRaw = firstString(args.repo, args.repository);
        let searchQuery = queryText;
        if (explicitRepoRaw !== null) {
          const repo = normalizeRepo(explicitRepoRaw);
          if (repo === null) {
            return yield* driverError(
              "invalid_arguments",
              `Invalid repository ${explicitRepoRaw}.`,
            );
          }
          const denied = repoAllowedError(ctx.config, ctx.allowedDestinations, repo);
          if (denied !== null) return yield* denied;
          searchQuery = `(${queryText}) repo:${repo}`;
        } else {
          const configured = configStringList(ctx.config, "allowedRepositories");
          const destinations = ctx.allowedDestinations.map(normalizeDestination);
          const exact = [
            ...configured.filter((entry) => !entry.endsWith("/*")),
            ...destinations.filter((entry) => entry !== "*" && !entry.endsWith("/*")),
          ];
          const owners = [
            ...configured
              .filter((entry) => entry.endsWith("/*"))
              .map((entry) => entry.slice(0, -2)),
            ...destinations
              .filter((entry) => entry.endsWith("/*"))
              .map((entry) => entry.slice(0, -2)),
          ];
          const qualifiers = [...new Set(exact)].map((repo) => `repo:${repo}`);
          if (qualifiers.length > 0) {
            searchQuery = `(${searchQuery}) (${qualifiers.join(" OR ")})`;
          } else if (owners.length > 0) {
            searchQuery = `(${searchQuery}) (${owners.map((owner) => `user:${owner}`).join(" OR ")})`;
          }
        }
        const data = yield* githubRequest(
          ctx.http,
          token,
          baseUrl,
          "GET",
          `/search/issues?q=${encodeURIComponent(searchQuery)}&${listQuery(args)}`,
        );
        return { ok: true, data };
      }

      default:
        return yield* driverError(
          "unsupported_operation",
          `GitHub driver does not support operation ${ctx.operation}.`,
        );
    }
  }),

  verifyInbound: Effect.fn("github.verifyInbound")(function* (input) {
    const secret =
      (yield* input.credentials.get("webhook-secret")) ??
      (yield* input.credentials.get("webhookSecret"));
    if (secret === null || secret.length === 0) {
      return { verified: false, errorCode: "webhook_secret_not_configured" };
    }
    const signature = headerValue(input.request.headers, "x-hub-signature-256");
    if (signature === null || signature.length === 0) {
      return { verified: false, errorCode: "missing_signature" };
    }
    const match = /^sha256=([0-9a-fA-F]{64})$/.exec(signature.trim());
    if (match === null) {
      return { verified: false, errorCode: "invalid_signature" };
    }
    const expected = NodeCrypto.createHmac("sha256", secret).update(input.request.rawBody).digest();
    const provided = Buffer.from(match[1]!, "hex");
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

      const eventHeader = headerValue(request.headers, "x-github-event");
      const deliveryId = headerValue(request.headers, "x-github-delivery");
      const repository = asRecord(payload.repository);
      const repoFullName = asString(repository?.full_name);
      const action = asString(payload.action);
      const issue = asRecord(payload.issue);
      const pullRequest = asRecord(payload.pull_request);
      const comment = asRecord(payload.comment);
      const sender = asRecord(payload.sender);
      const senderId = asNumber(sender?.id);
      const senderLogin = asString(sender?.login);
      const senderType = asString(sender?.type);

      const eventType =
        eventHeader ??
        (issue !== null
          ? "issues"
          : pullRequest !== null
            ? "pull_request"
            : comment !== null
              ? "issue_comment"
              : "unknown");

      const issueNumber =
        asNumber(issue?.number) ??
        asNumber(pullRequest?.number) ??
        asNumber(asRecord(comment?.issue)?.number);
      const commentId = asNumber(comment?.id);

      const externalEventId =
        deliveryId ??
        [
          eventType,
          action ?? "",
          repoFullName ?? "",
          issueNumber?.toString() ?? commentId?.toString() ?? "",
        ]
          .filter((part) => part.length > 0)
          .join(":");

      const botLogin = firstString(input.config.botLogin, input.config.botUsername);
      const isSelfEvent =
        senderType === "Bot" ||
        (senderLogin !== null &&
          botLogin !== null &&
          senderLogin.toLowerCase() === botLogin.toLowerCase());

      const text = extractGithubText(payload);
      const timestamp = eventTimestamp(
        comment?.updated_at,
        comment?.created_at,
        issue?.updated_at,
        issue?.created_at,
        pullRequest?.updated_at,
        pullRequest?.created_at,
        repository?.pushed_at,
        repository?.updated_at,
      );

      return {
        externalEventId,
        externalAccountId: repoFullName,
        externalChannelId: repoFullName,
        externalThreadId: issueNumber === null ? null : String(Math.floor(issueNumber)),
        senderId: senderId === null ? null : String(Math.floor(senderId)),
        senderName: senderLogin,
        isSelfEvent,
        eventType,
        text,
        timestamp,
        metadata: {
          deliveryId,
          event: eventHeader,
          action,
          repository: repoFullName,
          issueNumber: issueNumber === null ? null : Math.floor(issueNumber),
          commentId: commentId === null ? null : Math.floor(commentId),
          senderLogin,
          senderType,
          ref: asString(payload.ref),
        },
      };
    }),
};
