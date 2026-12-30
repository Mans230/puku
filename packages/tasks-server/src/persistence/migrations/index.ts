import { UpdateDefaultFirstMessageEventsPromptsMigration } from "./032_UpdateDefaultFirstMessageEventsPrompts.ts";
import { BotAppearanceMigration } from "./034_BotAppearance.ts";
import { BotMemoryProposalsMigration } from "./035_BotMemoryProposals.ts";
import { BotMemoryOwnerMigration } from "./036_BotMemoryOwner.ts";
import { TaskThreadSeenMigration } from "./037_TaskThreadSeen.ts";
import { BotOneProjectMigration } from "./038_BotOneProject.ts";
import { TaskListSettingsMigration } from "./039_TaskListSettings.ts";
import { DropOrphanTaskEventsMigration } from "./040_DropOrphanTaskEvents.ts";
import { TaskAgentArchiveMigration } from "./041_TaskAgentArchive.ts";
import { ActiveTaskListIndexMigration } from "./042_ActiveTaskListIndex.ts";
import { TaskWorkflowVersionMigration } from "./043_TaskWorkflowVersion.ts";
import { InstructionUpdatesMigration } from "./044_InstructionUpdates.ts";
import { BotMemoryModeMigration } from "./045_BotMemoryMode.ts";
import { BotMentionsMigration } from "./046_BotMentions.ts";
import { ArtifactsMigration } from "./047_Artifacts.ts";
import { BotGroupsMigration } from "./048_BotGroups.ts";
import { BotGroupChatsMigration } from "./053_BotGroupChats.ts";
import { GroupTaskIndexMigration } from "./054_GroupTaskIndex.ts";
import { BotGroupSessionsMigration } from "./055_BotGroupSessions.ts";
import { TaskStartCeilingMigration } from "./056_TaskStartCeiling.ts";
import { GroupQuestionsMigration } from "./057_GroupQuestions.ts";
import { PlanOrchestratorMigration } from "./058_PlanOrchestrator.ts";
import { SharedMemoryMigration } from "./059_SharedMemory.ts";
import { PlanApprovalMigration } from "./060_PlanApproval.ts";
import { SharedMemoryHardeningMigration } from "./061_SharedMemoryHardening.ts";
import { PlanReadOnlyRunMigration } from "./062_PlanReadOnlyRun.ts";
import { SharedMemoryCursorsMigration } from "./063_SharedMemoryCursors.ts";
import { SharedMemoryForgetRepairMigration } from "./064_SharedMemoryForgetRepair.ts";
import { SharedMemoryProjectMovesMigration } from "./065_SharedMemoryProjectMoves.ts";
import { BotMemoryReviewCursorsMigration } from "./066_BotMemoryReviewCursors.ts";
import { GroupGoalBriefsMigration } from "./069_GroupGoalBriefs.ts";
import { MemoryHotPathIndexesMigration } from "./068_MemoryHotPathIndexes.ts";
import { BotConnectionsMigration } from "./067_BotConnections.ts";
import { BotMemorySearchMigration } from "./049_BotMemorySearch.ts";
import { BotIntroductionsMigration } from "./050_BotIntroductions.ts";
import { BotMemoryReviewMigration } from "./051_BotMemoryReview.ts";
import { BotSendersMigration } from "./052_BotSenders.ts";
import { TasksNewestFirstMigration } from "./031_TasksNewestFirst.ts";
import { BotsMigration } from "./033_Bots.ts";
import { UpdateDefaultFeedOrderPromptsMigration } from "./030_UpdateDefaultFeedOrderPrompts.ts";
import { UpdateDefaultQueueStatePromptsMigration } from "./029_UpdateDefaultQueueStatePrompts.ts";
import { UpdateDefaultBatchCreatePromptsMigration } from "./028_UpdateDefaultBatchCreatePrompts.ts";
import { UpdateDefaultBlockedReleasePromptsMigration } from "./027_UpdateDefaultBlockedReleasePrompts.ts";
import { UpdateDefaultRunStartPromptsMigration } from "./026_UpdateDefaultRunStartPrompts.ts";
import { UpdateDefaultQueuePromptsMigration } from "./025_UpdateDefaultQueuePrompts.ts";
import { TaskAutomationRankMigration } from "./024_TaskAutomationRank.ts";
import { TaskScheduleRemindersMigration } from "./023_TaskScheduleReminders.ts";
import { TaskSettingsMigration } from "./022_TaskSettings.ts";
import { TaskScheduleEntriesMigration } from "./021_TaskScheduleEntries.ts";
import { TaskAudienceAndKindMigration } from "./020_TaskAudienceAndKind.ts";
import { TaskArchiveMigration } from "./019_TaskArchive.ts";
import { TaskSourceWakeBatchesMigration } from "./018_TaskSourceWakeBatches.ts";
import { TaskAgentRunSourceWakeMigration } from "./017_TaskAgentRunSourceWake.ts";
import { ProjectTaskPromptsMigration } from "./016_ProjectTaskPrompts.ts";
import { UpdateDefaultTaskPromptsMigration } from "./015_UpdateDefaultTaskPrompts.ts";
import { TaskPromptSettingsHistoryMigration } from "./014_TaskPromptSettingsHistory.ts";
import { TaskAgentRunContinuationMigration } from "./013_TaskAgentRunContinuation.ts";
import { TaskTriggerSemanticsMigration } from "./012_TaskTriggerSemantics.ts";
import { TaskOriginsMigration } from "./011_TaskOrigins.ts";
import { NarrowTaskListRevisionMigration } from "./010_NarrowTaskListRevision.ts";
import { TaskListRevisionMigration } from "./009_TaskListRevision.ts";
import { CreateTaskStorageMigration } from "./001_CreateTaskStorage.ts";
import { CreateTaskAgentStorageMigration } from "./002_CreateTaskAgentStorage.ts";
import { ImportLegacyTaskAgentsMigration } from "./003_ImportLegacyTaskAgents.ts";
import { CreateTaskAutomationStorageMigration } from "./004_CreateTaskAutomationStorage.ts";
import { BackfillTaskAgentThreadVisibilityMigration } from "./005_BackfillTaskAgentThreadVisibility.ts";
import { AddTaskOutputMigration } from "./006_AddTaskOutput.ts";
import { CreateTaskPromptSettingsMigration } from "./007_CreateTaskPromptSettings.ts";
import { AddGlobalTaskRankMigration } from "./008_AddGlobalTaskRank.ts";

