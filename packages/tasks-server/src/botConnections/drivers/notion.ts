import * as Effect from "effect/Effect";

import {
  BotDriverError,
  type BotConnectorDriver,
  type DriverHttpClient,
  type DriverHttpMethod,
  type DriverHttpResponse,
  type DriverOperationDescriptor,
} from "./types.ts";

const NOTION_API_BASE = "https://api.notion.com/v1";
const NOTION_DEFAULT_VERSION = "2022-06-28";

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

const stringifyJson = (value: unknown): string => JSON.stringify(value);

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

const notionVersion = (config: Readonly<Record<string, unknown>>): string => {
  const configured = firstString(config.apiVersion);
  return configured ?? NOTION_DEFAULT_VERSION;
};

const normalizeNotionId = (value: string): string => value.trim();

const mapNotionHttpError = (response: DriverHttpResponse): BotDriverError => {
  const status = response.status;
  const body = asRecord(parseJson(response.bodyText));
  const detail = firstString(body?.message);
  const code =
    status === 400
      ? "bad_request"
      : status === 401
        ? "unauthorized"
        : status === 403
          ? "forbidden"
          : status === 404
            ? "not_found"
            : status === 409
              ? "conflict"
              : status === 429
                ? "rate_limited"
                : "http_error";
  const message =
    detail === null
      ? `Notion API returned HTTP ${status}.`
      : `Notion API returned HTTP ${status}: ${detail}`;
  return driverError(code, message, {
    retryable: status === 429 || status >= 500,
    statusCode: status,
  });
};

const notionHeaders = (
  token: string,
  config: Readonly<Record<string, unknown>>,
  hasBody: boolean,
): Record<string, string> => ({
  Authorization: `Bearer ${token}`,
  "Notion-Version": notionVersion(config),
  Accept: "application/json",
  ...(hasBody ? { "Content-Type": "application/json" } : {}),
});

