import type {
  BotConnectionBindingId,
  BotConnectionMode,
  BotConnectionScope,
  BotConnectionSummary,
} from "@t3tools/tasks-contracts/v1";
import * as Effect from "effect/Effect";

import type { AgentToolPolicyDecision } from "../../../../apps/server/src/extensionApi.ts";
import {
  BotConnectionOwnerResolver,
  type BotConnectionOwnerInput,
  type BotExecutionContext,
} from "./BotConnectionOwner.ts";

export interface ConnectionAccessInput {
  readonly owner: BotExecutionContext;
  readonly connection: Pick<BotConnectionSummary, "id" | "agentId" | "enabled" | "permissions"> &
    Partial<Pick<BotConnectionSummary, "status" | "projectId">>;
  readonly operation?: string;
  /** From the driver's descriptor. An unclassified operation is a write. */
  readonly readOnly?: boolean;
  readonly destination?: string | null;
  readonly bindingId?: BotConnectionBindingId;
  /** Only the broker's reply path may supply this, using the actual outgoing arguments. */
  readonly replyDestination?: {
    readonly externalAccountId?: string | null;
    readonly externalChannelId: string | null;
    readonly externalThreadId: string | null;
  };
}

type DenialCode =
  | "CALLER_DENIED"
  | "BOT_ARCHIVED"
  | "CONNECTION_DISABLED"
  | "CROSS_BOT_DENIED"
  | "SCOPE_DENIED"
  | "OPERATION_DENIED"
  | "DESTINATION_DENIED"
  | "REPLY_DENIED"
  | "WRITES_DENIED";

export type ConnectionAccessDecision =
  | { readonly decision: "deny"; readonly code: DenialCode }
  | { readonly decision: "ask-approval" }
  | { readonly decision: "allow" };

const deny = (code: DenialCode) => ({ decision: "deny", code }) as const;

const matchesOperation = (patterns: readonly string[], operation: string) =>
  patterns.some((pattern) => {
    if (!pattern.endsWith(".*")) return pattern === operation;
    const prefix = pattern.slice(0, -1);
    return prefix.length > 1 && operation.length > prefix.length && operation.startsWith(prefix);
  });

export function authorizeConnectionAccess(input: ConnectionAccessInput): ConnectionAccessDecision {
  const { owner, connection, operation, destination, replyDestination } = input;
  if (!("archived" in owner)) return deny("CALLER_DENIED");
  if (owner.archived) return deny("BOT_ARCHIVED");
  if (connection.agentId !== owner.agentId) return deny("CROSS_BOT_DENIED");
  if (!connection.enabled || connection.status === "disabled") return deny("CONNECTION_DISABLED");
  if (owner.isReadOnlyTurn || owner.runtimeMode === "read-only") return deny("CALLER_DENIED");
  if (
    "projectId" in owner &&
    connection.projectId != null &&
    connection.projectId !== owner.projectId
  )
    return deny("SCOPE_DENIED");

  const { permissions } = connection;
  if (replyDestination && owner.kind !== "bot-inbound") return deny("REPLY_DENIED");
  const write =
    replyDestination !== undefined ||
    input.readOnly === false ||
    (operation !== undefined && input.readOnly !== true);
  let scope: BotConnectionScope;
  switch (owner.kind) {
    case "bot-chat":
      if (owner.isWelcomeTurn) return deny("CALLER_DENIED");
      scope = "chat";
      break;
    case "bot-task":
      if (
        owner.provenanceVerified !== true ||
        owner.projectId !== owner.taskProjectId ||
        owner.isSharedGroupTask
      )
        return deny("SCOPE_DENIED");
      scope = "task";
      break;
    case "bot-routine":
      if (owner.scheduleOwnerAgentId !== owner.agentId) return deny("SCOPE_DENIED");
      scope = "routine";
      break;
    case "bot-group-chief":
      if (
        !owner.isCurrentChief ||
        !owner.userRootedDispatch ||
        !permissions.allowedGroupIds.includes(owner.groupId)
      )
        return deny("SCOPE_DENIED");
      scope = "group";
      break;
    case "bot-inbound": {
      if (
        connection.id !== owner.connectionId ||
        (input.bindingId !== undefined && input.bindingId !== owner.bindingId)
      )
        return deny("REPLY_DENIED");
      if (operation !== undefined && owner.bindingOperations !== undefined) {
        if (!matchesOperation(owner.bindingOperations, operation)) return deny("OPERATION_DENIED");
      } else if (operation !== undefined && !replyDestination) {
        // A binding without an operation list grants only its own automatic reply.
        return deny("OPERATION_DENIED");
      }
      if (write) {
        if (
          owner.replyPolicy !== "auto-reply" ||
          !operation ||
          !replyDestination ||
          !owner.externalChannelId ||
          replyDestination.externalChannelId !== owner.externalChannelId ||
          replyDestination.externalThreadId !== owner.externalThreadId ||
          (replyDestination.externalAccountId !== undefined &&
            replyDestination.externalAccountId !== owner.externalAccountId)
        )
          return deny("REPLY_DENIED");
      }
      if (destination != null && destination !== owner.externalChannelId)
        return deny("DESTINATION_DENIED");
      scope = "inbound";
      break;
    }
  }
  if (!permissions.scopes.includes(scope)) return deny("SCOPE_DENIED");
  if (
    operation !== undefined &&
    permissions.operations.length > 0 &&
    !matchesOperation(permissions.operations, operation)
  )
    return deny("OPERATION_DENIED");
  const target = destination ?? replyDestination?.externalChannelId;
  if (
    target != null &&
    permissions.allowedDestinations.length > 0 &&
    !permissions.allowedDestinations.includes(target)
  )
    return deny("DESTINATION_DENIED");
  if (write) {
    if (permissions.writes === "ask") return { decision: "ask-approval" };
    if (permissions.writes !== "allow") return deny("WRITES_DENIED");
  }
  return { decision: "allow" };
}

export const authorizeConnectionAccessEffect = Effect.fn("BotConnectionPolicy.authorize")(
  function* (input: Omit<ConnectionAccessInput, "owner"> & BotConnectionOwnerInput) {
    const resolver = yield* BotConnectionOwnerResolver;
    const owner = yield* resolver.resolve(input);
    return authorizeConnectionAccess({ ...input, owner });
  },
);

export function resolveAgentToolPolicyDecision(input: {
  readonly owner: BotExecutionContext;
  readonly policyMode: BotConnectionMode;
  readonly policyRevision: number;
  readonly links: ReadonlyArray<{
    readonly serverName: string;
    readonly enabled: boolean;
    readonly digestMatches: boolean;
  }>;
  readonly connectionRevisionSum: number;
}): AgentToolPolicyDecision | null {
  const { owner, policyMode, policyRevision, links, connectionRevisionSum } = input;
  if (owner.kind === "ordinary-chat") return null;
  const mode = owner.kind === "bot-inbound" ? "dedicated" : policyMode;
  const allowedConfiguredServerNames =
    mode === "inherit"
      ? null
      : mode === "dedicated"
        ? []
        : [
            ...new Set(
              links
                .filter((link) => link.enabled && link.digestMatches)
                .map((link) => link.serverName),
            ),
          ].toSorted();
  return {
    suppressConfiguredServers: mode === "dedicated",
    suppressNativeServers: mode !== "inherit",
    allowedConfiguredServerNames,
    requireStrictIsolation: mode !== "inherit",
    revision: JSON.stringify([
      owner.kind,
      "agentId" in owner ? owner.agentId : null,
      mode,
      policyRevision,
      connectionRevisionSum,
      allowedConfiguredServerNames,
    ]),
  };
}
