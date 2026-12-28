import { DEFAULT_RUNTIME_MODE } from "@t3tools/contracts";
import {
  botEditsToWrite,
  endBotEditSave,
  reconcileBotEdits,
  shownBotText,
  type BotEditState,
} from "@t3tools/tasks-client/bots/botForm";
import { defaultBotAppearance, type Bot } from "@t3tools/tasks-contracts/v1";
import { useState, useSyncExternalStore } from "react";

/**
 * What the user changed in an open bot settings sheet, by sheet. Kept outside the sheet because
 * its Model row opens the model picker as a sheet of its own, which edits the same form.
 * A field left out follows the saved bot or the default.
 */
export type BotFormChanges = BotEditState["changes"];

const NO_CHANGES: BotFormChanges = {};
const NO_FORM: BotEditState = { changes: NO_CHANGES, sent: NO_CHANGES };
const forms = new Map<string, BotEditState>();
const listeners = new Set<() => void>();

/** Stores a form without the changes that leave nothing to show or save. */
function setForm(key: string, form: BotEditState) {
  forms.set(key, form);
  for (const listener of listeners) listener();
}

export function changeBotForm(key: string, patch: BotFormChanges) {
  const form = forms.get(key) ?? NO_FORM;
  setForm(key, reconcileBotEdits({ ...form, changes: { ...form.changes, ...patch } }));
}

/** Follows the loaded bot: releases the fields it acknowledges and keeps typing that overtook a save. */
export function syncBotForm(key: string, bot: Bot) {
  setForm(
    key,
    reconcileBotEdits(
      forms.get(key) ?? NO_FORM,
      {
        name: bot.agent.name,
        instructions: bot.agent.config.instructions,
        appearance: bot.appearance ?? defaultBotAppearance(bot.agent.id),
        selection: bot.agent.config.modelSelection,
        projectId: bot.projectId,
        runtimeMode: bot.agent.config.runtimeMode ?? DEFAULT_RUNTIME_MODE,
        memoryMode: bot.memoryMode ?? "upcomputer",
        memoryReview: bot.memoryReview,
      },
      bot.agent.updatedAt,
    ),
  );
}

/** Runs a save of `changes` and remembers them as sent. A refused save sent nothing. */
export async function saveBotForm(
  key: string,
  changes: BotFormChanges,
  save: (fields: BotFormChanges) => Promise<Bot | void>,
) {
  const before = forms.get(key);
  const writing = { ...(before ? botEditsToWrite({ ...before, changes }) : changes) };
  if (before) {
    for (const field of Object.keys(writing) as Array<keyof BotFormChanges>) {
      if (!(field in before.changes)) delete writing[field];
    }
  }
  if (Object.keys(writing).length === 0) return;
  if (before) forms.set(key, { ...before, writing });
  let succeeded = false;
  let updatedAt: string | undefined;
  try {
    const saved = await save(writing);
    updatedAt = saved?.agent.updatedAt;
    succeeded = true;
  } finally {
    // The sheet may have closed meanwhile, which forgot its form.
    const form = forms.get(key);
    if (form?.writing === writing)
      setForm(key, endBotEditSave(form, writing, succeeded, updatedAt));
  }
}

export function forgetBotForm(key: string) {
  if (forms.delete(key)) for (const listener of listeners) listener();
}

const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => listeners.delete(listener);
};

export function useBotFormChanges(key: string): BotFormChanges {
  const read = () => (forms.get(key) ?? NO_FORM).changes;
  return useSyncExternalStore(subscribe, read, read);
}

/** The loaded bot's values with the changes over them; for a new bot, only the changes. */
export function useBotFormValues(key: string): BotFormChanges {
  const read = () => forms.get(key) ?? NO_FORM;
  const { saved, changes } = useSyncExternalStore(subscribe, read, read);
  return { ...saved, ...changes };
}

/** Leave spaces in the field while typing, even when they are the only unsaved change. */
export function useBotTextField(text: string, onChange: (text: string) => void) {
  const [typed, setTyped] = useState(text);
  return {
    value: shownBotText(typed, text),
    onChangeText: (next: string) => {
      setTyped(next);
      onChange(next);
    },
  };
}