const notionRequest = Effect.fn("notion.request")(function* (
  http: DriverHttpClient,
  token: string,
  config: Readonly<Record<string, unknown>>,
  method: DriverHttpMethod,
  path: string,
  body?: unknown,
) {
  const response = yield* http.request({
    method,
    url: `${NOTION_API_BASE}${path}`,
    headers: notionHeaders(token, config, body !== undefined),
    ...(body === undefined ? {} : { body: stringifyJson(body) }),
  });
  if (response.status < 200 || response.status >= 300) {
    return yield* mapNotionHttpError(response);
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
): DriverOperationDescriptor => ({
  name,
  title,
  description,
  readOnly,
  destructive: false,
  inputSchema: {
    type: "object",
    properties,
    ...(required.length > 0 ? { required: [...required] } : {}),
  },
});

const notionOperations: ReadonlyArray<DriverOperationDescriptor> = [
  operation(
    "notion.search",
    "Search",
    "Search Notion pages and databases shared with the integration.",
    true,
    {
      query: { type: "string", description: "Text to search for." },
      filter: {
        type: "object",
        description: "Notion search filter such as { property: 'object', value: 'page' }.",
      },
      pageSize: { type: "integer", minimum: 1, maximum: 100 },
      startCursor: { type: "string" },
    },
  ),
  operation(
    "notion.get_page",
    "Get page",
    "Retrieve a Notion page by id.",
    true,
    { pageId: { type: "string", description: "Notion page id." } },
    ["pageId"],
  ),
  operation(
    "notion.create_page",
    "Create page",
    "Create a page under an allowed Notion database or parent page.",
    false,
    {
      parentId: { type: "string", description: "Parent database or page id." },
      parentType: { type: "string", enum: ["database", "page"] },
      title: { type: "string", description: "Page title for the parent database." },
      titleProperty: {
        type: "string",
        description: "Name of the title property. Detected automatically.",
      },
      properties: {
        type: "object",
        description: "Raw Notion property values keyed by property name.",
      },
      children: { type: "array", items: { type: "object" }, description: "Block children." },
    },
  ),
  operation(
    "notion.update_page",
    "Update page",
    "Update properties or archive state of a Notion page.",
    false,
    {
      pageId: { type: "string", description: "Notion page id." },
      properties: {
        type: "object",
        description: "Raw Notion property values keyed by property name.",
      },
      title: { type: "string", description: "New title for the page's title property." },
      titleProperty: { type: "string" },
      archived: { type: "boolean" },
    },
    ["pageId"],
  ),
  operation(
    "notion.append_blocks",
    "Append blocks",
    "Append block children to a Notion page or block.",
    false,
    {
      blockId: {
        type: "string",
        description: "Page or block id. Defaults to pageId when provided.",
      },
      pageId: { type: "string", description: "Alias for blockId." },
      children: {
        type: "array",
        items: { type: "object" },
        description: "Block children to append.",
      },
      text: {
        type: "string",
        description: "Convenience paragraph text, used when children is omitted.",
      },
    },
    ["children"],
  ),
  operation(
    "notion.query_database",
    "Query database",
    "Query pages in an allowed Notion database.",
    true,
    {
      databaseId: {
        type: "string",
        description: "Notion database id. Defaults to the configured database.",
      },
      filter: { type: "object", description: "Notion filter object." },
      sorts: { type: "array", items: { type: "object" } },
      pageSize: { type: "integer", minimum: 1, maximum: 100 },
      startCursor: { type: "string" },
    },
  ),
];

const notionAliasOperations: ReadonlyArray<DriverOperationDescriptor> = [
  operation("search", "Search", "Alias for notion.search.", true, {}),
  operation(
    "pages.read",
    "Read page",
    "Alias for notion.get_page, or notion.search when no page id is given.",
    true,
    {},
  ),
  operation("pages.create", "Create page", "Alias for notion.create_page.", false, {}),
  operation("pages.update", "Update page", "Alias for notion.update_page.", false, {}),
  operation("databases.query", "Query database", "Alias for notion.query_database.", true, {}),
];

const NOTION_ALIASES: Readonly<Record<string, string>> = {
  search: "notion.search",
  "pages.read": "notion.read_page_alias",
  "pages.create": "notion.create_page",
  "pages.update": "notion.update_page",
  "databases.query": "notion.query_database",
};

const pageIdFrom = (args: Readonly<Record<string, unknown>>): string | null =>
  firstString(args.pageId, args.page_id, args.id);

const blockIdFrom = (args: Readonly<Record<string, unknown>>): string | null =>
  firstString(args.blockId, args.block_id, args.pageId, args.page_id, args.id);

const databaseIdFrom = (
  config: Readonly<Record<string, unknown>>,
  args: Readonly<Record<string, unknown>>,
): string | null =>
  firstString(args.databaseId, args.database_id, args.id) ?? firstString(config.defaultDatabaseId);

const parentFrom = (
  config: Readonly<Record<string, unknown>>,
  args: Readonly<Record<string, unknown>>,
): { readonly id: string | null; readonly type: "database" | "page" | null } => {
  const explicitType = firstString(args.parentType, args.parent_type);
  const explicitId = firstString(
    args.parentId,
    args.parent_id,
    args.databaseId,
    args.database_id,
    args.pageId,
    args.page_id,
  );
  if (explicitId !== null) {
    const type =
      explicitType === "page"
        ? "page"
        : explicitType === "database"
          ? "database"
          : args.databaseId !== undefined || args.database_id !== undefined
            ? "database"
            : args.pageId !== undefined || args.page_id !== undefined
              ? "page"
              : "database";
    return { id: explicitId, type };
  }
  const defaultDatabase = firstString(config.defaultDatabaseId);
  if (defaultDatabase !== null) return { id: defaultDatabase, type: "database" };
  return { id: null, type: null };
};

const findTitlePropertyName = (database: Record<string, unknown> | null): string | null => {
  const properties = asRecord(database?.properties);
  if (properties === null) return null;
  for (const [name, raw] of Object.entries(properties)) {
    const property = asRecord(raw);
    if (property?.type === "title") return name;
  }
  return null;
};

const destinationAllowedError = (
  config: Readonly<Record<string, unknown>>,
  allowedDestinations: ReadonlyArray<string>,
  targetId: string,
  kind: "database" | "page" | "block",
): BotDriverError | null => {
  const target = targetId.toLowerCase();
  const destinations = allowedDestinations.map((entry) => entry.trim().toLowerCase());
  const allowAll = destinations.length === 0 || destinations.includes("*");
  if (!allowAll && !destinations.includes(target)) {
    return driverError(
      "destination_not_allowed",
      `Notion ${kind} ${targetId} is not in the connection's allowed destinations.`,
    );
  }
  if (kind === "database") {
    const configured = configStringList(config, "databaseIds").map((entry) => entry.toLowerCase());
    if (configured.length > 0 && !configured.includes(target)) {
      return driverError(
        "destination_not_allowed",
        `Notion database ${targetId} is not in the connection's allowed databases.`,
      );
    }
  } else if (kind === "page") {
    const configured = configStringList(config, "databaseIds").map((entry) => entry.toLowerCase());
    if (configured.length > 0 && !allowAll && !destinations.includes(target)) {
      return driverError(
        "destination_not_allowed",
        `Notion page ${targetId} is not in the connection's allowed databases.`,
      );
    }
  }
  return null;
};

const pageAllowedError = (
  config: Readonly<Record<string, unknown>>,
  allowedDestinations: ReadonlyArray<string>,
  pageId: string,
  page: Record<string, unknown> | null,
): BotDriverError | null => {
  const direct = destinationAllowedError(config, allowedDestinations, pageId, "page");
  if (direct === null) return null;
  const destinations = allowedDestinations.map((entry) => entry.trim().toLowerCase());
  const allowAll = destinations.length === 0 || destinations.includes("*");
  const configured = configStringList(config, "databaseIds").map((entry) => entry.toLowerCase());
  const parent = asRecord(page?.parent);
  const parentDatabaseId = firstString(parent?.database_id)?.toLowerCase() ?? null;
  const parentPageId = firstString(parent?.page_id)?.toLowerCase() ?? null;
  const allowedParents = [...destinations.filter((entry) => entry !== "*"), ...configured];
  if (allowAll || allowedParents.length === 0) return null;
  if (parentDatabaseId !== null && allowedParents.includes(parentDatabaseId)) return null;
  if (parentPageId !== null && allowedParents.includes(parentPageId)) return null;
  return direct;
};

const resolveTitleProperty = Effect.fn("notion.resolveTitleProperty")(function* (
  http: DriverHttpClient,
  token: string,
  config: Readonly<Record<string, unknown>>,
  args: Readonly<Record<string, unknown>>,
  parentId: string,
  parentType: "database" | "page",
) {
  const explicit = firstString(args.titleProperty, args.title_property);
  if (explicit !== null) return explicit;
  if (parentType === "page") return "title";
  const database = asRecord(
    yield* notionRequest(http, token, config, "GET", `/databases/${encodeURIComponent(parentId)}`),
  );
  return findTitlePropertyName(database) ?? "title";
});

const validateNotionConfig = Effect.fn("notion.validateConfig")(function* (
  config: Readonly<Record<string, unknown>>,
) {
  const normalized: Record<string, unknown> = {};

  for (const key of ["workspaceId", "workspaceName", "defaultDatabaseId", "apiVersion"] as const) {
    const value = config[key];
    if (value === undefined || value === null) continue;
    if (typeof value !== "string" || value.trim().length === 0) {
      return yield* driverError("invalid_config", `${key} must be a non-empty string.`);
    }
    normalized[key] = value.trim();
  }
  if (normalized.apiVersion === undefined) normalized.apiVersion = NOTION_DEFAULT_VERSION;

  const rawDatabases = config.databaseIds;
  if (rawDatabases === undefined) {
    normalized.databaseIds = [];
  } else {
    if (
      !Array.isArray(rawDatabases) ||
      rawDatabases.some((entry) => typeof entry !== "string" || entry.trim().length === 0)
    ) {
      return yield* driverError("invalid_config", "databaseIds must be an array of database ids.");
    }
    normalized.databaseIds = rawDatabases.map((entry) => (entry as string).trim());
  }

  return normalized;
});

export const notionDriver: BotConnectorDriver = {
  id: "notion",
  kind: "app",
  capabilities: {
    supportsInbound: false,
    supportsOutbound: true,
    supportsToolDiscovery: true,
    supportsOAuth: true,
  },
  validateConfig: validateNotionConfig,

  test: Effect.fn("notion.test")(function* (input) {
    const token = yield* input.credentials.require("api-token");
    const response = yield* input.http.request({
      method: "GET",
      url: `${NOTION_API_BASE}/users/me`,
      headers: notionHeaders(token, input.config, false),
    });
    if (response.status === 401 || response.status === 403) {
      return {
        ok: false,
        errorCode: "unauthorized",
        message: "Notion rejected the integration token.",
      };
    }
    if (response.status < 200 || response.status >= 300) {
      return {
        ok: false,
        errorCode: response.status === 429 ? "rate_limited" : "http_error",
        message: `Notion API returned HTTP ${response.status}.`,
      };
    }
    const body = asRecord(parseJson(response.bodyText));
    if (body === null) {
      return {
        ok: false,
        errorCode: "invalid_response",
        message: "Notion returned an invalid bot user response.",
      };
    }
    const id = firstString(body.id);
    const name = firstString(body.name);
    const bot = asRecord(body.bot);
    const owner = asRecord(bot?.owner);
    const workspaceName =
      asString(owner?.workspace_name) ??
      asString(asRecord(owner?.workspace)?.name) ??
      asString(owner?.workspace);
    const label = workspaceName ?? name ?? id ?? undefined;
    return {
      ok: true,
      ...(label === undefined ? {} : { accountLabel: label }),
      ...(id === null ? {} : { externalAccountId: id }),
    };
  }),

  listOperations: () => Effect.succeed([...notionOperations, ...notionAliasOperations]),

  invoke: Effect.fn("notion.invoke")(function* (ctx) {
    let canonical = NOTION_ALIASES[ctx.operation] ?? ctx.operation;
    const args = ctx.arguments;
    const pageIdArg = pageIdFrom(args);
    if (canonical === "notion.read_page_alias") {
      canonical = pageIdArg !== null ? "notion.get_page" : "notion.search";
    }

    switch (canonical) {
      case "notion.search": {
        const token = yield* ctx.credentials.require("api-token");
        const payload: Record<string, unknown> = {};
        const queryText = firstString(args.query, args.q);
        if (queryText !== null) payload.query = queryText;
        const filter = asRecord(args.filter);
        if (filter !== null) payload.filter = filter;
        for (const [argKey, bodyKey] of [
          ["sort", "sort"],
          ["sorts", "sort"],
        ] as const) {
          const value = args[argKey];
          if (value !== undefined) payload[bodyKey] = value;
        }
        const rawPageSize = asNumber(args.pageSize) ?? asNumber(args.page_size);
        if (rawPageSize !== null) {
          payload.page_size = Math.max(1, Math.min(100, Math.floor(rawPageSize)));
        }
        const startCursor = firstString(args.startCursor, args.start_cursor);
        if (startCursor !== null) payload.start_cursor = startCursor;
        const data = yield* notionRequest(ctx.http, token, ctx.config, "POST", "/search", payload);
        return { ok: true, data };
      }

      case "notion.get_page": {
        if (pageIdArg === null) {
          return yield* driverError("invalid_arguments", "pageId is required.");
        }
        const token = yield* ctx.credentials.require("api-token");
        const data = yield* notionRequest(
          ctx.http,
          token,
          ctx.config,
          "GET",
          `/pages/${encodeURIComponent(normalizeNotionId(pageIdArg))}`,
        );
        const page = asRecord(data);
        const denied = pageAllowedError(ctx.config, ctx.allowedDestinations, pageIdArg, page);
        if (denied !== null) return yield* denied;
        return { ok: true, data };
      }

      case "notion.create_page": {
        const token = yield* ctx.credentials.require("api-token");
        const parent = parentFrom(ctx.config, args);
        if (parent.id === null || parent.type === null) {
          return yield* driverError(
            "invalid_arguments",
            "parentId is required when the connection has no defaultDatabaseId configured.",
          );
        }
        const denied = destinationAllowedError(
          ctx.config,
          ctx.allowedDestinations,
          parent.id,
          parent.type,
        );
        if (denied !== null) return yield* denied;

        const rawProperties = asRecord(args.properties);
        const title = firstString(args.title);
        let properties: Record<string, unknown>;
        if (rawProperties !== null) {
          properties = { ...rawProperties };
        } else if (title !== null) {
          const titleProperty = yield* resolveTitleProperty(
            ctx.http,
            token,
            ctx.config,
            args,
            parent.id,
            parent.type,
          );
          properties = {
            [titleProperty]: {
              title: [{ type: "text", text: { content: title } }],
            },
          };
        } else {
          return yield* driverError(
            "invalid_arguments",
            "properties or title is required to create a Notion page.",
          );
        }
        const children = Array.isArray(args.children) ? args.children : undefined;
        const payload: Record<string, unknown> = {
          parent: parent.type === "database" ? { database_id: parent.id } : { page_id: parent.id },
          properties,
          ...(children === undefined ? {} : { children }),
        };
        const data = yield* notionRequest(ctx.http, token, ctx.config, "POST", "/pages", payload);
        const created = asRecord(data);
        const id = firstString(created?.id);
        return {
          ok: true,
          data,
          ...(id === null ? {} : { externalResultId: id }),
          summary: `Created Notion page${id === null ? "" : ` ${id}`}.`,
        };
      }

      case "notion.update_page": {
        if (pageIdArg === null) {
          return yield* driverError("invalid_arguments", "pageId is required.");
        }
        const destinationDenied = destinationAllowedError(
          ctx.config,
          ctx.allowedDestinations,
          pageIdArg,
          "page",
        );
        if (destinationDenied !== null) {
          const restrictedByDatabase = configStringList(ctx.config, "databaseIds").length > 0;
          if (!restrictedByDatabase) return yield* destinationDenied;
        }
        const token = yield* ctx.credentials.require("api-token");
        const rawProperties = asRecord(args.properties);
        let properties: Record<string, unknown> | null =
          rawProperties === null ? null : { ...rawProperties };
        const title = firstString(args.title);
        if (title !== null) {
          let titleProperty = firstString(args.titleProperty, args.title_property);
          if (titleProperty === null) {
            const page = asRecord(
              yield* notionRequest(
                ctx.http,
                token,
                ctx.config,
                "GET",
                `/pages/${encodeURIComponent(normalizeNotionId(pageIdArg))}`,
              ),
            );
            const denied = pageAllowedError(ctx.config, ctx.allowedDestinations, pageIdArg, page);
            if (denied !== null) return yield* denied;
            titleProperty = findTitlePropertyName(page) ?? "title";
          } else {
            const page = asRecord(
              yield* notionRequest(
                ctx.http,
                token,
                ctx.config,
                "GET",
                `/pages/${encodeURIComponent(normalizeNotionId(pageIdArg))}`,
              ),
            );
            const denied = pageAllowedError(ctx.config, ctx.allowedDestinations, pageIdArg, page);
            if (denied !== null) return yield* denied;
          }
          properties = {
            ...properties,
            [titleProperty]: {
              title: [{ type: "text", text: { content: title } }],
            },
          };
        }
        const archived = args.archived;
        if (properties === null && typeof archived !== "boolean") {
          return yield* driverError(
            "invalid_arguments",
            "properties, title or archived is required to update a Notion page.",
          );
        }
        const payload: Record<string, unknown> = {
          ...(properties === null ? {} : { properties }),
          ...(typeof archived === "boolean" ? { archived } : {}),
        };
        const data = yield* notionRequest(
          ctx.http,
          token,
          ctx.config,
          "PATCH",
          `/pages/${encodeURIComponent(normalizeNotionId(pageIdArg))}`,
          payload,
        );
        const updated = asRecord(data);
        const id = firstString(updated?.id) ?? pageIdArg;
        return {
          ok: true,
          data,
          externalResultId: id,
          summary: `Updated Notion page ${id}.`,
        };
      }

      case "notion.append_blocks": {
        const blockId = blockIdFrom(args);
        if (blockId === null) {
          return yield* driverError("invalid_arguments", "blockId or pageId is required.");
        }
        const denied = destinationAllowedError(
          ctx.config,
          ctx.allowedDestinations,
          blockId,
          "block",
        );
        if (denied !== null) {
          const restrictedByDatabase = configStringList(ctx.config, "databaseIds").length > 0;
          if (!restrictedByDatabase) return yield* denied;
        }
        const token = yield* ctx.credentials.require("api-token");
        let children: ReadonlyArray<unknown>;
        if (Array.isArray(args.children) && args.children.length > 0) {
          children = args.children;
        } else {
          const text = firstString(args.text);
          if (text === null) {
            return yield* driverError(
              "invalid_arguments",
              "children is required (or provide text for a paragraph block).",
            );
          }
          children = [
            {
              object: "block",
              type: "paragraph",
              paragraph: { rich_text: [{ type: "text", text: { content: text } }] },
            },
          ];
        }
        const data = yield* notionRequest(
          ctx.http,
          token,
          ctx.config,
          "PATCH",
          `/blocks/${encodeURIComponent(normalizeNotionId(blockId))}/children`,
          { children },
        );
        const result = asRecord(data);
        const results = Array.isArray(result?.results) ? result.results : [];
        const first = asRecord(results[0]);
        const firstId = firstString(first?.id);
        return {
          ok: true,
          data,
          ...(firstId === null ? {} : { externalResultId: firstId }),
          summary: `Appended ${children.length} block(s) to Notion ${blockId}.`,
        };
      }

      case "notion.query_database": {
        const databaseId = databaseIdFrom(ctx.config, args);
        if (databaseId === null) {
          return yield* driverError(
            "invalid_arguments",
            "databaseId is required when the connection has no defaultDatabaseId configured.",
          );
        }
        const denied = destinationAllowedError(
          ctx.config,
          ctx.allowedDestinations,
          databaseId,
          "database",
        );
        if (denied !== null) return yield* denied;
        const token = yield* ctx.credentials.require("api-token");
        const payload: Record<string, unknown> = {};
        const filter = asRecord(args.filter);
        if (filter !== null) payload.filter = filter;
        const sorts = args.sorts;
        if (Array.isArray(sorts) && sorts.length > 0) payload.sorts = sorts;
        const rawPageSize = asNumber(args.pageSize) ?? asNumber(args.page_size);
        if (rawPageSize !== null) {
          payload.page_size = Math.max(1, Math.min(100, Math.floor(rawPageSize)));
        }
        const startCursor = firstString(args.startCursor, args.start_cursor);
        if (startCursor !== null) payload.start_cursor = startCursor;
        const data = yield* notionRequest(
          ctx.http,
          token,
          ctx.config,
          "POST",
          `/databases/${encodeURIComponent(normalizeNotionId(databaseId))}/query`,
          payload,
        );
        return { ok: true, data };
      }

      default:
        return yield* driverError(
          "unsupported_operation",
          `Notion driver does not support operation ${ctx.operation}.`,
        );
    }
  }),
};
