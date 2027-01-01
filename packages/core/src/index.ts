/** The schemamill version. */
export const version = '0.8.0';

export { diff } from './diff.ts';
export { canonicalIntType, effectiveIdentity } from './identity.ts';
export {
  canonicalDefaultPrivileges,
  canonicalGrants,
  canonicalRoutinePrivileges,
  compareDefaultPrivileges,
  compareGrants,
  compareRoutinePrivileges,
  mergeDefaultPrivilege,
  sameDefaultPrivileges,
  sameGrants,
} from './privileges.ts';
export {
  assertNever,
  plan,
  ProgrammableDependencyError,
  routineParameterReplaceBlocker,
  RoutineReplaceError,
  SequenceOwnershipError,
  ViewDependencyError,
} from './plan.ts';
export type { RoutineParameterReplaceBlocker, TransactionGroup } from './plan.ts';
export {
  defaultSequenceMax,
  defaultSequenceMin,
  effectiveSequence,
  sequenceTypeBounds,
  sequenceTypeChange,
} from './sequence.ts';
export {
  canonicalPolicies,
  canonicalRowLevelSecurity,
  initWorkspace,
  resolveWorkspace,
  serializeModel,
  writeWorkspaceModel,
  WORKSPACE_DIR_NAME,
  WORKSPACE_MODEL_FILE_NAME,
} from './workspace.ts';
export {
  compareIndexElements,
  indexElementsKey,
  sameIndexElements,
  serializeIndexElement,
} from './index-elements.ts';
export type { IndexElement } from './model.ts';
export {
  canonicalViewType,
  sameViewColumns,
  viewColumnIncompatibility,
  viewColumnsVerifiable,
} from './view-columns.ts';
export type { ViewColumnIncompatibility } from './view-columns.ts';
export type * from './diagnostic.ts';
export type * from './diff.ts';
export type * from './hazard.ts';
export type * from './identity.ts';
export type * from './model.ts';
export type * from './plan.ts';
export type * from './seam.ts';
export type * from './sequence.ts';
export type {
  WorkspaceDiagnosticCode,
  WorkspaceDiagnostic,
  WorkspaceResolution,
  WorkspaceInitResult,
  WorkspaceWriteResult,
} from './workspace.ts';
