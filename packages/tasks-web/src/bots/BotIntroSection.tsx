import { useNavigate } from "@tanstack/react-router";
import { englishLanguageName } from "@t3tools/client-runtime/locales";
import type { EnvironmentId } from "@t3tools/contracts";
import { BOTS_RPC_METHODS, type Bot } from "@t3tools/tasks-contracts/v1";
import { useGT, useLocale } from "gt-react";
import { useRef } from "react";

import { SettingsSection } from "../../../../apps/web/src/components/settings/settingsLayout.tsx";
import { Button } from "../../../../apps/web/src/components/ui/button.tsx";
import { useExperimentalFeatureRpcPermission } from "../../../../apps/web/src/extensionApi.ts";
import { randomUUID } from "../../../../apps/web/src/lib/utils.ts";
import { readTasksWebClient } from "../environmentApi.ts";
import { useBotAction } from "./BotGroupDialogs.tsx";

/** What the bot said it can do, in its own words, and the way to ask it again. */
export function BotIntroSection({
  bot,
  environmentId,
  archived,
  beforeIntroduce,
}: {
  readonly bot: Bot;
  readonly environmentId: EnvironmentId;
  readonly archived: boolean;
  /** Saves edits first, so the bot introduces itself by them; false if that failed, already reported. */
  readonly beforeIntroduce: () => Promise<boolean>;
}) {
  const gt = useGT();
  const locale = useLocale();
  const navigate = useNavigate();
  const { busy, run, error } = useBotAction();
  const requestId = useRef<string | null>(null);
  const permitted = useExperimentalFeatureRpcPermission(environmentId, BOTS_RPC_METHODS.introduce);
  const { intro } = bot;
  // An older server has no introductions to show or ask for.
  if (intro === undefined) return null;
  const introduce = () =>
    void run(async () => {
      if (!(await beforeIntroduce())) return;
      // A lost response must not start another turn when the person asks again.
      requestId.current ??= randomUUID();
      await readTasksWebClient(environmentId).bots.introduce({
        agentId: bot.agent.id,
        requestId: requestId.current,
        language: englishLanguageName(locale),
      });
      requestId.current = null;
      await navigate({
        to: "/$environmentId/$threadId",
        params: { environmentId, threadId: bot.threadId },
      });
    });
  return (
    <SettingsSection title={gt`What it can do`}>
      <div className="grid gap-3 px-3 py-3 text-sm sm:px-4">
        {intro ? (
          <>
            <p className="font-medium wrap-anywhere">{intro.headline}</p>
            <ul className="list-disc space-y-1 pl-5 text-muted-foreground wrap-anywhere">
              {intro.capabilities.map((capability) => (
                <li key={capability}>{capability}</li>
              ))}
            </ul>
          </>
        ) : (
          <p className="text-muted-foreground">{gt`This bot hasn't introduced itself yet.`}</p>
        )}
        {error}
        <div>
          <Button
            size="sm"
            variant="outline"
            disabled={!permitted || archived || busy}
            onClick={introduce}
          >
            {intro ? gt`Introduce again` : gt`Ask it to introduce itself`}
          </Button>
        </div>
      </div>
    </SettingsSection>
  );
}
