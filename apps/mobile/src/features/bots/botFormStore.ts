import { DEFAULT_RUNTIME_MODE } from "@t3tools/contracts";
import { pendingBotEdits, type BotForm } from "@t3tools/tasks-client/bots/botForm";
import { defaultBotAppearance, type Bot } from "@t3tools/tasks-contracts/v1";
import { useCallback, useSyncExternalStore } from "react";

/**
 * What the user changed in an open bot settings sheet, by sheet. Kept outside the sheet because
 * its Model row opens the model picker as a sheet of its own, which edits the same form.
 * A field left out follows the saved bot or the default.
 */
export type BotFormChanges = Partial<Omit<BotForm, "id" | "threadId" | "welcome">>;

const NO_CHANGES: BotFormChanges = {};
const forms = new Map<string, BotFormChanges>();
const listeners = new Set<() => void>();

export function changeBotForm(key: string, patch: BotFormChanges) {
  forms.set(key, { ...forms.get(key), ...patch });
  for (const listener of listeners) listener();
}

/** Keep typing that overtook an earlier save, and release fields the computer has acknowledged. */
export function syncBotForm(key: string, bot: Bot) {
  const changes = forms.get(key);
  if (!changes) return;
  const pending = pendingBotEdits(changes, {
    name: bot.agent.name,
    instructions: bot.agent.config.instructions,
    appearance: bot.appearance ?? defaultBotAppearance(bot.agent.id),
    selection: bot.agent.config.modelSelection,
    projectId: bot.projectId,
    runtimeMode: bot.agent.config.runtimeMode ?? DEFAULT_RUNTIME_MODE,
    memoryMode: bot.memoryMode ?? "upcomputer",
    memoryReview: bot.memoryReview,
  });
  if (Object.keys(pending).length === Object.keys(changes).length) return;
  forms.set(key, pending);
  for (const listener of listeners) listener();
}

export function forgetBotForm(key: string) {
  if (forms.delete(key)) for (const listener of listeners) listener();
}

export function useBotFormChanges(key: string): BotFormChanges {
  const subscribe = useCallback((listener: () => void) => {
    listeners.add(listener);
    return () => listeners.delete(listener);
  }, []);
  const read = () => forms.get(key) ?? NO_CHANGES;
  return useSyncExternalStore(subscribe, read, read);
}
