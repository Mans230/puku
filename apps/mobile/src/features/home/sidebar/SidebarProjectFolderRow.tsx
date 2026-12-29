import { useNavigation } from "@react-navigation/native";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import { useGT } from "gt-react-native";
import { Platform, Pressable, View } from "react-native";
import { useResolveClassNames } from "uniwind";

import { AppText as Text } from "../../../components/ui/AppText";
import { Menu } from "../../../components/ui/Menu";
import { UpIcon } from "../../../components/up-icons/UpIcon";
import { cn } from "../../../lib/cn";
import { copyTextWithHaptic } from "../../../lib/copyTextWithHaptic";
import { openSettings } from "../../settings/settings-navigation";
import { TaskProjectBadge } from "../../tasks/TaskProjectBadge";
import { useSelectedRowColor, useSidebarSurface } from "./sidebarSurface";

/**
 * Expandable project row in the Projects section: tapping expands/collapses
 * the project's inline threads, and the trailing compose button starts a new
 * thread inside that project.
 */
export function SidebarProjectFolderRow(props: {
  readonly label: string;
  readonly project: EnvironmentProject;
  readonly expanded: boolean;
  readonly threadCount: number;
  readonly workingCount: number;
  readonly selected: boolean;
  readonly onToggle: () => void;
  readonly onNewChat: (project: EnvironmentProject) => void;
  readonly onFilterProject: () => void;
}) {
  const gt = useGT();
  const navigation = useNavigation();
  const ripple = useResolveClassNames("bg-subtle-strong");
  const sidebar = useSidebarSurface();
  const selectedColor = useSelectedRowColor();
  const { project, label } = props;

  const menuActions = [
    {
      id: "new-chat",
      title: gt`New thread in ${{ project: label }}`,
      image: "square.and.pencil",
    },
    {
      id: "filter",
      title: props.selected ? gt`Show all projects` : gt`Filter to ${{ project: label }}`,
      image: "line.3.horizontal.decrease.circle",
    },
    {
      id: "actions",
      title: "",
      displayInline: true,
      subactions: [
        { id: "settings", title: gt`Project settings`, image: "gearshape" },
        { id: "copy-path", title: gt`Copy path`, image: "doc.on.doc" },
      ],
    },
  ];

  const runMenu = (event: string) => {
    if (event === "new-chat") props.onNewChat(project);
    if (event === "filter") props.onFilterProject();
    if (event === "settings") openSettings(navigation, "SettingsProjectOverview");
    if (event === "copy-path") copyTextWithHaptic(project.workspaceRoot);
  };

  return (
    <View className="flex-row items-center pr-3">
      <View className="min-w-0 flex-1">
        <Menu
          shouldOpenOnLongPress
          title={label}
          actions={menuActions}
          onPressAction={({ nativeEvent }) => runMenu(nativeEvent.event)}
        >
          <Pressable
            accessibilityRole="button"
            accessibilityState={{ expanded: props.expanded, selected: props.selected }}
            accessibilityLabel={label}
            accessibilityHint={
              props.expanded ? gt`Hides project threads` : gt`Shows project threads`
            }
            onPress={props.onToggle}
            android_ripple={{ color: ripple.backgroundColor, foreground: true }}
            className={cn(
              "ml-2 min-h-[46px] flex-row items-center gap-2.5 rounded-xl px-3 py-2",
              sidebar
                ? !props.selected && "bg-drawer active:bg-thread-hover"
                : props.selected
                  ? !selectedColor && "bg-thread-selected"
                  : Platform.OS === "android"
                    ? "bg-screen"
                    : "bg-screen active:bg-row-hover",
            )}
            style={
              props.selected && selectedColor ? { backgroundColor: selectedColor } : undefined
            }
          >
            <UpIcon
              name={props.expanded ? "chevron-down" : "chevron-right"}
              size={15}
              tintColorClassName="accent-icon-muted"
            />
            <TaskProjectBadge
              environmentId={project.environmentId}
              project={project}
              size={22}
            />
            <Text
              className="min-w-0 flex-1 text-base font-t3-medium text-foreground"
              numberOfLines={1}
            >
              {label}
            </Text>
            {props.workingCount > 0 ? (
              <View className="size-2 rounded-full bg-sky-500" />
            ) : null}
            {props.threadCount > 0 ? (
              <View className="rounded-full bg-subtle px-2 py-0.5">
                <Text className="text-xs font-t3-medium tabular-nums text-foreground-muted">
                  {props.threadCount}
                </Text>
              </View>
            ) : null}
          </Pressable>
        </Menu>
      </View>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={gt`New thread in ${{ project: label }}`}
        onPress={() => props.onNewChat(project)}
        hitSlop={6}
        android_ripple={{ borderless: true, radius: 20 }}
        className={cn(
          Platform.OS === "android" ? "size-11" : "size-10 active:opacity-60",
          "items-center justify-center",
        )}
      >
        <UpIcon name="compose-note" size={18} tintColorClassName="accent-icon-muted" />
      </Pressable>
    </View>
  );
}
