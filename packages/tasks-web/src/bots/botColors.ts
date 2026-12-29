import { themeColorWithContrast } from "@t3tools/shared/mobileTheme";
import { defaultBotAppearance, type BotAppearance } from "@t3tools/tasks-contracts/v1";
import type { CSSProperties } from "react";

import { botColors } from "../../../../apps/web/src/components/bot-character-configurable/catalog.ts";

/** Accent fill hex for a bot's bubble in group chats. Names use `botNameStyle`. */
export function botAccentColor(agentId: string, appearance?: BotAppearance | null): string {
  const resolved = appearance ?? defaultBotAppearance(agentId);
  return botColors.find((entry) => entry.id === resolved.color)?.fill ?? "#7d8085";
}

// The surfaces closest to small text in each appearance; the real ones only add contrast.
const NAME_SURFACES = { light: ["#ebebf0"], dark: ["#2c2c2e"] };

/** Goes with `botNameStyle`, which sets both colors. */
export const BOT_NAME_CLASS = "text-(--bot-name) dark:text-(--bot-name-dark)";

export const botNameStyle = (accent: string) =>
  ({
    "--bot-name": themeColorWithContrast(accent, NAME_SURFACES.light),
    "--bot-name-dark": themeColorWithContrast(accent, NAME_SURFACES.dark),
  }) as CSSProperties;
