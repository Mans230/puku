import type { Bot } from "@t3tools/tasks-contracts/v1";
import { View } from "react-native";
import { UpIcon } from "../../components/up-icons/UpIcon";
import { BotCharacter } from "./character/BotCharacter";
import type { BotCharacterState } from "./character/catalog";

/** A group's own members, with the lead in front. */
export function GroupAvatar(props: {
  readonly bots: readonly Bot[];
  readonly memberIds: readonly string[];
  readonly lead: string | null;
  readonly size: number;
  readonly compact?: boolean;
  readonly state?: BotCharacterState;
}) {
  const { bots, memberIds, lead, size } = props;
  const first = lead && memberIds.includes(lead) ? lead : memberIds[0];
  const second = memberIds.find((id) => id !== first);
  const character = (id: string) => (
    <BotCharacter
      id={id}
      appearance={bots.find((bot) => bot.agent.id === id)?.appearance}
      size={Math.round(size * (second ? (props.compact ? 0.5 : 0.62) : 0.84))}
      state={id === first ? (props.state ?? "idle") : "idle"}
    />
  );
  return (
    <View className="items-center justify-center" style={{ width: size, height: size }}>
      {first && second ? (
        <>
          <View style={{ position: "absolute", left: 0, top: size * 0.04 }}>
            {character(second)}
          </View>
          <View style={{ position: "absolute", right: 0, bottom: size * 0.04 }}>
            {character(first)}
          </View>
        </>
      ) : first ? (
        character(first)
      ) : (
        <UpIcon
          name="users"
          size={Math.round(size * 0.72)}
          tintColorClassName="accent-icon-muted"
        />
      )}
    </View>
  );
}
