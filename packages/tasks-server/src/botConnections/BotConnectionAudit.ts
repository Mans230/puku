import { BotConnectionAuditId, BotConnectionAuditEntry } from "@t3tools/tasks-contracts/v1";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

const AuditAction = Schema.Literals([
  "listConnections",
  "searchOperations",
  "describeOperation",
  "invokeOperation",
  "replyInbound",
  "approveAction",
  "rejectAction",
]);

// Driver and remote errors can put arbitrary text (including credentials) in their code.
export const AuditCode = Schema.Literals([
  "CALLER_DENIED",
  "BOT_ARCHIVED",
  "CONNECTION_DENIED",
  "CONNECTION_DISABLED",
  "CROSS_BOT_DENIED",
  "SCOPE_DENIED",
  "OPERATION_DENIED",
  "DESTINATION_DENIED",
  "WRITES_DENIED",
  "REPLY_DENIED",
  "APPROVAL_DENIED",
  "APPROVAL_STALE",
  "INVALID_REQUEST",
  "LEASE_REVOKED",
  "LEASE_EXPIRED",
  "IDEMPOTENCY_CONFLICT",
  "WRITE_IN_PROGRESS",
  "WRITE_REJECTED",
  "WRITE_FAILED",
  "WRITE_AMBIGUOUS",
  "STORE_ERROR",
  "AUDIT_ERROR",
  "CREDENTIAL_ERROR",
  "DRIVER_ERROR",
  "UNEXPECTED_ERROR",
]);

const isAction = Schema.is(AuditAction);
const isCode = Schema.is(AuditCode);
const isEntry = Schema.is(BotConnectionAuditEntry);

export const safeAuditCode = (value: string): typeof AuditCode.Type => {
  const code = value.trim().slice(0, 128);
  return isCode(code) ? code : "UNEXPECTED_ERROR";
};

type AuditInput = Pick<
  BotConnectionAuditEntry,
  "agentId" | "connectionId" | "threadId" | "runId" | "outcome"
> & {
  readonly action: typeof AuditAction.Type;
  readonly errorCode?: string | null;
};

export class BotConnectionAuditError extends Schema.TaggedError<BotConnectionAuditError>()(
  "BotConnectionAuditError",
  { cause: Schema.optionalKey(Schema.Literal("[REDACTED]")) },
) {
  override get message() {
    return "Could not record bot connection activity.";
  }
}

export class BotConnectionAudit extends Context.Service<
  BotConnectionAudit,
  { readonly record: (input: AuditInput) => Effect.Effect<void, BotConnectionAuditError> }
>()("@t3tools/tasks-server/botConnections/BotConnectionAudit") {}

export const makeBotConnectionAudit = (repository: {
  readonly appendAudit: (entry: BotConnectionAuditEntry) => Effect.Effect<unknown, Error>;
}) => {
  const record: BotConnectionAudit["Service"]["record"] = Effect.fn("BotConnectionAudit.record")(
    function* (input) {
      if (!isAction(input.action)) return yield* new BotConnectionAuditError({});
      const entry: BotConnectionAuditEntry = {
        id: BotConnectionAuditId.make(SecureRandom.uuidV4Unsafe()),
        agentId: input.agentId,
        connectionId: input.connectionId,
        threadId: input.threadId,
        runId: input.runId?.trim().slice(0, 128) || null,
        action: input.action,
        outcome: input.outcome,
        errorCode: input.errorCode == null ? null : safeAuditCode(input.errorCode),
        createdAt: DateTime.formatIso(yield* DateTime.now),
      };
      if (!isEntry(entry)) return yield* new BotConnectionAuditError({});
      yield* repository
        .appendAudit(entry)
        .pipe(Effect.mapError(() => new BotConnectionAuditError({ cause: "[REDACTED]" })));
    },
  );
  return BotConnectionAudit.of({ record });
};
