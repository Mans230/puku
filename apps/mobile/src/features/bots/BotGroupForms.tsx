import { useNavigation, usePreventRemove } from "@react-navigation/native";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts";
import { sameGroup } from "@t3tools/tasks-client/bots/groupList";
import {
  defaultBotGroupSettings,
  validGroupFolders,
  type Bot,
  type BotGroup,
  type BotGroupAction,
  type BotGroupWriteInput,
  type TaskAgentId,
} from "@t3tools/tasks-contracts/v1";
import { useGT } from "gt-react-native";
import { useState } from "react";
import { Keyboard, Platform, Pressable, View } from "react-native";

import { AppBar } from "../../components/ui/AppBar";
import { AppText as Text, AppTextInput as TextInput } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import * as Dialog from "../../components/ui/Dialog";
import { FitSheet } from "../../components/ui/FitSheet";
import { ListActionRow } from "../../components/ui/ListActionRow";
import { ListRow } from "../../components/ui/ListRow";
import { ListSection } from "../../components/ui/ListSection";
import { SheetHeader } from "../../components/ui/SheetHeader";
import { UpIcon } from "../../components/up-icons/UpIcon";
import { useHardwareBack } from "../../lib/backHandler";
import { cn } from "../../lib/cn";
import { uuidv4 } from "../../lib/uuid";
import { BotMenuRow } from "./BotMenuRow";
import { BotRoutines } from "./BotRoutines";
import { GroupAvatar } from "./GroupAvatar";
import {
  currentMembers,
  groupWriteInput,
  MAX_GROUP_MEMBERS,
  mergeGroupEdits,
  mergeGroupSettings,
  projectBots,
  toggleMember,
} from "./botGroups";
import { BotCharacter } from "./character/BotCharacter";

type Section = "info" | "members" | "memories" | "routines" | "folders";
const divider = <View className="ml-4 border-t border-border-subtle" />;

