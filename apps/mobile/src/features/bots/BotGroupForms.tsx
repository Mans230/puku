import type { ProjectId } from "@t3tools/contracts";
import type { TasksWebRpcClient } from "@t3tools/tasks-client/rpc";
import type {
  Bot,
  BotGroup,
  BotGroupWriteInput,
  BotMessageResult,
  TaskAgentId,
} from "@t3tools/tasks-contracts/v1";
import { useGT } from "gt-react-native";
import { useState } from "react";
import { Pressable, View } from "react-native";

import { AppText as Text, AppTextInput as TextInput } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import * as Dialog from "../../components/ui/Dialog";
import { ListActionRow } from "../../components/ui/ListActionRow";
import { ListSection } from "../../components/ui/ListSection";
import { UpIcon } from "../../components/up-icons/UpIcon";
import { uuidv4 } from "../../lib/uuid";
import { BotMenuRow } from "./BotMenuRow";
import {
  createBotDispatch,
  currentMembers,
  groupWriteInput,
  MAX_GROUP_MEMBERS,
  mergeGroupEdits,
  messageParticipants,
  projectBots,
  toggleMember,
} from "./botGroups";
import { BotCharacter } from "./character/BotCharacter";

type FormProps = {
  readonly bots: readonly Bot[];
  readonly group: BotGroup | undefined;
  readonly disabled: boolean;
  readonly busy: boolean;
};

const option = (bot: Bot) => ({ id: bot.agent.id, title: bot.agent.name });

export function BotGroupEditor(
  props: FormProps & {
    readonly projectId: ProjectId;
    readonly latest: BotGroup | null | undefined;
    readonly onReviewed: () => void;
    readonly onSave: (input: BotGroupWriteInput) => void;
    readonly onDelete: (id: string) => void;
  },
) {
  const gt = useGT();
  const { bots, busy, disabled, latest } = props;
  const [group, setGroup] = useState(props.group);
  const [id] = useState(() => group?.id ?? uuidv4());
  const [name, setName] = useState(group?.name ?? "");
  const [description, setDescription] = useState(group?.description ?? "");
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
  const presidents = bots.filter(
    (bot) => selected.includes(bot) || bot.agent.id === members.presidentId,
  );
  const president = presidents.find((bot) => bot.agent.id === members.presidentId);
  const editable = !busy && !disabled;
  const input = groupWriteInput(
    {
      id,
      projectId: props.projectId,
      name,
      description,
      ...members,
    },
    group,
  );
  return (
    <>
      <ListSection>
        <TextInput
          accessibilityLabel={gt`Group name`}
          placeholder={gt`Group name`}
          placeholderTextColorClassName="accent-foreground-muted"
          value={name}
          maxLength={100}
          editable={editable}
          onChangeText={setName}
          className="min-h-14 px-4 py-3 text-base font-t3-medium text-foreground"
        />
        <TextInput
          accessibilityLabel={gt`Description`}
          placeholder={gt`Description`}
          placeholderTextColorClassName="accent-foreground-muted"
          value={description}
          maxLength={2000}
          editable={editable}
          onChangeText={setDescription}
          multiline
          className="min-h-20 border-t border-border-subtle px-4 py-3 text-base text-foreground"
          style={{ textAlignVertical: "top" }}
        />
      </ListSection>
      <ListSection
        title={gt`Members`}
        trailing={
          <Text className="px-4 text-sm text-foreground-muted">
            {members.memberIds.length} / {MAX_GROUP_MEMBERS}
          </Text>
        }
      >
        {active.length === 0 && !inactive.length ? (
          <Text className="p-4 text-sm text-foreground-muted">{gt`No bots yet`}</Text>
        ) : null}
        {[...active.map((bot) => bot.agent.id), ...inactive].map((id) => {
          const bot = bots.find((entry) => entry.agent.id === id);
          const label = inactive.includes(id)
            ? gt`${{ name: bot?.agent.name ?? id }} (archived)`
            : (bot?.agent.name ?? id);
          const checked = members.memberIds.includes(id);
          const locked = !editable || (!checked && members.memberIds.length >= MAX_GROUP_MEMBERS);
          return (
            <Pressable
              key={id}
              accessibilityRole="checkbox"
              accessibilityLabel={label}
              accessibilityState={{ checked, disabled: locked }}
              disabled={locked}
              onPress={() => {
                const next = toggleMember(members, id);
                // Nobody can write to a group without a president, so its first member starts as it.
                setSelection(
                  !group && members.memberIds.length === 0 ? { ...next, presidentId: id } : next,
                );
              }}
              className="min-h-14 flex-row items-center gap-3 px-4 py-3 active:bg-subtle disabled:opacity-45"
            >
              <BotCharacter id={id} appearance={bot?.appearance} size={24} />
              <Text className="min-w-0 flex-1 text-base text-foreground">{label}</Text>
              <UpIcon
                name={checked ? "circle-check" : "circle"}
                size={22}
                tintColorClassName={checked ? "accent-primary-text" : "accent-icon-muted"}
              />
            </Pressable>
          );
        })}
      </ListSection>
      <ListSection
        footer={gt`The President Bot receives your brief and can ask group members for help.`}
      >
        <BotMenuRow
          title={gt`President Bot`}
          value={president?.agent.name ?? gt`None`}
          selected={members.presidentId ?? "none"}
          options={[{ id: "none", title: gt`None` }, ...presidents.map(option)]}
          disabled={!editable || !presidents.length}
          onSelect={(value) =>
            setSelection({
              ...members,
              presidentId: presidents.find((bot) => bot.agent.id === value)?.agent.id ?? null,
            })
          }
        />
      </ListSection>
      {changed ? (
        <>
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
                {latest.description ? (
                  <Text selectable className="text-sm text-foreground-muted">
                    {latest.description}
                  </Text>
                ) : null}
                <Text className="text-sm text-foreground">
                  {latest.memberIds.map(memberName).join(", ")}
                </Text>
                <Text className="text-sm text-foreground-muted">
                  {gt`President Bot: ${{ name: latest.presidentId ? memberName(latest.presidentId) : gt`None` }}`}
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
                    setName(next.name);
                    setDescription(next.description);
                    setSelection({ memberIds: next.memberIds, presidentId: next.presidentId });
                    setGroup(latest);
                    props.onReviewed();
                  }}
                />
              </View>
            </ListSection>
          ) : null}
        </>
      ) : null}
      <Button
        fullWidth
        tone="primary"
        label={group ? gt`Save` : gt`Create group`}
        disabled={!editable || !input || changed}
        loading={busy}
        onPress={() => {
          if (input) props.onSave(input);
        }}
      />
      {group ? (
        <ListSection>
          <ListActionRow
            label={gt`Delete group`}
            tone="danger"
            disabled={!editable || changed}
            onPress={() =>
              void Dialog.confirm({
                title: gt`Delete ${{ name: group.name }}?`,
                message: gt`The bots and their chats will stay.`,
                confirmText: gt`Delete group`,
                destructive: true,
                onConfirm: () => props.onDelete(id),
              })
            }
          />
        </ListSection>
      ) : null}
    </>
  );
}

