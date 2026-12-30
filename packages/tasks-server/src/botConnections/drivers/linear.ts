// oxlint-disable-next-line effecttsgo/node-builtin-import -- HMAC verification uses Node's crypto module.
import * as NodeCrypto from "node:crypto";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";

import {
  BotDriverError,
  type BotConnectorDriver,
  type DriverHttpClient,
  type DriverHttpResponse,
  type DriverOperationDescriptor,
} from "./types.ts";

const LINEAR_DEFAULT_API_URL = "https://api.linear.app/graphql";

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

const stringListFrom = (value: unknown): Array<string> =>
  Array.isArray(value)
    ? value.filter((entry): entry is string => typeof entry === "string" && entry.length > 0)
    : [];

const linearApiUrlOf = (config: Readonly<Record<string, unknown>>): string => {
  const configured = asString(config.apiBaseUrl);
  return configured === null ? LINEAR_DEFAULT_API_URL : configured;
};

const linearAuthorization = (token: string): string => {
  const trimmed = token.trim();
  if (trimmed.startsWith("Bearer ")) return trimmed;
  if (trimmed.startsWith("lin_oauth_")) return `Bearer ${trimmed}`;
  return trimmed;
};

const mapLinearHttpError = (response: DriverHttpResponse): BotDriverError => {
  const status = response.status;
  const code =
    status === 401
      ? "unauthorized"
      : status === 403
        ? "forbidden"
        : status === 404
          ? "not_found"
          : status === 429
            ? "rate_limited"
            : "http_error";
  const body = asRecord(parseJson(response.bodyText));
  const errors = Array.isArray(body?.errors) ? body.errors : [];
  const firstError = asRecord(errors[0]);
  const detail = asString(firstError?.message);
  const message =
    detail === null
      ? `Linear API returned HTTP ${status}.`
      : `Linear API returned HTTP ${status}: ${detail}`;
  return driverError(code, message, {
    retryable: status === 429 || status >= 500,
    statusCode: status,
  });
};

