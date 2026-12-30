import {
  BotConnectionOutboxId,
  BotConnectionOutboxSummary,
  type BotConnectionId,
  type TaskAgentId,
} from "@t3tools/tasks-contracts/v1";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as Schema from "effect/Schema";

import * as Audit from "./BotConnectionAudit.ts";
import type { BrokerOutboxRow, BrokerRepository } from "./BotConnectionBroker.ts";

export class BotConnectionApprovalError extends Schema.TaggedError<BotConnectionApprovalError>()(
  "BotConnectionApprovalError",
  { code: Audit.AuditCode, cause: Schema.optionalKey(Audit.BotConnectionAuditError) },
) {
  override get message() {
    return `Bot connection action could not be completed (${this.code}).`;
  }
}

const isApprovalError = Schema.is(BotConnectionApprovalError);

type ApprovalRequest = Pick<
  BotConnectionOutboxSummary,
  "connectionId" | "operation" | "idempotencyKey"
> &
  Partial<Pick<BotConnectionOutboxSummary, "deliveryId" | "originRunId">> & {
    readonly requestArgs: Readonly<Record<string, unknown>>;
  };

export interface ApprovalDecision {
  readonly outboxId: BotConnectionOutboxId;
  readonly agentId: TaskAgentId;
  readonly expectedConnectionId: BotConnectionId;
}

type DecisionEffect = Effect.Effect<BotConnectionOutboxSummary, BotConnectionApprovalError>;

type ApprovalRepository = Pick<
  BrokerRepository,
  | "getConnectionForAgent"
  | "insertOutboxIfNew"
  | "getOutbox"
  | "transitionOutbox"
  | "withTransaction"
>;

type Reservation =
  | {
      readonly outboxId: BotConnectionOutboxId;
      readonly status: "awaiting-approval";
    }
  | {
      readonly outboxId: BotConnectionOutboxId;
      readonly status: "sent";
      readonly externalResultId: string | null;
    };

export class BotConnectionApprovals extends Context.Service<
  BotConnectionApprovals,
  {
    readonly requestApproval: (
      input: ApprovalRequest,
    ) => Effect.Effect<Reservation, BotConnectionApprovalError>;
    readonly approveAction: (input: ApprovalDecision) => DecisionEffect;
    readonly rejectAction: (input: ApprovalDecision) => DecisionEffect;
  }
>()("@t3tools/tasks-server/botConnections/BotConnectionApprovals") {}

const summarize = Schema.decodeEffect(BotConnectionOutboxSummary);
const storageError = () => new BotConnectionApprovalError({ code: "STORE_ERROR" });

// Give the synchronous sender one lease to claim its row. If it exits before
// claiming, the normal recovery worker will see the row when this deadline passes.
const recoverAfter = (now: DateTime.Utc) => DateTime.formatIso(DateTime.add(now, { minutes: 1 }));

// Only the winning insert may start an automatic send. A retry can observe a
// previous receipt or a pending decision, but cannot take over an existing write.
export const reserveWrite = Effect.fn("BotConnectionApprovals.reserveWrite")(function* (
  repository: Pick<ApprovalRepository, "insertOutboxIfNew">,
  input: ApprovalRequest,
  status: "pending" | "awaiting-approval",
): Effect.fn.Return<
  Reservation | { readonly status: "pending"; readonly outboxId: BotConnectionOutboxId },
  BotConnectionApprovalError
> {
  const now = yield* DateTime.now;
  const { inserted, outbox } = yield* repository
    .insertOutboxIfNew({
      id: BotConnectionOutboxId.make(SecureRandom.uuidV4Unsafe()),
      connectionId: input.connectionId,
      deliveryId: input.deliveryId ?? null,
      originRunId: input.originRunId ?? null,
      operation: input.operation,
      idempotencyKey: input.idempotencyKey,
      requestArgs: input.requestArgs,
      status,
      nextAttemptAt: status === "pending" ? recoverAfter(now) : null,
      now: DateTime.formatIso(now),
    })
    .pipe(Effect.mapError(storageError));
  if (
    outbox.connectionId !== input.connectionId ||
    outbox.operation !== input.operation ||
    outbox.deliveryId !== (input.deliveryId ?? null) ||
    (outbox.status === "awaiting-approval" && outbox.originRunId !== (input.originRunId ?? null)) ||
    outbox.idempotencyKey !== input.idempotencyKey ||
    !Equal.equals(outbox.requestArgs, input.requestArgs)
  ) {
    return yield* new BotConnectionApprovalError({ code: "IDEMPOTENCY_CONFLICT" });
  }
  const outboxId = outbox.id;
  switch (outbox.status) {
    case "sent":
      return { status: "sent", outboxId, externalResultId: outbox.externalResultId };
    case "awaiting-approval":
      return { status: "awaiting-approval", outboxId };
    case "ambiguous":
      return yield* new BotConnectionApprovalError({ code: "WRITE_AMBIGUOUS" });
    case "rejected":
      return yield* new BotConnectionApprovalError({ code: "WRITE_REJECTED" });
    case "failed":
      return yield* new BotConnectionApprovalError({ code: "WRITE_FAILED" });
    case "pending":
      if (inserted && status === "pending") return { status: "pending", outboxId };
  }
  return yield* new BotConnectionApprovalError({ code: "WRITE_IN_PROGRESS" });
});

