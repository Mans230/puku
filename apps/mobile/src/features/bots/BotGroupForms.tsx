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
import { createBotDispatch, currentMembers, MAX_GROUP_MEMBERS, toggleMember } from "./botGroups";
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
    readonly onSave: (input: BotGroupWriteInput) => void;
    readonly onDelete: (id: string) => void;
  },
) {
  const gt = useGT();
  const { group, bots, busy, disabled } = props;
  const [id] = useState(() => group?.id ?? uuidv4());
  const [name, setName] = useState(group?.name ?? "");
  const [description, setDescription] = useState(group?.description ?? "");
  const [selection, setSelection] = useState<Pick<BotGroup, "memberIds" | "presidentId">>(
    () => group ?? { memberIds: [], presidentId: null },
  );
  const members = currentMembers(selection, bots);
  const selected = bots.filter((bot) => members.memberIds.includes(bot.agent.id));
  const president = selected.find((bot) => bot.agent.id === members.presidentId);
  const editable = !busy && !disabled;
  const valid = name.trim() !== "" && selected.length > 0;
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
            {selected.length} / {MAX_GROUP_MEMBERS}
          </Text>
        }
      >
        {bots.length === 0 ? (
          <Text className="p-4 text-sm text-foreground-muted">{gt`No bots yet`}</Text>
        ) : null}
        {bots.map((bot) => {
          const checked = members.memberIds.includes(bot.agent.id);
          const locked = !editable || (!checked && selected.length >= MAX_GROUP_MEMBERS);
          return (
            <Pressable
              key={bot.agent.id}
              accessibilityRole="checkbox"
              accessibilityLabel={bot.agent.name}
              accessibilityState={{ checked, disabled: locked }}
              disabled={locked}
              onPress={() => setSelection(toggleMember(members, bot.agent.id))}
              className="min-h-14 flex-row items-center gap-3 px-4 py-3 active:bg-subtle disabled:opacity-45"
            >
              <BotCharacter id={bot.agent.id} appearance={bot.appearance} size={24} />
              <Text className="min-w-0 flex-1 text-base text-foreground">{bot.agent.name}</Text>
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
          options={[{ id: "none", title: gt`None` }, ...selected.map(option)]}
          disabled={!editable || !selected.length}
          onSelect={(value) =>
            setSelection({
              ...members,
              presidentId: selected.find((bot) => bot.agent.id === value)?.agent.id ?? null,
            })
          }
        />
      </ListSection>
      <Button
        fullWidth
        tone="primary"
        label={group ? gt`Save` : gt`Create group`}
        disabled={!editable || !valid}
        loading={busy}
        onPress={() =>
          props.onSave({
            id,
            projectId: props.projectId,
            name: name.trim(),
            description: description.trim(),
            ...members,
          })
        }
      />
      {group ? (
        <ListSection>
          <ListActionRow
            label={gt`Delete group`}
            tone="danger"
            disabled={!editable}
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
    readonly onSend: (
      send: (client: TasksWebRpcClient["bots"]) => Promise<BotMessageResult>,
    ) => void;
  },
) {
  const gt = useGT();
  const { group, coordinate, bots, busy, disabled } = props;
  const [dispatch] = useState(() => createBotDispatch(uuidv4));
  const [text, setText] = useState("");
  const [senderId, setSenderId] = useState<TaskAgentId | undefined>(bots[0]?.agent.id);
  const [recipientId, setRecipientId] = useState<TaskAgentId | undefined>(bots[1]?.agent.id);
  const sender = bots.find((bot) => bot.agent.id === senderId);
  const recipients = bots.filter((bot) => bot.agent.id !== senderId);
  const recipient = recipients.find((bot) => bot.agent.id === recipientId);
  const president = bots.find((bot) => bot.agent.id === group?.presidentId);
  const editable = !busy && !disabled;
  const message = text.trim();
  const send = () => {
    if (!editable || !message) return;
    if (coordinate && group && president) {
      props.onSend((client) =>
        dispatch(client, { kind: "coordinate", groupId: group.id, text: message }),
      );
    } else if (!coordinate && sender && recipient) {
      props.onSend((client) =>
        dispatch(client, {
          kind: "message",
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
              if (id === recipientId) setRecipientId(senderId);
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
