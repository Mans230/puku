import type { EnvironmentId } from "@t3tools/contracts";
import { useGT } from "gt-react-native";
import { type ComponentType, useState } from "react";
import { View } from "react-native";

import { AppActivityIndicator } from "../../../components/ui/AppActivityIndicator";
import { AppText as Text } from "../../../components/ui/AppText";
import { EmptyState } from "../../../components/ui/EmptyState";
import { ListChoiceRow } from "../../../components/ui/ListChoiceRow";
import { useSettingsEnvironmentFilter } from "../settings-environment-filter";
import { chosenComputer } from "../singleComputer.logic";
import { SettingsSection } from "./SettingsSection";

/**
 * Settings that belong to one computer. With several selected the person picks one, and changing
 * computers remounts the content so drafts and late answers stay with the computer they are from.
 */
export function SingleComputerSettings(props: {
  readonly emptyDetail: string;
  readonly content: ComponentType<{ readonly environmentId: EnvironmentId }>;
}) {
  const gt = useGT();
  const { availableTargets, selectedTargets } = useSettingsEnvironmentFilter();
  const [picked, setPicked] = useState<EnvironmentId | null>(null);
  const chosen = chosenComputer(selectedTargets, picked);
  if (selectedTargets.length === 0) {
    return (
      <EmptyState variant="plain" title={gt`No environment selected`} detail={props.emptyDetail} />
    );
  }
  const Content = props.content;
  return (
    <>
      {availableTargets.length > 1 ? (
        <SettingsSection
          title={gt`Computer`}
          footer={chosen ? undefined : gt`Choose the computer whose settings you want to change.`}
        >
          {selectedTargets.map((target, index) => (
            <ListChoiceRow
              key={target.environmentId}
              label={target.label}
              selected={target === chosen}
              separated={index > 0}
              onPress={() => setPicked(target.environmentId)}
            />
          ))}
        </SettingsSection>
      ) : null}
      {chosen ? <Content key={chosen.environmentId} environmentId={chosen.environmentId} /> : null}
    </>
  );
}

export function LoadingSettings() {
  const gt = useGT();
  return (
    <View className="items-center gap-3 py-8">
      <AppActivityIndicator />
      <Text textRole="footnote" className="text-foreground-muted">
        {gt`Loading…`}
      </Text>
    </View>
  );
}
