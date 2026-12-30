import {
  AuthOrchestrationReadScope,
  AuthProvidersManageScope,
  clientRpcRequiredScopes,
  sessionGrantsScope,
  type SessionGrantInput,
} from "@t3tools/contracts";
import {
  BOT_CONNECTIONS_RPC_METHODS,
  type BotConnectionAvailability,
} from "@t3tools/tasks-contracts/v1";
import * as Schema from "effect/Schema";

import { isUnknownMethodError } from "./unknownMethod.ts";

/**
 * Whether an environment serves the Tasks RPC groups. V1 read this from the
 * product manifest; on v2 the client asks the server once (see
 * `environmentApi.ts`), and the server's scopes still decide every call.
 */
export type TasksWebAvailability = "loading" | "unavailable" | "enabled";

export interface TasksWebAccess {
  readonly availability: TasksWebAvailability;
  readonly reason: string;
  readonly canReadTasks: boolean;
  readonly canMutateTasks: boolean;
  readonly canReadAgents: boolean;
  readonly canMutateAgents: boolean;
  readonly canReadAutomations: boolean;
  readonly canMutateAutomations: boolean;
}

export interface ResolveTasksWebAccessInput {
  readonly availability: TasksWebAvailability;
  readonly reason?: string;
}

const DEFAULT_REASONS: Record<TasksWebAvailability, string> = {
  loading: "Checking whether the server has Tasks.",
  unavailable: "The connected server does not serve Tasks.",
  enabled: "Tasks are available.",
};

export function resolveTasksWebAccess(input: ResolveTasksWebAccessInput): TasksWebAccess {
  const enabled = input.availability === "enabled";
  return {
    availability: input.availability,
    reason: input.reason ?? DEFAULT_REASONS[input.availability],
    canReadTasks: enabled,
    canMutateTasks: enabled,
    canReadAgents: enabled,
    canMutateAgents: enabled,
    canReadAutomations: enabled,
    canMutateAutomations: enabled,
  };
}

export class TasksWebCapabilityUnavailableError extends Schema.TaggedError<TasksWebCapabilityUnavailableError>()(
  "TasksWebCapabilityUnavailableError",
  { operation: Schema.String, reason: Schema.String },
) {
  override get message(): string {
    return `Tasks operation '${this.operation}' is unavailable: ${this.reason}`;
  }
}

const unavailableConnections: BotConnectionAvailability = {
  available: false,
  canManage: false,
  strictIsolationSupportedProviders: [],
  webhookBaseUrl: null,
};

type BotConnectionCapabilities = Pick<BotConnectionAvailability, "available" | "canManage">;

export function resolveBotConnectionAccess(
  availability: BotConnectionCapabilities,
  session?: SessionGrantInput,
) {
  const canReadBotConnections =
    availability.available && (!session || sessionGrantsScope(session, AuthOrchestrationReadScope));
  const canManageBotConnections =
    canReadBotConnections &&
    availability.canManage &&
    (!session || sessionGrantsScope(session, AuthProvidersManageScope));
  return { canReadBotConnections, canManageBotConnections };
}

/** Per environment. Explicit probes refresh permissions after a reconnect or session change. */
export function createBotConnectionCapabilityGate(
  request: () => Promise<BotConnectionAvailability>,
  getSession?: () => SessionGrantInput,
) {
  let latest: BotConnectionCapabilities | undefined;
  let pending: Promise<BotConnectionAvailability> | undefined;

  const refresh = async () => {
    let response: BotConnectionAvailability;
    try {
      response = await request();
    } catch (error) {
      if (!isUnknownMethodError(error)) throw error;
      response = unavailableConnections;
    }
    latest = { available: response.available, canManage: response.canManage };
    return response;
  };

  const probe = async (): Promise<BotConnectionAvailability> => {
    if (getSession && !sessionGrantsScope(getSession(), AuthOrchestrationReadScope)) {
      latest = undefined;
      return unavailableConnections;
    }
    if (!pending) {
      latest = undefined;
      pending = refresh().finally(() => {
        pending = undefined;
      });
    }
    const response = await pending;
    const access = resolveBotConnectionAccess(response, getSession?.());
    if (!access.canReadBotConnections) return unavailableConnections;
    return { ...response, canManage: access.canManageBotConnections };
  };

  const requireAccess = async (
    key: Exclude<keyof typeof BOT_CONNECTIONS_RPC_METHODS, "availability">,
  ) => {
    const availability = latest ?? (await probe());
    const access = resolveBotConnectionAccess(availability, getSession?.());
    const manage = clientRpcRequiredScopes(BOT_CONNECTIONS_RPC_METHODS[key], undefined).includes(
      AuthProvidersManageScope,
    );
    if (manage ? !access.canManageBotConnections : !access.canReadBotConnections) {
      throw new TasksWebCapabilityUnavailableError({
        operation: `botConnections.${key}`,
        reason: !access.canReadBotConnections
          ? "Bot connections are unavailable in this environment."
          : "Managing bot connections requires providers:manage.",
      });
    }
  };

  return { probe, requireAccess };
}
