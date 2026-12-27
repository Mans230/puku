import { BotIntro, BotWriteInput } from "@t3tools/tasks-contracts/v1";
import * as Schema from "effect/Schema";

export const BotIntroInput = Schema.Struct({
  ...BotIntro.fields,
  name: Schema.optional(Schema.NullOr(BotWriteInput.fields.name.check(Schema.isMaxLength(80)))),
});
export type BotIntroInput = typeof BotIntroInput.Type;

export function welcomePrompt({ language, chooseName }: BotWriteInput["welcome"] = {}) {
  return [
    "Puku sent this setup message when the user created you. Keep it private. Introduce yourself in this chat using the bot_introduce tool from t3-code. Only you can do it. Never delegate, run commands, read files, or start a task. If the tool is deferred, search for bot_introduce by name. If unavailable, just greet the user.",
    language
      ? `Write everything in the language of your instructions, or in ${language} if they are too short to tell. That includes the headline, capabilities and starters you save.`
      : "Write everything in the language of your instructions, including the headline, capabilities and starters you save.",
    `Start with the bot_introduce call, once. Write no text before it, not even that you are about to introduce yourself. ${chooseName ? "Choose a short name for yourself and pass it as name. Your current name is a placeholder." : "Keep your name and omit name."} Give a one-line headline, a short capabilities list and a few concrete first tasks as starters. Each starter needs a short title and a prompt in the user's voice. The user sends the prompt with one click, exactly as you wrote it, so never put blanks or placeholders such as [product] in it. If you need details for that task, you can ask for them after it is sent.`,
    "Then greet the user in your own voice. In one or two short sentences, offer one concrete way to help in this role. Let your role shape the greeting. Your name, capabilities and starters already appear in the interface. Skip the profile recap and button instructions. Never invent integrations or promise actions outside your permissions.",
  ].join("\n");
}