const linearGraphql = Effect.fn("linear.graphql")(function* (
  http: DriverHttpClient,
  token: string,
  apiBaseUrl: string,
  query: string,
  variables: Readonly<Record<string, unknown>> = {},
) {
  const response = yield* http.request({
    method: "POST",
    url: apiBaseUrl,
    headers: {
      Authorization: linearAuthorization(token),
      "Content-Type": "application/json",
    },
    body: stringifyJson({ query, variables }),
  });
  if (response.status < 200 || response.status >= 300) {
    return yield* mapLinearHttpError(response);
  }
  const body = asRecord(parseJson(response.bodyText));
  if (body === null) {
    return yield* driverError("invalid_response", "Linear returned an invalid JSON response.");
  }
  const errors = body.errors;
  if (Array.isArray(errors) && errors.length > 0) {
    const first = asRecord(errors[0]);
    const detail = asString(first?.message) ?? "Unknown GraphQL error.";
    return yield* driverError("linear_graphql_error", `Linear GraphQL error: ${detail}`);
  }
  return body.data ?? null;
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

const ISSUE_FIELDS = `
  id
  identifier
  title
  description
  url
  priority
  createdAt
  updatedAt
  state { id name }
  team { id key name }
  assignee { id name }
`;

const issueLookupProperty = {
  type: "string",
  description: "Issue id or identifier such as ENG-123.",
};

const linearOperations: ReadonlyArray<DriverOperationDescriptor> = [
  operation(
    "linear.search_issues",
    "Search issues",
    "Search Linear issues, optionally filtered by team or text.",
    true,
    {
      query: { type: "string", description: "Text to search in issue titles and descriptions." },
      teamId: { type: "string", description: "Linear team id." },
      first: { type: "integer", minimum: 1, maximum: 50 },
    },
  ),
  operation(
    "linear.get_issue",
    "Get issue",
    "Read a Linear issue by id or identifier.",
    true,
    { issueId: issueLookupProperty },
    ["issueId"],
  ),
  operation(
    "linear.create_issue",
    "Create issue",
    "Create a Linear issue in an allowed team.",
    false,
    {
      teamId: { type: "string", description: "Team id. Defaults to the configured default team." },
      title: { type: "string" },
      description: { type: "string" },
      priority: { type: "integer", minimum: 0, maximum: 4 },
      assigneeId: { type: "string" },
      projectId: { type: "string" },
      stateId: { type: "string" },
      labelIds: { type: "array", items: { type: "string" } },
    },
    ["title"],
  ),
  operation(
    "linear.update_issue",
    "Update issue",
    "Update fields on a Linear issue.",
    false,
    {
      issueId: issueLookupProperty,
      title: { type: "string" },
      description: { type: "string" },
      priority: { type: "integer", minimum: 0, maximum: 4 },
      assigneeId: { type: "string" },
      projectId: { type: "string" },
      stateId: { type: "string" },
      labelIds: { type: "array", items: { type: "string" } },
    },
    ["issueId"],
  ),
  operation(
    "linear.comment_issue",
    "Comment on issue",
    "Add a comment to a Linear issue.",
    false,
    { issueId: issueLookupProperty, body: { type: "string" } },
    ["issueId", "body"],
  ),
  operation(
    "linear.list_projects",
    "List projects",
    "List Linear projects visible to the connection.",
    true,
    { first: { type: "integer", minimum: 1, maximum: 50 } },
  ),
];

const linearAliasOperations: ReadonlyArray<DriverOperationDescriptor> = [
  operation(
    "issues.read",
    "Read issues",
    "Alias for linear.search_issues or linear.get_issue.",
    true,
    {},
  ),
  operation("issues.create", "Create issue", "Alias for linear.create_issue.", false, {}),
  operation("issues.update", "Update issue", "Alias for linear.update_issue.", false, {}),
  operation("comments.create", "Create comment", "Alias for linear.comment_issue.", false, {}),
  operation("projects.read", "Read projects", "Alias for linear.list_projects.", true, {}),
];

const LINEAR_ALIASES: Readonly<Record<string, string>> = {
  "issues.read": "linear.read_issue_alias",
  "issues.create": "linear.create_issue",
  "issues.update": "linear.update_issue",
  "comments.create": "linear.comment_issue",
  "projects.read": "linear.list_projects",
};

const issueLookupFrom = (args: Readonly<Record<string, unknown>>): string | null =>
  firstString(args.issueId, args.issue_id, args.id, args.identifier, args.issue);

type LinearTeam = { readonly id: string | null; readonly key: string | null };
type LinearIssueSummary = {
  readonly id: string | null;
  readonly identifier: string | null;
  readonly team: LinearTeam;
};

const teamOfIssue = (issue: Record<string, unknown> | null): LinearTeam => {
  const team = asRecord(issue?.team);
  return {
    id: asString(team?.id),
    key: asString(team?.key),
  };
};

const allowedTeams = (config: Readonly<Record<string, unknown>>): Array<string> =>
  configStringList(config, "teamIds");

const teamAllowedError = (
  config: Readonly<Record<string, unknown>>,
  allowedDestinations: ReadonlyArray<string>,
  teamId: string,
): BotDriverError | null => {
  const configured = allowedTeams(config);
  if (configured.length > 0 && !configured.includes(teamId)) {
    return driverError(
      "destination_not_allowed",
      `Team ${teamId} is not in the connection's allowed teams.`,
    );
  }
  const destinations = allowedDestinations.map((entry) => entry.trim().toLowerCase());
  if (
    destinations.length > 0 &&
    !destinations.includes("*") &&
    !destinations.includes(teamId.toLowerCase())
  ) {
    return driverError(
      "destination_not_allowed",
      `Team ${teamId} is not in the connection's allowed destinations.`,
    );
  }
  return null;
};

const issueAllowedError = (
  config: Readonly<Record<string, unknown>>,
  allowedDestinations: ReadonlyArray<string>,
  issue: LinearIssueSummary,
): BotDriverError | null => {
  const configured = allowedTeams(config);
  if (configured.length > 0 && (issue.team.id === null || !configured.includes(issue.team.id))) {
    return driverError(
      "destination_not_allowed",
      "The Linear issue is outside the connection's allowed teams.",
    );
  }
  const destinations = allowedDestinations.map((entry) => entry.trim().toLowerCase());
  if (destinations.length === 0 || destinations.includes("*")) return null;
  const candidates = [issue.team.id, issue.team.key, issue.identifier, issue.id]
    .filter((entry): entry is string => entry !== null)
    .map((entry) => entry.toLowerCase());
  if (!destinations.some((entry) => candidates.includes(entry))) {
    return driverError(
      "destination_not_allowed",
      "The Linear issue is not in the connection's allowed destinations.",
    );
  }
  return null;
};

const parseLinearIssue = (value: unknown): Record<string, unknown> | null => asRecord(value);

const inboundTimestamp = (webhookTimestamp: number | null, createdAt: string | null): string => {
  if (webhookTimestamp !== null && Number.isFinite(webhookTimestamp)) {
    return DateTime.formatIso(DateTime.makeUnsafe(webhookTimestamp));
  }
  if (createdAt !== null) {
    const millis = Date.parse(createdAt);
    if (!Number.isNaN(millis)) return DateTime.formatIso(DateTime.makeUnsafe(millis));
  }
  return DateTime.formatIso(DateTime.nowUnsafe());
};

const findLinearIssue = Effect.fn("linear.findIssue")(function* (
  ctx: {
    readonly http: DriverHttpClient;
    readonly credentials: {
      readonly require: (slot: string) => Effect.Effect<string, BotDriverError>;
    };
  },
  apiBaseUrl: string,
  id: string,
) {
  const token = yield* ctx.credentials.require("api-key");
  const data = yield* linearGraphql(
    ctx.http,
    token,
    apiBaseUrl,
    `query Issue($id: String!) { issue(id: $id) { ${ISSUE_FIELDS} } }`,
    { id },
  );
  const root = asRecord(data);
  const issue = parseLinearIssue(root?.issue);
  if (issue === null) {
    return yield* driverError("not_found", `Linear issue ${id} was not found.`);
  }
  return issue;
});

const validateLinearConfig = Effect.fn("linear.validateConfig")(function* (
  config: Readonly<Record<string, unknown>>,
) {
  const normalized: Record<string, unknown> = {};

  for (const key of ["workspaceId", "workspaceSlug", "defaultTeamId"] as const) {
    const value = config[key];
    if (value === undefined || value === null) continue;
    if (typeof value !== "string" || value.trim().length === 0) {
      return yield* driverError("invalid_config", `${key} must be a non-empty string.`);
    }
    normalized[key] = value.trim();
  }

  const rawTeams = config.teamIds;
  if (rawTeams === undefined) {
    normalized.teamIds = [];
  } else {
    if (
      !Array.isArray(rawTeams) ||
      rawTeams.some((entry) => typeof entry !== "string" || entry.trim().length === 0)
    ) {
      return yield* driverError("invalid_config", "teamIds must be an array of team ids.");
    }
    normalized.teamIds = rawTeams.map((entry) => (entry as string).trim());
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
    normalized.apiBaseUrl = apiBaseUrl.trim();
  }

  return normalized;
});

export const linearDriver: BotConnectorDriver = {
  id: "linear",
  kind: "app",
  capabilities: {
    supportsInbound: true,
    supportsOutbound: true,
    supportsToolDiscovery: true,
    supportsOAuth: true,
  },
  validateConfig: validateLinearConfig,

  test: Effect.fn("linear.test")(function* (input) {
    const token = yield* input.credentials.require("api-key");
    const response = yield* input.http.request({
      method: "POST",
      url: linearApiUrlOf(input.config),
      headers: {
        Authorization: linearAuthorization(token),
        "Content-Type": "application/json",
      },
      body: stringifyJson({ query: "{ viewer { id name email } }" }),
    });
    if (response.status === 401 || response.status === 403) {
      return {
        ok: false,
        errorCode: "unauthorized",
        message: "Linear rejected the API key.",
      };
    }
    if (response.status < 200 || response.status >= 300) {
      return {
        ok: false,
        errorCode: response.status === 429 ? "rate_limited" : "http_error",
        message: `Linear API returned HTTP ${response.status}.`,
      };
    }
    const body = asRecord(parseJson(response.bodyText));
    const errors = Array.isArray(body?.errors) ? body.errors : [];
    if (errors.length > 0) {
      const first = asRecord(errors[0]);
      return {
        ok: false,
        errorCode: "linear_graphql_error",
        message: asString(first?.message) ?? "Linear returned a GraphQL error.",
      };
    }
    const data = asRecord(body?.data);
    const viewer = asRecord(data?.viewer);
    if (viewer === null) {
      return {
        ok: false,
        errorCode: "invalid_response",
        message: "Linear returned an invalid viewer response.",
      };
    }
    const id = asString(viewer.id);
    const name = asString(viewer.name);
    const email = asString(viewer.email);
    const label = name ?? email ?? id ?? undefined;
    return {
      ok: true,
      ...(label === undefined ? {} : { accountLabel: label }),
      ...(id === null ? {} : { externalAccountId: id }),
    };
  }),

  listOperations: () => Effect.succeed([...linearOperations, ...linearAliasOperations]),

  invoke: Effect.fn("linear.invoke")(function* (ctx) {
    let canonical = LINEAR_ALIASES[ctx.operation] ?? ctx.operation;
    const args = ctx.arguments;
    const issueIdArg = issueLookupFrom(args);
    if (canonical === "linear.read_issue_alias") {
      canonical = issueIdArg !== null ? "linear.get_issue" : "linear.search_issues";
    }
    const apiBaseUrl = linearApiUrlOf(ctx.config);

    switch (canonical) {
      case "linear.search_issues": {
        const token = yield* ctx.credentials.require("api-key");
        const term = firstString(args.query, args.term, args.q);
        const configuredDefaultTeam = firstString(ctx.config.defaultTeamId);
        const requestedTeam = firstString(args.teamId, args.team_id) ?? configuredDefaultTeam;
        if (requestedTeam !== null) {
          const denied = teamAllowedError(ctx.config, ctx.allowedDestinations, requestedTeam);
          if (denied !== null) return yield* denied;
        }
        const rawFirst = asNumber(args.first) ?? asNumber(args.limit);
        const first = rawFirst === null ? 20 : Math.max(1, Math.min(50, Math.floor(rawFirst)));
        const configuredTeams = allowedTeams(ctx.config);
        const teamFilter =
          requestedTeam !== null
            ? { id: { eq: requestedTeam } }
            : configuredTeams.length > 0
              ? { id: { in: configuredTeams } }
              : null;
        const textFilter =
          term === null
            ? null
            : {
                or: [
                  { title: { containsIgnoreCase: term } },
                  { description: { containsIgnoreCase: term } },
                  { identifier: { eqIgnoreCase: term } },
                ],
              };
        const filterParts = [teamFilter, textFilter].filter((part) => part !== null);
        const filter =
          filterParts.length === 0
            ? undefined
            : filterParts.length === 1
              ? filterParts[0]
              : { and: filterParts };
        const data = yield* linearGraphql(
          ctx.http,
          token,
          apiBaseUrl,
          `query Issues($first: Int!, $filter: IssueFilter) {
              issues(first: $first, filter: $filter) {
                nodes { ${ISSUE_FIELDS} }
              }
            }`,
          { first, ...(filter === undefined ? {} : { filter }) },
        );
        const root = asRecord(data);
        const issues = asRecord(root?.issues);
        const nodes = Array.isArray(issues?.nodes) ? issues.nodes : [];
        const restrictByDestination =
          ctx.allowedDestinations.length > 0 && !ctx.allowedDestinations.includes("*");
        const filteredNodes = restrictByDestination
          ? nodes.filter((node) => {
              const issue = asRecord(node);
              if (issue === null) return false;
              const error = issueAllowedError(ctx.config, ctx.allowedDestinations, {
                id: asString(issue.id),
                identifier: asString(issue.identifier),
                team: teamOfIssue(issue),
              });
              return error === null;
            })
          : nodes;
        const filteredData =
          restrictByDestination && root !== null && issues !== null
            ? { ...root, issues: { ...issues, nodes: filteredNodes } }
            : data;
        return { ok: true, data: filteredData };
      }

      case "linear.get_issue": {
        if (issueIdArg === null) {
          return yield* driverError("invalid_arguments", "issueId is required.");
        }
        const issue = yield* findLinearIssue(ctx, apiBaseUrl, issueIdArg);
        const denied = issueAllowedError(ctx.config, ctx.allowedDestinations, {
          id: asString(issue.id),
          identifier: asString(issue.identifier),
          team: teamOfIssue(issue),
        });
        if (denied !== null) return yield* denied;
        return { ok: true, data: issue };
      }

      case "linear.create_issue": {
        const token = yield* ctx.credentials.require("api-key");
        const teamId =
          firstString(args.teamId, args.team_id) ?? firstString(ctx.config.defaultTeamId);
        if (teamId === null) {
          return yield* driverError(
            "invalid_arguments",
            "teamId is required when the connection has no defaultTeamId configured.",
          );
        }
        const denied = teamAllowedError(ctx.config, ctx.allowedDestinations, teamId);
        if (denied !== null) return yield* denied;
        const title = firstString(args.title);
        if (title === null) return yield* driverError("invalid_arguments", "title is required.");
        const description = firstString(args.description, args.body);
        const priority = asNumber(args.priority);
        const input: Record<string, unknown> = {
          teamId,
          title,
          ...(description === null ? {} : { description }),
          ...(priority === null ? {} : { priority: Math.floor(priority) }),
        };
        for (const [argKey, inputKey] of [
          ["assigneeId", "assigneeId"],
          ["projectId", "projectId"],
          ["stateId", "stateId"],
        ] as const) {
          const value = firstString(args[argKey]);
          if (value !== null) input[inputKey] = value;
        }
        const labelIds = stringListFrom(args.labelIds ?? args.label_ids);
        if (labelIds.length > 0) input.labelIds = labelIds;
        const data = yield* linearGraphql(
          ctx.http,
          token,
          apiBaseUrl,
          `mutation IssueCreate($input: IssueCreateInput!) {
              issueCreate(input: $input) {
                success
                issue { ${ISSUE_FIELDS} }
              }
            }`,
          { input },
        );
        const root = asRecord(data);
        const payload = asRecord(root?.issueCreate);
        if (payload?.success === false) {
          return yield* driverError("linear_mutation_failed", "Linear did not create the issue.");
        }
        const issue = asRecord(payload?.issue);
        const id = asString(issue?.id);
        const identifier = asString(issue?.identifier);
        return {
          ok: true,
          data,
          ...(id === null ? {} : { externalResultId: id }),
          summary: `Created Linear issue${identifier === null ? "" : ` ${identifier}`}.`,
        };
      }

      case "linear.update_issue": {
        if (issueIdArg === null) {
          return yield* driverError("invalid_arguments", "issueId is required.");
        }
        const input: Record<string, unknown> = {};
        const title = firstString(args.title);
        if (title !== null) input.title = title;
        const description = firstString(args.description, args.body);
        if (description !== null) input.description = description;
        const priority = asNumber(args.priority);
        if (priority !== null) input.priority = Math.floor(priority);
        for (const argKey of ["assigneeId", "projectId", "stateId"] as const) {
          const value = firstString(args[argKey]);
          if (value !== null) input[argKey] = value;
        }
        const labelIds = stringListFrom(args.labelIds ?? args.label_ids);
        if (labelIds.length > 0) input.labelIds = labelIds;
        if (Object.keys(input).length === 0) {
          return yield* driverError(
            "invalid_arguments",
            "At least one field to update is required.",
          );
        }
        const token = yield* ctx.credentials.require("api-key");
        if (
          allowedTeams(ctx.config).length > 0 ||
          (ctx.allowedDestinations.length > 0 && !ctx.allowedDestinations.includes("*"))
        ) {
          const existing = yield* findLinearIssue(ctx, apiBaseUrl, issueIdArg);
          const denied = issueAllowedError(ctx.config, ctx.allowedDestinations, {
            id: asString(existing.id),
            identifier: asString(existing.identifier),
            team: teamOfIssue(existing),
          });
          if (denied !== null) return yield* denied;
        }
        const data = yield* linearGraphql(
          ctx.http,
          token,
          apiBaseUrl,
          `mutation IssueUpdate($id: String!, $input: IssueUpdateInput!) {
              issueUpdate(id: $id, input: $input) {
                success
                issue { ${ISSUE_FIELDS} }
              }
            }`,
          { id: issueIdArg, input },
        );
        const root = asRecord(data);
        const payload = asRecord(root?.issueUpdate);
        if (payload?.success === false) {
          return yield* driverError("linear_mutation_failed", "Linear did not update the issue.");
        }
        const issue = asRecord(payload?.issue);
        const id = asString(issue?.id);
        const identifier = asString(issue?.identifier);
        return {
          ok: true,
          data,
          ...(id === null ? {} : { externalResultId: id }),
          summary: `Updated Linear issue${identifier === null ? "" : ` ${identifier}`}.`,
        };
      }

      case "linear.comment_issue": {
        if (issueIdArg === null) {
          return yield* driverError("invalid_arguments", "issueId is required.");
        }
        const body = firstString(args.body, args.text, args.comment);
        if (body === null) return yield* driverError("invalid_arguments", "body is required.");
        const token = yield* ctx.credentials.require("api-key");
        if (
          allowedTeams(ctx.config).length > 0 ||
          (ctx.allowedDestinations.length > 0 && !ctx.allowedDestinations.includes("*"))
        ) {
          const existing = yield* findLinearIssue(ctx, apiBaseUrl, issueIdArg);
          const denied = issueAllowedError(ctx.config, ctx.allowedDestinations, {
            id: asString(existing.id),
            identifier: asString(existing.identifier),
            team: teamOfIssue(existing),
          });
          if (denied !== null) return yield* denied;
        }
        const data = yield* linearGraphql(
          ctx.http,
          token,
          apiBaseUrl,
          `mutation CommentCreate($input: CommentCreateInput!) {
              commentCreate(input: $input) {
                success
                comment { id body url }
              }
            }`,
          { input: { issueId: issueIdArg, body } },
        );
        const root = asRecord(data);
        const payload = asRecord(root?.commentCreate);
        if (payload?.success === false) {
          return yield* driverError("linear_mutation_failed", "Linear did not create the comment.");
        }
        const comment = asRecord(payload?.comment);
        const id = asString(comment?.id);
        return {
          ok: true,
          data,
          ...(id === null ? {} : { externalResultId: id }),
          summary: `Commented on Linear issue ${issueIdArg}.`,
        };
      }

      case "linear.list_projects": {
        const token = yield* ctx.credentials.require("api-key");
        const rawFirst = asNumber(args.first) ?? asNumber(args.limit);
        const first = rawFirst === null ? 20 : Math.max(1, Math.min(50, Math.floor(rawFirst)));
        const data = yield* linearGraphql(
          ctx.http,
          token,
          apiBaseUrl,
          `query Projects($first: Int!) {
              projects(first: $first) {
                nodes { id name slugId url state progress }
              }
            }`,
          { first },
        );
        return { ok: true, data };
      }

      default:
        return yield* driverError(
          "unsupported_operation",
          `Linear driver does not support operation ${ctx.operation}.`,
        );
    }
  }),

  verifyInbound: Effect.fn("linear.verifyInbound")(function* (input) {
    const secret =
      (yield* input.credentials.get("webhook-secret")) ??
      (yield* input.credentials.get("webhookSecret"));
    if (secret === null || secret.length === 0) {
      return { verified: false, errorCode: "webhook_secret_not_configured" };
    }
    const signature = headerValue(input.request.headers, "linear-signature");
    if (signature === null || signature.length === 0) {
      return { verified: false, errorCode: "missing_signature" };
    }
    const provided = signature.trim().toLowerCase();
    if (!/^[0-9a-f]{64}$/.test(provided)) {
      return { verified: false, errorCode: "invalid_signature" };
    }
    const expected = NodeCrypto.createHmac("sha256", secret).update(input.request.rawBody).digest();
    const providedBytes = Buffer.from(provided, "hex");
    if (
      expected.length !== providedBytes.length ||
      !NodeCrypto.timingSafeEqual(expected, providedBytes)
    ) {
      return { verified: false, errorCode: "invalid_signature" };
    }
    return { verified: true };
  }),

  normalizeInbound: (input) =>
    Effect.sync(() => {
      const payload = asRecord(parseJson(input.request.rawBodyText));
      if (payload === null) return null;
      const action = asString(payload.action);
      const type = asString(payload.type);
      const data = asRecord(payload.data);
      if (data === null) return null;

      const dataId = asString(data.id);
      const identifier = asString(data.identifier);
      const title = asString(data.title);
      const body = asString(data.body) ?? asString(data.description);
      const team = asRecord(data.team);
      const issue = asRecord(data.issue);
      const actor = asRecord(payload.actor);
      const updatedAt = asString(data.updatedAt);
      const webhookTimestamp = asNumber(payload.webhookTimestamp);
      const createdAt = asString(payload.createdAt);

      const externalEventId = [
        type ?? "Linear",
        action ?? "event",
        dataId ?? identifier ?? "",
        updatedAt ?? (webhookTimestamp === null ? "" : String(webhookTimestamp)),
      ]
        .filter((part) => part.length > 0)
        .join(":");

      const eventType =
        type === null ? (action ?? "unknown") : action === null ? type : `${type}.${action}`;
      const textParts = [title, body].filter(
        (part): part is string => part !== null && part.length > 0,
      );
      const timestamp = inboundTimestamp(webhookTimestamp, createdAt);
      const actorType = asString(actor?.type)?.toLowerCase();
      const isSelfEvent =
        actorType === "application" || actorType === "bot" || actorType === "integration";
      const threadId =
        asString(issue?.identifier) ?? asString(data.issueIdentifier) ?? identifier ?? dataId;

      return {
        externalEventId,
        externalAccountId: asString(payload.organizationId),
        externalChannelId: asString(team?.id) ?? asString(data.teamId),
        externalThreadId: threadId,
        senderId: asString(actor?.id) ?? asString(data.userId),
        senderName: asString(actor?.name),
        isSelfEvent,
        eventType,
        text: textParts.join("\n\n"),
        timestamp,
        metadata: {
          action,
          type,
          dataId,
          identifier,
          issueId: asString(issue?.id) ?? asString(data.issueId),
          teamId: asString(team?.id),
          teamKey: asString(team?.key),
          actorType,
        },
      };
    }),
};