export function BotGroupEditor(props: {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly projects: readonly { readonly id: ProjectId; readonly title: string }[];
  readonly onProject: (id: string) => void;
  readonly bots: readonly Bot[];
  readonly group: BotGroup | undefined;
  readonly latest: BotGroup | null | undefined;
  readonly busy: boolean;
  readonly disabled: boolean;
  readonly error: string | null;
  readonly onRetry: () => void;
  readonly finished: () => boolean;
  readonly onReviewed: () => void;
  readonly onSave: (input: BotGroupWriteInput) => void;
  readonly onAction: (action: BotGroupAction) => void;
  readonly onDelete: (id: string) => void;
}) {
  const gt = useGT();
  const navigation = useNavigation();
  const { bots, busy, disabled, latest, environmentId } = props;
  const [section, setSection] = useState<Section>("info");
  const [group, setGroup] = useState(props.group);
  const [id, setId] = useState(() => group?.id ?? uuidv4());
  const [name, setName] = useState(group?.name ?? "");
  const [description, setDescription] = useState(group?.description ?? "");
  const [settings, setSettings] = useState(group?.settings ?? defaultBotGroupSettings);
  const [folders, setFolders] = useState(() => settings.folders.join("\n"));
  const [selection, setSelection] = useState<Pick<BotGroup, "memberIds" | "presidentId">>(() => ({
    memberIds: group?.memberIds ?? [],
    presidentId: group?.presidentId ?? null,
  }));
  const active = projectBots(bots, props.projectId);
  const members = currentMembers(selection, active, group);
  const selected = active.filter((bot) => members.memberIds.includes(bot.agent.id));
  const inactive = (group?.memberIds ?? []).filter(
    (id) => !active.some((bot) => bot.agent.id === id),
  );
  const changed = group && latest !== undefined && group.updatedAt !== latest?.updatedAt;
  const memberName = (id: TaskAgentId) => bots.find((bot) => bot.agent.id === id)?.agent.name ?? id;
  const president = selected.find((bot) => bot.agent.id === members.presidentId);
  const editable = !busy && !disabled;
  const paths = [
    ...new Set(
      folders
        .split("\n")
        .map((line) => line.trim())
        .filter(Boolean),
    ),
  ];
  const draft = { ...settings, folders: paths };
  const validPaths = validGroupFolders(paths);
  const pathsWarning = gt`Use up to 12 paths inside this project, each 500 characters or fewer.`;
  const dirty = !sameGroup(group, { name, description, settings: draft, ...selection });
  const [threadId] = useState(props.group?.threadId);
  const replaced = group && latest !== undefined && latest?.threadId !== threadId;
  const canAct = editable && !changed && !replaced && !!president && !dirty;
  const input = groupWriteInput(
    {
      id,
      projectId: props.projectId,
      name,
      description,
      settings: draft,
      ...members,
    },
    group,
  );
  const show = (next: Section) => {
    Keyboard.dismiss();
    setSection(next);
  };
  const back = () => {
    if (busy) return;
    if (section !== "info") show("info");
    else navigation.goBack();
  };
  useHardwareBack(busy || section !== "info", () => {
    back();
    return true;
  });
  usePreventRemove(busy || dirty, ({ data }) => {
    if (props.finished()) {
      navigation.dispatch(data.action);
      return;
    }
    if (busy) return;
    Dialog.alert(gt`Discard changes?`, gt`Your unsaved changes will be lost.`, [
      { text: gt`Keep editing`, style: "cancel" },
      {
        text: gt`Discard changes`,
        style: "destructive",
        onPress: () => navigation.dispatch(data.action),
      },
    ]);
  });
  const title = {
    info: group ? gt`Info` : gt`New group`,
    members: gt`Members`,
    memories: gt`Memories`,
    routines: gt`Routines`,
    folders: gt`Folders`,
  }[section];
  const confirm =
    section === "info"
      ? {
          label: group ? gt`Save` : gt`Create`,
          disabled: !editable || !input || !president || !!changed || !validPaths,
          loading: busy,
          onPress: () => {
            if (input && president && !changed && validPaths) props.onSave(input);
          },
        }
      : { label: gt`Done`, onPress: back };
  const retries = [
    { id: "wait", title: gt`Wait for me` },
    { id: "backup", title: gt`Retry up to 3 times, then use a backup model` },
    { id: "lead", title: gt`Retry up to 3 times, then ask the Chief bot` },
  ] as const;
  const slots = Array.from({ length: 8 }, (_, index) => ({
    id: String(index + 1),
    title: index === 1 ? gt`2 (default)` : String(index + 1),
  }));
  return (
    <FitSheet
      key={section}
      avoidsKeyboard
      keyboardShouldPersistTaps="handled"
      contentContainerClassName="gap-5 px-5 pt-3"
      header={
        Platform.OS === "android" ? (
          <AppBar embedded sheet hideBottomBorder title={title} onBack={back} confirm={confirm} />
        ) : (
          <SheetHeader title={title} onClose={back} dismissDisabled={busy} confirm={confirm} />
        )
      }
    >
      {props.error ? (
        <View className="gap-2">
          <Text selectable accessibilityRole="alert" className="text-sm text-danger-foreground">
            {props.error}
          </Text>
          <Button tone="text" label={gt`Retry`} onPress={props.onRetry} />
        </View>
      ) : null}
      {section === "members" ? (
        <ListSection
          title={gt`Members`}
          trailing={
            <Text className="px-4 text-sm text-foreground-muted">
              {members.memberIds.length} / {MAX_GROUP_MEMBERS}
            </Text>
          }
        >
          {!active.length && !inactive.length ? (
            <Text className="p-4 text-base text-foreground-muted">{gt`No bots yet`}</Text>
          ) : null}
          {[...active.map((bot) => bot.agent.id), ...inactive].map((id) => {
            const bot = bots.find((entry) => entry.agent.id === id);
            const label = inactive.includes(id)
              ? gt`${{ name: memberName(id) }} (unavailable)`
              : memberName(id);
            const checked = members.memberIds.includes(id);
            const locked =
              !editable ||
              (!checked &&
                (inactive.includes(id) || members.memberIds.length >= MAX_GROUP_MEMBERS));
            return (
              <Pressable
                key={id}
                accessibilityRole="checkbox"
                accessibilityLabel={label}
                accessibilityState={{ checked, disabled: locked }}
                disabled={locked}
                onPress={() => {
                  const next = toggleMember(members, id);
                  setSelection({
                    ...next,
                    presidentId:
                      next.presidentId ??
                      next.memberIds.find((entry) => !inactive.includes(entry)) ??
                      null,
                  });
                }}
                className="min-h-14 flex-row items-center gap-3 px-4 py-3 active:bg-subtle disabled:opacity-45"
              >
                <BotCharacter id={id} appearance={bot?.appearance} size={24} />
                <View className="min-w-0 flex-1">
                  <Text className="text-base text-foreground">{label}</Text>
                  {bot?.intro?.headline ? (
                    <Text numberOfLines={2} className="text-sm text-foreground-muted">
                      {bot.intro.headline}
                    </Text>
                  ) : null}
                </View>
                <UpIcon
                  name={checked ? "circle-check" : "circle"}
                  size={22}
                  tintColorClassName={checked ? "accent-primary-text" : "accent-icon-muted"}
                />
              </Pressable>
            );
          })}
        </ListSection>
      ) : section === "memories" ? (
        <GroupField
          title={gt`Shared memories`}
          value={settings.memories}
          placeholder={gt`Facts every member should remember`}
          multiline
          maxLength={8000}
          editable={editable}
          onChange={(memories) => setSettings({ ...settings, memories })}
        />
      ) : section === "folders" ? (
        <>
          <GroupField
            title={gt`Project folders`}
            value={folders}
            placeholder={gt`One folder per line`}
            multiline
            maxLength={6012}
            editable={editable}
            onChange={setFolders}
          />
          {validPaths ? (
            <Text className="px-4 text-sm text-foreground-muted">{gt`Add up to 12 paths relative to this project. Members use them as context with their existing permissions.`}</Text>
          ) : (
            <Text accessibilityRole="alert" className="px-4 text-sm text-danger-foreground">
              {pathsWarning}
            </Text>
          )}
        </>
      ) : section === "routines" && threadId ? (
        <BotRoutines
          environmentId={environmentId}
          bot={{ threadId, projectId: props.projectId }}
          connected={!disabled}
          disabled={!editable}
        />
      ) : (
        <>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={gt`Choose members`}
            onPress={() => show("members")}
            className="h-28 items-center justify-center self-center px-6"
          >
            <GroupAvatar
              bots={bots}
              memberIds={members.memberIds}
              lead={members.presidentId}
              size={96}
            />
            <View className="absolute bottom-1 right-0 size-9 items-center justify-center rounded-full bg-grouped-card">
              <UpIcon name="edit" size={17} tintColorClassName="accent-icon" />
            </View>
          </Pressable>
          {!group && props.projects.length > 1 ? (
            <ListSection>
              <BotMenuRow
                title={gt`Project`}
                value={
                  props.projects.find((project) => project.id === props.projectId)?.title ??
                  props.projectId
                }
                selected={props.projectId}
                disabled={!editable}
                options={props.projects}
                onSelect={(value) => {
                  if (value !== props.projectId) setSelection({ memberIds: [], presidentId: null });
                  props.onProject(value);
                }}
              />
            </ListSection>
          ) : null}
          <GroupField
            title={gt`Name`}
            placeholder={gt`Group name`}
            value={name}
            onChange={setName}
            maxLength={100}
            editable={editable}
          />
          <GroupField
            title={gt`Title`}
            placeholder={gt`Describe this group`}
            value={description}
            onChange={setDescription}
            maxLength={2000}
            editable={editable}
          />
          <GroupField
            title={gt`Instructions`}
            placeholder={gt`What will this group work on?`}
            value={settings.instructions}
            multiline
            maxLength={8000}
            editable={editable}
            onChange={(instructions) => setSettings({ ...settings, instructions })}
          />
          <ListSection
            footer={!president ? gt`Choose an active member as the Chief bot.` : undefined}
          >
            <ListRow
              icon="up.users"
              label={gt`Members`}
              detail={String(members.memberIds.length)}
              onPress={() => show("members")}
            />
            {divider}
            <BotMenuRow
              title={gt`Chief bot`}
              leading="star"
              value={president?.agent.name ?? gt`Choose`}
              selected={members.presidentId ?? ""}
              options={selected.map((bot) => ({ id: bot.agent.id, title: bot.agent.name }))}
              disabled={!editable || !selected.length}
              onSelect={(id) =>
                setSelection({
                  ...members,
                  presidentId: selected.find((bot) => bot.agent.id === id)?.agent.id ?? null,
                })
              }
            />
          </ListSection>
          <ListSection
            title={gt`Retry settings`}
            footer={gt`Only unanswered questions are retried. Tasks are never repeated.`}
          >
            <BotMenuRow
              title={gt`No reply from a bot`}
              stacked
              value={retries.find((option) => option.id === settings.retry)!.title}
              selected={settings.retry}
              options={retries}
              disabled={!editable}
              onSelect={(id) =>
                setSettings({ ...settings, retry: retries.find((option) => option.id === id)!.id })
              }
            />
          </ListSection>
          <ListSection footer={gt`How many members can work at the same time.`}>
            <BotMenuRow
              title={gt`Bots at once`}
              stacked
              value={slots[settings.maxConcurrent - 1]!.title}
              selected={String(settings.maxConcurrent)}
              options={slots}
              disabled={!editable}
              onSelect={(id) => setSettings({ ...settings, maxConcurrent: Number(id) })}
            />
          </ListSection>
          <ListSection>
            <ListRow icon="up.brain" label={gt`Memories`} onPress={() => show("memories")} />
            {threadId ? (
              <>
                {divider}
                <ListRow
                  icon="up.calendar-clock"
                  label={gt`Routines`}
                  onPress={() => show("routines")}
                />
              </>
            ) : null}
            {divider}
            <ListRow
              icon="up.folder"
              label={gt`Folders`}
              description={validPaths ? paths.join(", ") || gt`None added` : pathsWarning}
              onPress={() => show("folders")}
            />
          </ListSection>
          {changed ? (
            <View className="gap-3">
              <Text accessibilityRole="alert" className="text-sm text-foreground-muted">
                {latest
                  ? gt`This group changed elsewhere. Review your edits alongside the latest changes before saving.`
                  : gt`This group was deleted. Your edits are still here.`}
              </Text>
              {latest && group ? (
                <ListSection title={gt`Latest version`}>
                  <View className="gap-1 px-4 py-3">
                    <Text selectable className="text-base font-t3-medium text-foreground">
                      {latest.name}
                    </Text>
                    <Text selectable className="text-sm text-foreground-muted">
                      {[
                        latest.description,
                        latest.settings?.instructions,
                        latest.memberIds.map(memberName).join(", "),
                      ]
                        .filter(Boolean)
                        .join("\n")}
                    </Text>
                    <Button
                      label={gt`Review changes`}
                      disabled={!editable}
                      onPress={() => {
                        const next = mergeGroupEdits(
                          group,
                          { name, description, ...selection },
                          latest,
                        );
                        const merged = mergeGroupSettings(group.settings, draft, latest.settings);
                        setName(next.name);
                        setDescription(next.description);
                        setSettings(merged);
                        setFolders(merged.folders.join("\n"));
                        setSelection({ memberIds: next.memberIds, presidentId: next.presidentId });
                        setGroup(latest);
                        props.onReviewed();
                      }}
                    />
                  </View>
                </ListSection>
              ) : (
                <Button
                  label={gt`New group`}
                  disabled={!editable}
                  onPress={() => {
                    setId(uuidv4());
                    setGroup(undefined);
                    setSelection(currentMembers(selection, active));
                    props.onReviewed();
                  }}
                />
              )}
            </View>
          ) : null}
          {group ? (
            <>
              <ListSection
                footer={
                  dirty && threadId
                    ? gt`Save your changes before starting or changing the conversation.`
                    : undefined
                }
              >
                <ListRow
                  icon="up.history"
                  label={gt`Earlier conversations`}
                  onPress={() => navigation.navigate("BotGroupChat", { environmentId, group })}
                />
                {replaced ? (
                  <Text
                    accessibilityRole="alert"
                    className="px-4 py-2 text-sm text-foreground-muted"
                  >{gt`This conversation changed on another device. Reopen the group to manage its current conversation.`}</Text>
                ) : threadId ? (
                  <>
                    {divider}
                    <ListActionRow
                      label={gt`New conversation`}
                      icon="up.edit"
                      description={gt`Start fresh and keep this conversation in history.`}
                      disabled={!canAct}
                      onPress={() =>
                        void Dialog.confirm({
                          title: gt`Start a new conversation?`,
                          message: gt`The group keeps its setup and shared memories. Earlier messages stay in history.`,
                          confirmText: gt`New conversation`,
                          onConfirm: () => props.onAction({ type: "new", threadId }),
                        })
                      }
                    />
                    {divider}
                    <ListActionRow
                      label={gt`Compact context`}
                      icon="up.chevrons-up-down"
                      description={gt`Ask the model to summarize this conversation to use fewer tokens.`}
                      disabled={!canAct}
                      onPress={() => props.onAction({ type: "compact", threadId })}
                    />
                    {divider}
                    <ListActionRow
                      label={gt`Delete history`}
                      tone="danger"
                      icon="up.trash"
                      description={gt`Delete the current conversation and keep the group setup.`}
                      disabled={!canAct}
                      onPress={() =>
                        void Dialog.confirm({
                          title: gt`Delete this conversation?`,
                          message: gt`This removes the current group chat. Earlier conversations and the bots’ own chats stay.`,
                          confirmText: gt`Delete history`,
                          destructive: true,
                          onConfirm: () => props.onAction({ type: "deleteHistory", threadId }),
                        })
                      }
                    />
                  </>
                ) : null}
              </ListSection>
              <ListSection>
                <ListActionRow
                  label={gt`Delete group`}
                  icon="up.trash"
                  tone="danger"
                  disabled={!editable || changed}
                  onPress={() =>
                    void Dialog.confirm({
                      title: gt`Delete ${{ name: group.name }}?`,
                      message: gt`The group will close. The bots and their own chats will stay.`,
                      confirmText: gt`Delete group`,
                      destructive: true,
                      onConfirm: () => props.onDelete(id),
                    })
                  }
                />
              </ListSection>
            </>
          ) : null}
        </>
      )}
    </FitSheet>
  );
}

function GroupField(props: {
  readonly title: string;
  readonly placeholder: string;
  readonly value: string;
  readonly multiline?: boolean;
  readonly maxLength: number;
  readonly editable: boolean;
  readonly onChange: (value: string) => void;
}) {
  return (
    <View className="gap-2">
      <Text textRole="footnote" className="px-4 text-foreground-muted">
        {props.title}
      </Text>
      <TextInput
        accessibilityLabel={props.title}
        placeholder={props.placeholder}
        placeholderTextColorClassName="accent-foreground-muted"
        value={props.value}
        maxLength={props.maxLength}
        editable={props.editable}
        onChangeText={props.onChange}
        multiline={!!props.multiline}
        className={cn(
          "rounded-xl bg-grouped-card px-4 py-3 text-base text-foreground",
          props.multiline ? "min-h-28" : "min-h-12",
        )}
        style={{ textAlignVertical: props.multiline ? "top" : "center" }}
      />
    </View>
  );
}