export const makeBotConnectionApprovals = (deps: {
  readonly repository: ApprovalRepository;
  readonly audit: Audit.BotConnectionAudit["Service"];
  readonly executeApproved: (outbox: BrokerOutboxRow, agentId: TaskAgentId) => DecisionEffect;
}) => {
  const { repository, audit } = deps;
  const requestApproval = Effect.fn("BotConnectionApprovals.requestApproval")(function* (
    input: ApprovalRequest,
  ) {
    const result = yield* reserveWrite(repository, input, "awaiting-approval");
    if (result.status === "pending")
      return yield* new BotConnectionApprovalError({ code: "APPROVAL_STALE" });
    return result;
  });

  const decide = Effect.fn("BotConnectionApprovals.decide")(function* (
    input: ApprovalDecision,
    status: "approved" | "rejected",
  ) {
    const { outboxId, expectedConnectionId, agentId } = input;
    const connection = yield* repository
      .getConnectionForAgent(agentId, expectedConnectionId)
      .pipe(Effect.mapError(storageError));
    if (
      !connection ||
      connection.id !== expectedConnectionId ||
      connection.agentId !== agentId ||
      (status === "approved" && !connection.enabled)
    ) {
      return yield* new BotConnectionApprovalError({ code: "APPROVAL_DENIED" });
    }
    const row = yield* repository.getOutbox(outboxId).pipe(Effect.mapError(storageError));
    if (
      !row ||
      row.connectionId !== connection.id ||
      row.id !== outboxId ||
      row.status !== "awaiting-approval"
    ) {
      return yield* new BotConnectionApprovalError({ code: "APPROVAL_STALE" });
    }
    const now = yield* DateTime.now;
    const updated = yield* repository
      .withTransaction(
        Effect.gen(function* () {
          const updated = yield* repository
            .transitionOutbox({
              outboxId,
              connectionId: connection.id,
              expectedStatus: "awaiting-approval",
              status,
              nextAttemptAt: status === "approved" ? recoverAfter(now) : null,
              now: DateTime.formatIso(now),
            })
            .pipe(Effect.mapError(storageError));
          if (!updated) return yield* new BotConnectionApprovalError({ code: "APPROVAL_STALE" });
          yield* audit
            .record({
              agentId,
              connectionId: connection.id,
              action: status === "approved" ? "approveAction" : "rejectAction",
              threadId: null,
              runId: row.originRunId,
              outcome: status,
            })
            .pipe(
              Effect.mapError(
                (cause) => new BotConnectionApprovalError({ code: "AUDIT_ERROR", cause }),
              ),
            );
          return updated;
        }),
      )
      .pipe(Effect.mapError((error) => (isApprovalError(error) ? error : storageError())));
    const result = status === "approved" ? yield* deps.executeApproved(updated, agentId) : updated;
    return yield* summarize(result).pipe(Effect.mapError(storageError));
  });
  return BotConnectionApprovals.of({
    requestApproval,
    approveAction: Effect.fn("BotConnectionApprovals.approveAction")((input) =>
      decide(input, "approved"),
    ),
    rejectAction: Effect.fn("BotConnectionApprovals.rejectAction")((input) =>
      decide(input, "rejected"),
    ),
  });
};