const TASK_MIGRATION_OWNER_ID = "upcomputer.tasks" as const;
const TASK_MIGRATION_NAMESPACE = "upcomputer.tasks" as const;

export const TASK_MIGRATION_CONTRIBUTION = {
  ownerId: TASK_MIGRATION_OWNER_ID,
  namespace: TASK_MIGRATION_NAMESPACE,
  migrations: [
    {
      version: 1,
      name: "CreateTaskStorage",
      run: CreateTaskStorageMigration,
    },
    {
      version: 2,
      name: "CreateTaskAgentStorage",
      run: CreateTaskAgentStorageMigration,
    },
    {
      version: 3,
      name: "ImportLegacyTaskAgents",
      run: ImportLegacyTaskAgentsMigration,
    },
    {
      version: 4,
      name: "CreateTaskAutomationStorage",
      run: CreateTaskAutomationStorageMigration,
    },
    {
      version: 5,
      name: "BackfillTaskAgentThreadVisibility",
      run: BackfillTaskAgentThreadVisibilityMigration,
    },
    {
      version: 6,
      name: "AddTaskOutput",
      run: AddTaskOutputMigration,
    },
    {
      version: 7,
      name: "CreateTaskPromptSettings",
      run: CreateTaskPromptSettingsMigration,
    },
    {
      version: 8,
      name: "AddGlobalTaskRank",
      run: AddGlobalTaskRankMigration,
    },
    { version: 9, name: "TaskListRevision", run: TaskListRevisionMigration },
    { version: 10, name: "NarrowTaskListRevision", run: NarrowTaskListRevisionMigration },
    { version: 11, name: "TaskOrigins", run: TaskOriginsMigration },
    { version: 12, name: "TaskTriggerSemantics", run: TaskTriggerSemanticsMigration },
    { version: 13, name: "TaskAgentRunContinuation", run: TaskAgentRunContinuationMigration },
    { version: 14, name: "TaskPromptSettingsHistory", run: TaskPromptSettingsHistoryMigration },
    { version: 15, name: "UpdateDefaultTaskPrompts", run: UpdateDefaultTaskPromptsMigration },
    { version: 16, name: "ProjectTaskPrompts", run: ProjectTaskPromptsMigration },
    { version: 17, name: "TaskAgentRunSourceWake", run: TaskAgentRunSourceWakeMigration },
    { version: 18, name: "TaskSourceWakeBatches", run: TaskSourceWakeBatchesMigration },
    { version: 19, name: "TaskArchive", run: TaskArchiveMigration },
    { version: 20, name: "TaskAudienceAndKind", run: TaskAudienceAndKindMigration },
    { version: 21, name: "TaskScheduleEntries", run: TaskScheduleEntriesMigration },
    { version: 22, name: "TaskSettings", run: TaskSettingsMigration },
    { version: 23, name: "TaskScheduleReminders", run: TaskScheduleRemindersMigration },
    { version: 24, name: "TaskAutomationRank", run: TaskAutomationRankMigration },
    { version: 25, name: "UpdateDefaultQueuePrompts", run: UpdateDefaultQueuePromptsMigration },
    {
      version: 26,
      name: "UpdateDefaultRunStartPrompts",
      run: UpdateDefaultRunStartPromptsMigration,
    },
    {
      version: 27,
      name: "UpdateDefaultBlockedReleasePrompts",
      run: UpdateDefaultBlockedReleasePromptsMigration,
    },
    {
      version: 28,
      name: "UpdateDefaultBatchCreatePrompts",
      run: UpdateDefaultBatchCreatePromptsMigration,
    },
    {
      version: 29,
      name: "UpdateDefaultQueueStatePrompts",
      run: UpdateDefaultQueueStatePromptsMigration,
    },
    {
      version: 30,
      name: "UpdateDefaultFeedOrderPrompts",
      run: UpdateDefaultFeedOrderPromptsMigration,
    },
    { version: 31, name: "TasksNewestFirst", run: TasksNewestFirstMigration },
    {
      version: 32,
      name: "UpdateDefaultFirstMessageEventsPrompts",
      run: UpdateDefaultFirstMessageEventsPromptsMigration,
    },
    { version: 33, name: "Bots", run: BotsMigration },
    { version: 34, name: "BotAppearance", run: BotAppearanceMigration },
    { version: 35, name: "BotMemoryProposals", run: BotMemoryProposalsMigration },
    { version: 36, name: "BotMemoryOwner", run: BotMemoryOwnerMigration },
    { version: 37, name: "TaskThreadSeen", run: TaskThreadSeenMigration },
    { version: 38, name: "BotOneProject", run: BotOneProjectMigration },
    { version: 39, name: "TaskListSettings", run: TaskListSettingsMigration },
    { version: 40, name: "DropOrphanTaskEvents", run: DropOrphanTaskEventsMigration },
    { version: 41, name: "TaskAgentArchive", run: TaskAgentArchiveMigration },
    { version: 42, name: "ActiveTaskListIndex", run: ActiveTaskListIndexMigration },
    { version: 43, name: "TaskWorkflowVersion", run: TaskWorkflowVersionMigration },
    { version: 44, name: "InstructionUpdates", run: InstructionUpdatesMigration },
    { version: 45, name: "BotMemoryMode", run: BotMemoryModeMigration },
    { version: 46, name: "BotMentions", run: BotMentionsMigration },
    { version: 47, name: "Artifacts", run: ArtifactsMigration },
    { version: 48, name: "BotGroups", run: BotGroupsMigration },
    { version: 49, name: "BotMemorySearch", run: BotMemorySearchMigration },
    { version: 50, name: "BotIntroductions", run: BotIntroductionsMigration },
    { version: 51, name: "BotMemoryReview", run: BotMemoryReviewMigration },
    { version: 52, name: "BotSenders", run: BotSendersMigration },
    { version: 53, name: "BotGroupChats", run: BotGroupChatsMigration },
    { version: 54, name: "GroupTaskIndex", run: GroupTaskIndexMigration },
    { version: 55, name: "BotGroupSessions", run: BotGroupSessionsMigration },
    { version: 56, name: "TaskStartCeiling", run: TaskStartCeilingMigration },
    { version: 57, name: "GroupQuestions", run: GroupQuestionsMigration },
    { version: 58, name: "PlanOrchestrator", run: PlanOrchestratorMigration },
    { version: 59, name: "SharedMemory", run: SharedMemoryMigration },
    { version: 60, name: "PlanApproval", run: PlanApprovalMigration },
    { version: 61, name: "SharedMemoryHardening", run: SharedMemoryHardeningMigration },
    { version: 62, name: "PlanReadOnlyRun", run: PlanReadOnlyRunMigration },
    { version: 63, name: "SharedMemoryCursors", run: SharedMemoryCursorsMigration },
    { version: 64, name: "SharedMemoryForgetRepair", run: SharedMemoryForgetRepairMigration },
    { version: 65, name: "SharedMemoryProjectMoves", run: SharedMemoryProjectMovesMigration },
    { version: 66, name: "BotMemoryReviewCursors", run: BotMemoryReviewCursorsMigration },
    { version: 67, name: "BotConnections", run: BotConnectionsMigration },
    { version: 68, name: "MemoryHotPathIndexes", run: MemoryHotPathIndexesMigration },
    { version: 69, name: "GroupGoalBriefs", run: GroupGoalBriefsMigration },
  ],
} as const;