export function BotMessageForm(
  props: FormProps & {
    readonly coordinate: boolean;
    readonly senderId?: TaskAgentId | undefined;
    readonly onSend: (
      send: (client: TasksWebRpcClient["bots"]) => Promise<BotMessageResult>,
    ) => void;
  },
) {
  const gt = useGT();
  const { group, coordinate, bots, busy, disabled } = props;
  const [dispatch] = useState(() => createBotDispatch(uuidv4));
  const [text, setText] = useState("");
  const [senderId, setSenderId] = useState(props.senderId ?? bots[0]?.agent.id);
  const [recipientId, setRecipientId] = useState(
    () => messageParticipants(bots, senderId).recipient?.agent.id,
  );
  const { sender, recipients, recipient } = messageParticipants(bots, senderId, recipientId);
  const president = bots.find((bot) => bot.agent.id === group?.presidentId);
  const editable = !busy && !disabled;
  const message = text.trim();
  const send = () => {
    if (!editable || !message) return;
    if (coordinate && group && president) {
      props.onSend((client) => dispatch(client, { groupId: group.id, text: message }));
    } else if (!coordinate && sender && recipient) {
      props.onSend((client) =>
        dispatch(client, {
          senderId: sender.agent.id,
          recipientId: recipient.agent.id,
          ...(group ? { groupId: group.id } : {}),
          text: message,
        }),
      );
    }
  };

  return (
    <>
      {group ? <Text className="text-lg font-t3-bold text-foreground">{group.name}</Text> : null}
      {!coordinate && bots.length < 2 && !disabled ? (
        <Text className="text-sm text-foreground-muted">{gt`Choose a project with at least two active bots.`}</Text>
      ) : null}
      {coordinate ? (
        <ListSection
          footer={gt`The President Bot receives your brief and can ask group members for help.`}
        >
          <View className="min-h-14 flex-row items-center gap-3 px-4 py-3">
            {president ? (
              <BotCharacter id={president.agent.id} appearance={president.appearance} size={24} />
            ) : null}
            <Text className="flex-1 text-base text-foreground">
              {president
                ? gt`President Bot: ${{ name: president.agent.name }}`
                : gt`Edit the group to assign a President Bot.`}
            </Text>
          </View>
        </ListSection>
      ) : (
        <ListSection footer={gt`The reply appears in the sender's chat.`}>
          <BotMenuRow
            title={gt`Sender`}
            value={sender?.agent.name ?? gt`None`}
            selected={sender?.agent.id ?? ""}
            options={bots.map(option)}
            disabled={!editable}
            onSelect={(id) => {
              if (id === recipient?.agent.id) setRecipientId(sender?.agent.id);
              setSenderId(bots.find((bot) => bot.agent.id === id)?.agent.id);
            }}
          />
          <BotMenuRow
            title={gt`Recipient`}
            value={recipient?.agent.name ?? gt`None`}
            selected={recipient?.agent.id ?? ""}
            options={recipients.map(option)}
            disabled={!editable || !recipients.length}
            onSelect={(id) =>
              setRecipientId(recipients.find((bot) => bot.agent.id === id)?.agent.id)
            }
          />
        </ListSection>
      )}
      <TextInput
        multiline
        editable={editable}
        accessibilityLabel={gt`Message`}
        placeholder={coordinate ? gt`What should the group work on?` : gt`Message`}
        placeholderTextColorClassName="accent-foreground-muted"
        maxLength={8000}
        value={text}
        onChangeText={setText}
        className="min-h-36 rounded-[20px] bg-grouped-card p-4 text-base text-foreground"
        style={{ textAlignVertical: "top" }}
      />
      <Button
        fullWidth
        tone="primary"
        label={gt({ context: "button that sends a message" })`Send`}
        loading={busy}
        disabled={!editable || !message || (coordinate ? !president : !sender || !recipient)}
        onPress={send}
      />
    </>
  );
}
