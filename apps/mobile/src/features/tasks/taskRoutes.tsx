import { createNativeStackScreen } from "@react-navigation/native-stack";

import { ArtifactRouteScreen } from "../artifacts/ArtifactRouteScreen";
import { ArtifactVersionsScreen } from "../artifacts/ArtifactVersionsScreen";
import { BotsHubScreen } from "../bots/BotsHubScreen";
import { BotGroupsScreen } from "../bots/BotGroupsScreen";
import { BotGroupChatScreen } from "../bots/BotGroupChatScreen";
import { BotMemoryScreen } from "../bots/BotMemoryScreen";
import { BotModelScreen } from "../bots/BotModelScreen";
import { BotSettingsScreen } from "../bots/BotSettingsScreen";
import { OrchestratorModelScreen } from "../orchestrator/OrchestratorModelScreen";
import { PlanOrchestratorSheet } from "../orchestrator/PlanOrchestratorSheet";
import { BotConnectionActivityScreen } from "../bots/connections/BotConnectionActivityScreen";
import { BotConnectionBindingsScreen } from "../bots/connections/BotConnectionBindingsScreen";
import { BotConnectionEditorScreen } from "../bots/connections/BotConnectionEditorScreen";
import { BotConnectionsScreen } from "../bots/connections/BotConnectionsScreen";
import { pageRoute, sheetRoute } from "../layout/route-options";
import { AutomationRouteScreen } from "./automations/AutomationRouteScreen";
import { TaskCreateScreen } from "./TaskCreateScreen";
import { TaskRouteScreen } from "./TaskRouteScreen";
import { TaskRunMessageScreen } from "./TaskRunMessageScreen";
import { TaskTagsScreen } from "./TaskTagsScreen";
import { WorkersScreen } from "../workers/WorkersScreen";

/** Puku's task, artifact and bot pages on the root stack, beside the workspace's other detail pages. */
export const TASK_SCREENS = {
  Task: createNativeStackScreen({
    screen: TaskRouteScreen,
    linking: "tasks/:environmentId/:taskId",
    options: pageRoute({ duoMinimize: "never" }),
  }),
  Automation: createNativeStackScreen({
    screen: AutomationRouteScreen,
    linking: "automations/:environmentId/:automationId",
    options: pageRoute({ duoMinimize: "never" }),
  }),
  Artifact: createNativeStackScreen({
    screen: ArtifactRouteScreen,
    linking: "artifacts/:environmentId/:artifactId",
    options: pageRoute({ duoMinimize: "never" }),
  }),
  ArtifactVersions: createNativeStackScreen({
    screen: ArtifactVersionsScreen,
    options: sheetRoute({ detent: 0.75, androidFit: true }),
  }),
  TaskCreate: createNativeStackScreen({
    screen: TaskCreateScreen,
    options: sheetRoute({ detent: 0.75, androidFit: true }),
  }),
  TaskTags: createNativeStackScreen({
    screen: TaskTagsScreen,
    options: sheetRoute({ detent: 0.75, androidFit: true }),
  }),
  TaskRunMessage: createNativeStackScreen({
    screen: TaskRunMessageScreen,
    options: sheetRoute({ detent: 0.75, androidFit: true }),
  }),
  Workers: createNativeStackScreen({
    screen: WorkersScreen,
    linking: "workers",
    options: pageRoute({ duoMinimize: "never" }),
  }),
  BotsHub: createNativeStackScreen({
    screen: BotsHubScreen,
    linking: "bots",
    options: pageRoute({ duoMinimize: "never" }),
  }),
  BotGroups: createNativeStackScreen({
    screen: BotGroupsScreen,
    options: sheetRoute({ detent: 0.81, androidMaxDetent: 0.94 }),
  }),
  BotGroupChat: createNativeStackScreen({
    screen: BotGroupChatScreen,
    // Earlier conversations need pull to refresh, which Android's bottom sheet intercepts.
    options: sheetRoute({ detent: "full", android: "fullScreen" }),
  }),
  BotMemory: createNativeStackScreen({
    screen: BotMemoryScreen,
    options: sheetRoute({ detent: 0.75, androidFit: true }),
  }),
  BotSettings: createNativeStackScreen({
    screen: BotSettingsScreen,
    // Android: a Material bottom sheet sized to the form, like New task's.
    options: sheetRoute({ detent: "full", androidFit: true }),
  }),
  BotConnections: createNativeStackScreen({
    screen: BotConnectionsScreen,
    options: sheetRoute({ detent: "full", androidFit: true }),
  }),
  BotConnectionEditor: createNativeStackScreen({
    screen: BotConnectionEditorScreen,
    options: sheetRoute({ detent: "full", androidFit: true }),
  }),
  BotConnectionBindings: createNativeStackScreen({
    screen: BotConnectionBindingsScreen,
    options: sheetRoute({ detent: "full", androidFit: true }),
  }),
  BotConnectionActivity: createNativeStackScreen({
    screen: BotConnectionActivityScreen,
    options: sheetRoute({ detent: "full", androidFit: true }),
  }),
  // As the thread settings sheet: its own stack reaches the sheet's top.
  BotModel: createNativeStackScreen({
    screen: BotModelScreen,
    options: sheetRoute({ detent: "full", header: "none", android: "card", spansRail: true }),
  }),
  PlanOrchestrator: createNativeStackScreen({
    screen: PlanOrchestratorSheet,
    options: sheetRoute({ detent: 0.75, androidFit: true }),
  }),
  OrchestratorModel: createNativeStackScreen({
    screen: OrchestratorModelScreen,
    options: sheetRoute({ detent: "full", header: "none", android: "card", spansRail: true }),
  }),
};
