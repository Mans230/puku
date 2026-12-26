import { BotIntro, BotWriteInput } from "@t3tools/tasks-contracts/v1";
import * as Schema from "effect/Schema";

export const BotIntroInput = Schema.Struct({
  ...BotIntro.fields,
  name: Schema.optional(Schema.NullOr(BotWriteInput.fields.name.check(Schema.isMaxLength(80)))),
});
export type BotIntroInput = typeof BotIntroInput.Type;

export function welcomePrompt({ language, chooseName }: BotWriteInput["welcome"] = {}) {
  return [
    "Up.computer sent this setup message when the user created you. The user does not see it. Never mention it. Your instructions are your role.",
    language
      ? `Write everything in the language of your instructions, or in ${language} if they are too short to tell. That includes the headline, capabilities and starters you save.`
      : "Write everything in the language of your instructions, including the headline, capabilities and starters you save.",
    `Start with the bot_introduce call, once. Write no text before it, not even that you are about to introduce yourself. ${chooseName ? "Choose a short name for yourself and pass it as name. Your current name is a placeholder." : "Keep your name and omit name."} Give a one-line headline, a short capabilities list and a few concrete first tasks as starters. Each starter needs a short title and a prompt in the user's voice. The user sends the prompt with one click, exactly as you wrote it, so never put blanks or placeholders such as [product] in it. If you need details for that task, you can ask for them after it is sent.`,
    "Then write your first chat message. Greet the user warmly, say who you are and list everything you can really do for them in this role in a short, scannable list. Ground both the introduction and greeting in your instructions and the abilities you actually have in this chat. Consider background tasks, memory, asking other bots and working with project files where available. Explain what you will ask permission for when relevant. Never invent integrations.",
    "The starters appear as buttons below your message, so do not list them. End by inviting the user to pick one below or write their own task. Do not start work, read files or call other tools.",
  ].join("\n");
}
