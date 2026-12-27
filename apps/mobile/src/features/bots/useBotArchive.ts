import type { EnvironmentId } from "@t3tools/contracts";
import { isUnknownMethodError } from "@t3tools/tasks-client/rpc";
import type { Bot } from "@t3tools/tasks-contracts/v1";
import { useGT } from "gt-react-native";
import { useRef, useState } from "react";

import * as Dialog from "../../components/ui/Dialog";
import { readTasksClient } from "../tasks/tasksRpc";
import { botLists } from "./botsData";

export function useBotArchive(environmentId: EnvironmentId, bot: Bot | undefined) {
  const gt = useGT();
  const [busy, setBusy] = useState(false);
  const pending = useRef(false);
  const setArchived = async (archived: boolean) => {
    if (!bot || pending.current) return;
    pending.current = true;
    setBusy(true);
    try {
      await readTasksClient(environmentId).bots.setArchived({ agentId: bot.agent.id, archived });
    } catch (cause) {
      Dialog.alert(
        archived ? gt`Couldn't archive the bot` : gt`Couldn't unarchive the bot`,
        isUnknownMethodError(cause)
          ? gt`This app needs a newer version of ${{ product: "Puku" }} on this machine.`
          : cause instanceof Error
            ? cause.message
            : String(cause),
      );
    }
    botLists.refreshEnvironment(environmentId);
    pending.current = false;
    setBusy(false);
  };
  const label = gt({ context: "button that archives a bot" })`Archive`;
  const routineNotice = gt`Its routines pause until you resume them.`;
  const archive = () => {
    if (!bot || busy) return;
    void Dialog.confirm({
      title: gt`Archive ${{ name: bot.agent.name }}?`,
      message: [
        gt`It starts no new work, and its tasks wait.`,
        routineNotice,
        gt`Find it in Settings, Archive.`,
      ].join(" "),
      confirmText: label,
      onConfirm: () => void setArchived(true),
    });
  };
  return { archive, unarchive: () => void setArchived(false), label, busy, routineNotice };
}
