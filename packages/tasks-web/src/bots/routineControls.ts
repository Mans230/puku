export const routineControlsDisabled = (
  archived: boolean,
  canEdit: boolean,
  busyId: string | null,
) => archived || !canEdit || busyId !== null;
