import { useNavigation, type StaticScreenProps } from "@react-navigation/native";
import {
  DEFAULT_RUNTIME_MODE,
  EnvironmentId,
  ProjectId,
  type ModelSelection,
} from "@t3tools/contracts";
import { useState } from "react";

import { buildModelOptions, groupByProvider } from "../../lib/modelOptions";
import { useEnvironmentServerConfig } from "../../state/entities";
import {
  rememberModelOptions,
  withRememberedModelOptions,
} from "../../state/use-model-option-memory";
import { ThreadSettingsPickerScreen } from "../threads/ThreadSettingsSheet";
import {
  forgetOrchestratorModelTarget,
  getOrchestratorModelTarget,
} from "./orchestratorModelStore";

export type OrchestratorModelParams = {
  readonly targetKey: string;
  readonly environmentId: string;
  readonly projectId?: string;
  readonly selection?: ModelSelection;
};

export function OrchestratorModelScreen({ route }: StaticScreenProps<OrchestratorModelParams>) {
  const navigation = useNavigation();
  const target = getOrchestratorModelTarget(route.params.targetKey);
  const environmentId = EnvironmentId.make(route.params.environmentId);
  const projectId =
    route.params.projectId === undefined ? null : ProjectId.make(route.params.projectId);
  const [selection, setSelection] = useState<ModelSelection | null>(route.params.selection ?? null);
  const serverConfig = useEnvironmentServerConfig(environmentId);
  const modelOptions = buildModelOptions(serverConfig, selection, undefined, projectId);

  return (
    <ThreadSettingsPickerScreen
      environmentId={environmentId}
      projectId={projectId}
      cwd={null}
      providerGroups={groupByProvider(modelOptions)}
      selectedModel={selection}
      prompt=""
      onPromptChange={() => {}}
      onSelectModel={(option) => {
        const next = withRememberedModelOptions(option.selection);
        setSelection(next);
        target?.onSelect(next);
      }}
      restoreSelection={withRememberedModelOptions}
      onUpdateOptionSelections={(options) => {
        if (!selection) return;
        rememberModelOptions(selection.instanceId, selection.model, options ?? []);
        const next: ModelSelection = { ...selection, options };
        setSelection(next);
        target?.onSelect(next);
      }}
      runtimeMode={DEFAULT_RUNTIME_MODE}
      onUpdateRuntimeMode={() => {}}
      onClose={() => {
        forgetOrchestratorModelTarget(route.params.targetKey);
        navigation.goBack();
      }}
    />
  );
}
