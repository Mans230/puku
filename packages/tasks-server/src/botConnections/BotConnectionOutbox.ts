import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Result from "effect/Result";
import * as Semaphore from "effect/Semaphore";

import type { BotConnectionRepository } from "./BotConnectionRepository.ts";
import { redactSecretValues } from "./BotConnectionSecrets.ts";
import type { BotConnectorDriver, BotDriverError, DriverInvokeContext } from "./drivers/types.ts";

type OutboxStore = Pick<
  BotConnectionRepository["Service"],
  "claimDueOutbox" | "updateOutboxStatus"
>;
export type ClaimedWrite = Effect.Success<ReturnType<OutboxStore["claimDueOutbox"]>>[number];

type WriteFailure = "failed" | "ambiguous" | "retry";
export interface WriteError {
  readonly code: string;
  readonly retryable?: boolean | undefined;
  readonly statusCode?: number | undefined;
}

type SendResult =
  | { readonly status: "sent"; readonly externalResultId: string | null }
  | { readonly status: WriteFailure };

interface OutboxDependencies {
  readonly repository: OutboxStore;
  /** Reauthorize the stored request against live bot, approval and credential revisions. */
  readonly prepare: (write: ClaimedWrite) => Effect.Effect<
    {
      readonly driver: Pick<BotConnectorDriver, "invoke">;
      readonly context: Omit<DriverInvokeContext, "connectionId" | "operation" | "idempotencyKey">;
    } | null,
    BotDriverError
  >;
}

export class BotConnectionOutbox extends Context.Service<
  BotConnectionOutbox,
  { readonly drain: Effect.Effect<void, Error> }
>()("@t3tools/tasks-server/botConnections/BotConnectionOutbox") {}

const PRE_SEND_FAILURES = new Set([
  "DNS_RESOLUTION_FAILED",
  "ENOTFOUND",
  "EAI_AGAIN",
  "ECONNREFUSED",
  "ENETUNREACH",
  "EHOSTUNREACH",
  "CONNECT_TIMEOUT",
  "UND_ERR_CONNECT_TIMEOUT",
  "REQUEST_NOT_SENT",
  "PRE_SEND_FAILED",
  "SPAWN_FAILED",
  "NOT_CONNECTED",
]);

const CONFIRMED_REJECTIONS = new Set([
  "AUTH_ERROR",
  "AUTH_FAILED",
  "AUTH_MISSING",
  "AUTHENTICATION_FAILED",
  "UNAUTHORIZED",
  "FORBIDDEN",
  "ACCESS_DENIED",
  "PERMISSION_DENIED",
  "CREDENTIAL_ERROR",
  "CREDENTIAL_MISSING",
  "STDIO_COMMAND_NOT_APPROVED",
  "BAD_REQUEST",
  "NOT_FOUND",
  "VALIDATION_ERROR",
  "VALIDATION_FAILED",
  "UNKNOWN_OPERATION",
  "UNSUPPORTED_OPERATION",
  "OPERATION_NOT_FOUND",
  "OPERATION_DENIED",
  "DESTINATION_DENIED",
  "DESTINATION_REFUSED",
  "DESTINATION_NOT_ALLOWED",
  "DM_NOT_ALLOWED",
  "NETWORK_DENIED",
  "ADDRESS_NOT_ALLOWED",
  "PRIVATE_HOSTNAME_BLOCKED",
  "USERINFO_NOT_ALLOWED",
  "PROTOCOL_NOT_ALLOWED",
  "NOT_ALLOWED",
  "FORBIDDEN_HEADER",
  "AUTHORIZATION_HEADER_NOT_ALLOWED",
  "REQUEST_BODY_TOO_LARGE",
]);

export function classifyPostDispatchWriteError({
  statusCode,
  code,
  retryable,
}: WriteError): WriteFailure {
  const reason = code.toUpperCase().replace(/^(?:MCP|SLK|HTTP)_/, "");
  if (statusCode === 408 || (statusCode !== undefined && statusCode >= 500)) return "ambiguous";
  if (statusCode === 429 || reason === "RATE_LIMITED" || reason === "RATELIMITED") return "retry";
  if (statusCode !== undefined && statusCode >= 400) return "failed";
  if (PRE_SEND_FAILURES.has(reason)) return retryable ? "retry" : "failed";
  if (CONFIRMED_REJECTIONS.has(reason)) return "failed";
  if (reason.startsWith("INVALID_") && !reason.includes("RESPONSE")) return "failed";
  // Neither a driver retry hint nor a missing response proves the remote action failed.
  return "ambiguous";
}

export const nextWriteAttemptAt = (now: DateTime.Utc, attempts: number) =>
  DateTime.formatIso(DateTime.add(now, { seconds: Math.min(300, 2 ** (attempts - 1)) }));

export function makeBotConnectionOutbox({ repository, prepare }: OutboxDependencies) {
  const worker = Semaphore.makeUnsafe(1);
  const send = Effect.fn("BotConnectionOutbox.send")(function* (
    write: ClaimedWrite,
  ): Effect.fn.Return<SendResult> {
    // A timed-out authorization lookup cannot have transmitted the external write.
    const prepared = yield* prepare(write).pipe(Effect.timeout("30 seconds"), Effect.result);
    if (Result.isFailure(prepared)) {
      const error = prepared.failure;
      return { status: error._tag === "TimeoutError" || error.retryable ? "retry" : "failed" };
    }
    if (!prepared.success) return { status: "failed" };
    const { driver, context } = prepared.success;
    const secrets = yield* context.credentials.secretValues();
    const result = yield* driver
      .invoke({
        ...context,
        connectionId: write.connectionId,
        operation: write.operation,
        idempotencyKey: write.idempotencyKey,
      })
      .pipe(Effect.result);
    if (Result.isFailure(result)) return { status: classifyPostDispatchWriteError(result.failure) };
    if (!result.success.ok) return { status: "failed" };
    const id = result.success.externalResultId;
    return {
      status: "sent",
      externalResultId: id ? redactSecretValues(id, secrets).trim().slice(0, 256) || null : null,
    };
  });

  const settle = Effect.fn("BotConnectionOutbox.settle")(function* (
    write: ClaimedWrite,
    result: SendResult,
  ) {
    const now = yield* DateTime.now;
    yield* repository.updateOutboxStatus(write.id, {
      expectedStatus: "sending",
      status: result.status === "retry" ? write.claimedFrom : result.status,
      externalResultId: result.status === "sent" ? result.externalResultId : null,
      nextAttemptAt: result.status === "retry" ? nextWriteAttemptAt(now, write.attempts) : null,
      now: DateTime.formatIso(now),
    });
  });

  // Protect the entire claim/settle pair. Only the potentially slow remote operation
  // is interruptible, and a lost response must never produce a second transmission.
  const drain = Effect.uninterruptibleMask((restore) =>
    Effect.gen(function* () {
      const [write] = yield* repository.claimDueOutbox(DateTime.formatIso(yield* DateTime.now), 1);
      if (!write || write.status !== "sending") return false;
      const result = yield* Effect.exit(restore(send(write).pipe(Effect.timeout("60 seconds"))));
      yield* settle(write, Exit.isSuccess(result) ? result.value : { status: "ambiguous" });
      return true;
    }),
  ).pipe(
    Effect.repeat({ while: (claimed) => claimed }),
    worker.withPermitsIfAvailable(1),
    Effect.asVoid,
    Effect.withSpan("BotConnectionOutbox.drain"),
  );
  return BotConnectionOutbox.of({ drain });
}
