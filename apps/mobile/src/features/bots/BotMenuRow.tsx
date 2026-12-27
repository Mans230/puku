import { Keyboard, Pressable, View } from "react-native";

import { AppText as Text } from "../../components/ui/AppText";
import { Menu } from "../../components/ui/Menu";
import { UpIcon, type UpIconName } from "../../components/up-icons/UpIcon";
import { cn } from "../../lib/cn";

export function BotMenuRow(props: {
  readonly title: string;
  readonly description?: string;
  readonly value: string;
  readonly icon?: UpIconName;
  readonly leading?: UpIconName;
  readonly stacked?: boolean;
  readonly disabled?: boolean;
  readonly options: ReadonlyArray<{
    readonly id: string;
    readonly title: string;
    readonly subtitle?: string;
    readonly image?: string;
  }>;
  readonly selected: string;
  readonly onSelect: (id: string) => void;
}) {
  const row = (
    <View
      className={cn(
        "min-h-14 px-4 py-3",
        props.stacked ? "gap-2" : "flex-row items-center gap-3",
        props.disabled && "opacity-45",
      )}
    >
      {props.leading ? (
        <UpIcon name={props.leading} size={22} tintColorClassName="accent-icon-muted" />
      ) : null}
      <View className={cn("min-w-0 gap-0.5", !props.stacked && "flex-1")}>
        <Text className="text-base text-foreground">{props.title}</Text>
        {props.description ? (
          <Text className="text-sm text-foreground-muted">{props.description}</Text>
        ) : null}
      </View>
      <View
        className={cn(
          "flex-row items-center gap-1.5",
          props.stacked ? "justify-between" : "max-w-[55%] shrink",
        )}
      >
        {props.icon ? (
          <UpIcon name={props.icon} size={18} tintColorClassName="accent-icon-muted" />
        ) : null}
        <Text
          className="shrink text-base text-foreground-muted"
          numberOfLines={props.stacked ? 4 : 1}
        >
          {props.value}
        </Text>
        <UpIcon name="chevrons-up-down" size={16} tintColorClassName="accent-chevron" />
      </View>
    </View>
  );
  if (props.disabled) return row;
  return (
    <Menu
      title={props.title}
      actions={props.options.map((option) => ({
        id: option.id,
        title: option.title,
        ...(option.subtitle ? { subtitle: option.subtitle } : {}),
        ...(option.image ? { image: option.image } : {}),
        state: option.id === props.selected ? "on" : "off",
      }))}
      onPressAction={({ nativeEvent }) => props.onSelect(nativeEvent.event)}
      onOpenMenu={() => Keyboard.dismiss()}
    >
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={`${props.title}, ${props.value}`}
        className="active:bg-subtle"
      >
        {row}
      </Pressable>
    </Menu>
  );
}
