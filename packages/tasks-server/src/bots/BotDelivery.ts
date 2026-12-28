import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import type { ThreadManagementService } from "../../../../apps/server/src/extensionApi.ts";

type Threads = ThreadManagementService["Service"];

/**
 * Dispatch commits before the service reads back the new turn. If that read
 * fails, look up the exact durable message instead of sending a second question
 * or settling a failed parent run. A null run id leaves the receipt pending for
 * run.created or recovery. Only a confirmed absence frees the delivery slot.
 */
export const sendBotMessage = Effect.fn("BotDelivery.send")(function* (
  threads: Threads,
  input: Parameters<Threads["sendToThread"]>[0],
) {
  const { threadId, messageId } = input;
  return yield* threads.sendToThread(input).pipe(
    Effect.map(({ run }) => run.id),
    Effect.catch((cause) =>
      Effect.gen(function* () {
        const messages = yield* threads.getMessagesById(threadId, [messageId]).pipe(Effect.option);
        const message = Option.getOrUndefined(messages)?.get(messageId);
        if (message?.runId) return message.runId;
        const records = yield* threads
          .getThreadRecords(threadId, ["runs"], {
            runForMessageId: messageId,
          })
          .pipe(Effect.option);
        const run = Option.getOrUndefined(records)?.runs.find(
          (entry) => entry.threadId === threadId && entry.userMessageId === messageId,
        );
        if (run) return run.id;
        if (
          message ||
          cause._tag === "ThreadManagementDurableRunProjectionError" ||
          Option.isNone(messages) ||
          Option.isNone(records)
        )
          return null;
        return undefined;
      }).pipe(
        Effect.filterOrFail(
          (id) => id !== undefined,
          () => cause,
        ),
      ),
    ),
  );
});
