import { assertNever, version } from '@schemamill/core';
import type {
  Change,
  CheckConstraint,
  Column,
  ColumnAttributes,
  ColumnFieldChange,
  CommentTarget,
  DefaultPrivilege,
  ExclusionConstraint,
  Diagnostic,
  Extension,
  ExtensionFieldChange,
  ExtensionIdentity,
  ForeignKey,
  GeneratedColumn,
  Grant,
  ObjectPrivilegeTarget,
  Hazard,
  HazardEntity,
  Identity,
  IdentityChange,
  IdentityFieldChange,
  Index,
  IndexOwner,
  Model,
  Policy,
  PolicyPhaseRefusal,
  PrimaryKey,
  ProgrammableObjectIdentity,
  RowLevelSecurity,
  Routine,
  RoutineArgument,
  RoutineFieldChange,
  RoutineIdentity,
  RoutinePrivilege,
  RoutineReference,
  Rule,
  RuleFieldChange,
  Sequence,
  SequenceFieldChange,
  SequenceIdentity,
  SequenceOwner,
  Step,
  Table,
  TableChange,
  TableIdentity,
  TransactionGroup,
  Trigger,
  TriggerFieldChange,
  UniqueConstraint,
  UnsupportedFormTarget,
  View,
  ViewDependency,
  ViewFieldChange,
  ViewIdentity,
  ViewOutputColumn,
} from '@schemamill/core';

import type { ImportedSideMetadata } from './run.ts';

/**
 * The structured-JSON document mapper.
 *
 * The command layer owns the streams: this module only builds a plain object with keys inserted
 * in the documented order, and `stringifyJsonDocument` renders the canonical bytes at the final
 * write site. Nothing here reads the clock, the filesystem, the locale, or the environment; the
 * same inputs always produce the same bytes. Every `Change`, `TableChange`, `Step`, and `Hazard`
 * variant has its own case ending in `assertNever`, so a future core kind fails the build until it
 * is mapped here too. Embedded model values reuse the field names and optional-field omission of
 * `serializeModel` ([ADR 0023](../docs/adr/0023-export-projects-the-model.md)); step payloads are
 * flattened exactly as the TypeScript unions read. No internal class leaves this module.
 */

/** One side as the mapper needs it: the provenance `run.ts` surfaces, plus the side's model. */
export type JsonSideInput = ImportedSideMetadata & { readonly model: Model };

/** Compare carries only changes; plan carries the declared target version and the plan result. */
export type JsonDocumentInput =
  | {
      readonly command: 'compare';
      readonly baseline: JsonSideInput;
      readonly target: JsonSideInput;
      readonly changes: readonly Change[];
    }
  | {
      readonly command: 'plan';
      readonly baseline: JsonSideInput;
      readonly target: JsonSideInput;
      readonly targetVersion: number;
      readonly steps: readonly Step[];
      readonly groups: readonly TransactionGroup[];
      readonly hazards: readonly Hazard[];
      /** A plan the renderer will refuse, when one of its policies has no safe phase. */
      readonly policyRefusal?: PolicyPhaseRefusal;
      /** The exact rendered Migration SQL bytes, present only under `plan --json-sql`. */
      readonly sql?: string;
    };

/** The family counts in `serializeModel` order, plus the opt-in default-privilege count. */
export interface JsonModelCounts {
  readonly tables: number;
  readonly sequences: number;
  readonly views: number;
  readonly extensions: number;
  /** Emitted after `extensions` only under `--json-counts`; 0 when the model declares none. */
  readonly defaultPrivileges?: number;
  readonly routines: number;
  readonly triggers: number;
  readonly rules: number;
}

/** A side's provenance: `path` is present exactly for a dump, never for a workspace. */
export interface JsonSideDto {
  readonly source: 'dump' | 'workspace';
  readonly path?: string;
  readonly model: JsonModelCounts;
}

/** A full import finding; `object` belongs to skip and flag, `offset` to a located position. */
export interface JsonDiagnosticDto {
  readonly kind: Diagnostic['kind'];
  readonly code: Diagnostic['code'];
  readonly object?: string;
  readonly message: string;
  readonly position?: {
    readonly line: number;
    readonly column: number;
    readonly offset: number;
  };
}

/** A half-open range of steps, in plan order. */
export interface JsonGroupDto {
  readonly start: number;
  readonly end: number;
  readonly transactional: boolean;
}

/** The fields common to both documents, in envelope order. */
export interface JsonEnvelope {
  readonly schemaVersion: 1;
  readonly command: 'compare' | 'plan';
  readonly schemamill: { readonly version: string };
  readonly workspace: { readonly root: string } | null;
  readonly sides: { readonly baseline: JsonSideDto; readonly target: JsonSideDto };
  readonly diagnostics: {
    readonly baseline: readonly JsonDiagnosticDto[];
    readonly target: readonly JsonDiagnosticDto[];
  };
}

/** The compare document: no hazards — hazards belong to plan's result alone. */
export interface CompareJsonDocument extends JsonEnvelope {
  readonly command: 'compare';
  readonly result: { readonly changes: readonly object[] };
}

/** The plan document: the semantic plan, with rendered SQL only under `plan --json-sql`. */
export interface PlanJsonDocument extends JsonEnvelope {
  readonly command: 'plan';
  readonly result: {
    readonly targetVersion: number;
    readonly steps: readonly object[];
    readonly groups: readonly JsonGroupDto[];
    readonly hazards: readonly object[];
    readonly policyRefusal?: JsonPolicyRefusalDto;
    /** Omitted on refusal and unless requested; never `null`. */
    readonly sql?: string;
  };
}

/** The first policy with no safe phase, projected as the identity and the two conflicting names. */
export interface JsonPolicyRefusalDto {
  readonly table: { readonly schema: string; readonly name: string };
  readonly policy: string;
  readonly addedIdentity: string;
  readonly removedIdentity: string;
}

export type JsonDocument = CompareJsonDocument | PlanJsonDocument;

/**
 * Builds one document for `input`. Key insertion order is the documented one: the envelope first,
 * then the command-specific result. Empty arrays are kept, never dropped.
 */
export function buildJsonDocument(input: JsonDocumentInput, includeCounts = false): JsonDocument {
  const envelope: JsonEnvelope = {
    schemaVersion: 1,
    command: input.command,
    schemamill: { version },
    workspace: workspaceOf(input),
    sides: {
      baseline: mapSide(input.baseline, includeCounts),
      target: mapSide(input.target, includeCounts),
    },
    diagnostics: {
      baseline: input.baseline.diagnostics.map(mapDiagnostic),
      target: input.target.diagnostics.map(mapDiagnostic),
    },
  };

  return input.command === 'compare'
    ? { ...envelope, command: 'compare', result: { changes: input.changes.map(mapChange) } }
    : {
        ...envelope,
        command: 'plan',
        result: {
          targetVersion: input.targetVersion,
          steps: input.steps.map(mapStep),
          groups: input.groups.map(mapGroup),
          hazards: input.hazards.map(mapHazard),
          ...(input.policyRefusal === undefined
            ? {}
            : { policyRefusal: mapPolicyPhaseRefusal(input.policyRefusal) }),
          ...(input.sql === undefined ? {} : { sql: input.sql }),
        },
      };
}

/**
 * The canonical bytes for a document: two-space indentation and exactly one trailing newline.
 * Call this at the command's final write site so a single place owns the formatting.
 */
export function stringifyJsonDocument(document: JsonDocument): string {
  return `${JSON.stringify(document, null, 2)}\n`;
}

/** At most one side resolves from a workspace; its root is the document's workspace root. */
function workspaceOf(input: JsonDocumentInput): { root: string } | null {
  const root =
    input.baseline.source === 'workspace'
      ? input.baseline.root
      : input.target.source === 'workspace'
        ? input.target.root
        : null;
  return root === null ? null : { root };
}

function mapSide(side: JsonSideInput, includeCounts: boolean): JsonSideDto {
  return side.source === 'dump'
    ? { source: 'dump', path: side.path, model: mapModelCounts(side.model, includeCounts) }
    : { source: 'workspace', model: mapModelCounts(side.model, includeCounts) };
}

function mapModelCounts(model: Model, includeCounts: boolean): JsonModelCounts {
  return {
    tables: model.tables.length,
    sequences: model.sequences.length,
    views: model.views.length,
    extensions: model.extensions.length,
    ...(includeCounts ? { defaultPrivileges: model.defaultPrivileges?.length ?? 0 } : {}),
    routines: model.routines?.length ?? 0,
    triggers: model.triggers?.length ?? 0,
    rules: model.rules?.length ?? 0,
  };
}

function mapDiagnostic(diagnostic: Diagnostic): JsonDiagnosticDto {
  return {
    kind: diagnostic.kind,
    code: diagnostic.code,
    ...(diagnostic.kind === 'error' ? {} : { object: diagnostic.object }),
    message: diagnostic.message,
    ...(diagnostic.position === undefined
      ? {}
      : {
          position: {
            line: diagnostic.position.line,
            column: diagnostic.position.column,
            offset: diagnostic.position.offset,
          },
        }),
  };
}

function mapGroup(group: TransactionGroup): JsonGroupDto {
  return { start: group.start, end: group.end, transactional: group.transactional };
}

function mapPolicyPhaseRefusal(refusal: PolicyPhaseRefusal): JsonPolicyRefusalDto {
  return {
    table: { schema: refusal.table.schema, name: refusal.table.name },
    policy: refusal.policy,
    addedIdentity: refusal.addedIdentity,
    removedIdentity: refusal.removedIdentity,
  };
}

// --- Model payloads, using serializeModel's field names and optional omission -----------------

function mapTableIdentity(identity: TableIdentity): object {
  return { schema: identity.schema, name: identity.name };
}

function mapRoutineIdentity(identity: RoutineIdentity): object {
  return { schema: identity.schema, name: identity.name };
}

function mapProgrammableObjectIdentity(identity: ProgrammableObjectIdentity): object {
  return { table: mapTableIdentity(identity.table), name: identity.name };
}

/**
 * A refusal target: the table variant keeps the bare `TableIdentity` spelling, and the
 * programmable families carry their `kind` discriminant and nested identity.
 */
function mapUnsupportedFormTarget(target: UnsupportedFormTarget): object {
  if (!('kind' in target)) return mapTableIdentity(target);
  switch (target.kind) {
    case 'routine':
      return { kind: 'routine', routine: mapRoutineIdentity(target.routine) };
    case 'trigger':
      return { kind: 'trigger', trigger: mapProgrammableObjectIdentity(target.trigger) };
    case 'rule':
      return { kind: 'rule', rule: mapProgrammableObjectIdentity(target.rule) };
    default:
      return assertNever(target, 'UnsupportedFormTarget');
  }
}

function mapSequenceIdentity(identity: SequenceIdentity): object {
  return { schema: identity.schema, name: identity.name };
}

function mapViewIdentity(identity: ViewIdentity): object {
  return { schema: identity.schema, name: identity.name };
}

function mapExtensionIdentity(identity: ExtensionIdentity): object {
  return { name: identity.name };
}

function mapOwner(owner: SequenceOwner): object {
  return { table: mapTableIdentity(owner.table), column: owner.column };
}

function mapColumnAttributes(attributes: ColumnAttributes): object {
  return {
    type: attributes.type,
    ...(attributes.collation === undefined ? {} : { collation: attributes.collation }),
    ...(attributes.storage === undefined ? {} : { storage: attributes.storage }),
    ...(attributes.compression === undefined ? {} : { compression: attributes.compression }),
    ...(attributes.statisticsTarget === undefined
      ? {}
      : { statisticsTarget: attributes.statisticsTarget }),
  };
}

function mapIdentity(identity: Identity): object {
  return {
    generated: identity.generated,
    ...(identity.sequenceName === undefined
      ? {}
      : { sequenceName: mapSequenceIdentity(identity.sequenceName) }),
    increment: identity.increment,
    minValue: identity.minValue,
    maxValue: identity.maxValue,
    start: identity.start,
    cache: identity.cache,
    cycle: identity.cycle,
    ...(identity.comment === undefined ? {} : { comment: identity.comment }),
  };
}

function mapColumn(column: Column): object {
  return {
    name: column.name,
    type: column.type,
    notNull: column.notNull,
    ...(column.notNullName === undefined ? {} : { notNullName: column.notNullName }),
    ...(column.notNullComment === undefined ? {} : { notNullComment: column.notNullComment }),
    ...(column.default === undefined ? {} : { default: column.default }),
    ...(column.generated === undefined ? {} : { generated: mapGeneratedColumn(column.generated) }),
    ...(column.identity === undefined ? {} : { identity: mapIdentity(column.identity) }),
    ...(column.collation === undefined ? {} : { collation: column.collation }),
    ...(column.storage === undefined ? {} : { storage: column.storage }),
    ...(column.compression === undefined ? {} : { compression: column.compression }),
    ...(column.statisticsTarget === undefined ? {} : { statisticsTarget: column.statisticsTarget }),
    ...(column.comment === undefined ? {} : { comment: column.comment }),
  };
}

function mapPrimaryKey(key: PrimaryKey): object {
  return {
    ...(key.name === undefined ? {} : { name: key.name }),
    columns: [...key.columns],
    ...(key.deferrable === undefined ? {} : { deferrable: key.deferrable }),
    ...(key.initiallyDeferred === undefined ? {} : { initiallyDeferred: key.initiallyDeferred }),
    ...(key.comment === undefined ? {} : { comment: key.comment }),
  };
}

function mapUniqueConstraint(constraint: UniqueConstraint): object {
  return {
    ...(constraint.name === undefined ? {} : { name: constraint.name }),
    columns: [...constraint.columns],
    ...(constraint.deferrable === undefined ? {} : { deferrable: constraint.deferrable }),
    ...(constraint.initiallyDeferred === undefined
      ? {}
      : { initiallyDeferred: constraint.initiallyDeferred }),
    ...(constraint.comment === undefined ? {} : { comment: constraint.comment }),
  };
}

function mapCheckConstraint(constraint: CheckConstraint): object {
  return {
    ...(constraint.name === undefined ? {} : { name: constraint.name }),
    expression: constraint.expression,
    ...(constraint.enforcement === undefined ? {} : { enforcement: constraint.enforcement }),
    ...(constraint.comment === undefined ? {} : { comment: constraint.comment }),
  };
}

function mapForeignKey(foreignKey: ForeignKey): object {
  return {
    ...(foreignKey.name === undefined ? {} : { name: foreignKey.name }),
    columns: [...foreignKey.columns],
    referencedTable: mapTableIdentity(foreignKey.referencedTable),
    referencedColumns: [...foreignKey.referencedColumns],
    ...(foreignKey.onUpdate === undefined ? {} : { onUpdate: foreignKey.onUpdate }),
    ...(foreignKey.onDelete === undefined ? {} : { onDelete: foreignKey.onDelete }),
    ...(foreignKey.enforcement === undefined ? {} : { enforcement: foreignKey.enforcement }),
    ...(foreignKey.deferrable === undefined ? {} : { deferrable: foreignKey.deferrable }),
    ...(foreignKey.initiallyDeferred === undefined
      ? {}
      : { initiallyDeferred: foreignKey.initiallyDeferred }),
    ...(foreignKey.comment === undefined ? {} : { comment: foreignKey.comment }),
  };
}

function mapExclusionConstraint(exclusionConstraint: ExclusionConstraint): object {
  return {
    ...(exclusionConstraint.name === undefined ? {} : { name: exclusionConstraint.name }),
    elements: exclusionConstraint.elements,
    ...(exclusionConstraint.accessMethod === undefined
      ? {}
      : { accessMethod: exclusionConstraint.accessMethod }),
    ...(exclusionConstraint.where === undefined ? {} : { where: exclusionConstraint.where }),
    ...(exclusionConstraint.deferrable === undefined
      ? {}
      : { deferrable: exclusionConstraint.deferrable }),
    ...(exclusionConstraint.initiallyDeferred === undefined
      ? {}
      : { initiallyDeferred: exclusionConstraint.initiallyDeferred }),
    ...(exclusionConstraint.comment === undefined ? {} : { comment: exclusionConstraint.comment }),
  };
}

function mapIndex(index: Index): object {
  return {
    ...(index.name === undefined ? {} : { name: index.name }),
    unique: index.unique,
    columns: index.columns.map((element) =>
      typeof element === 'string' ? element : { expression: element.expression },
    ),
    ...(index.include === undefined ? {} : { include: [...index.include] }),
    ...(index.where === undefined ? {} : { where: index.where }),
    ...(index.concurrently === undefined ? {} : { concurrently: index.concurrently }),
    ...(index.comment === undefined ? {} : { comment: index.comment }),
  };
}

function mapSequence(sequence: Sequence): object {
  return {
    schema: sequence.schema,
    name: sequence.name,
    dataType: sequence.dataType,
    increment: sequence.increment,
    minValue: sequence.minValue,
    maxValue: sequence.maxValue,
    start: sequence.start,
    cache: sequence.cache,
    cycle: sequence.cycle,
    ...(sequence.ownedBy === undefined ? {} : { ownedBy: mapOwner(sequence.ownedBy) }),
    ...(sequence.owner === undefined ? {} : { owner: sequence.owner }),
    ...(sequence.privileges === undefined ? {} : { privileges: sequence.privileges.map(mapGrant) }),
    ...(sequence.comment === undefined ? {} : { comment: sequence.comment }),
  };
}

function mapViewOutputColumn(column: ViewOutputColumn): object {
  return {
    name: column.name,
    type: column.type,
    ...(column.comment === undefined ? {} : { comment: column.comment }),
  };
}

function mapViewDependency(dependency: ViewDependency): object {
  return { kind: dependency.kind, schema: dependency.schema, name: dependency.name };
}

function mapView(view: View): object {
  return {
    schema: view.schema,
    name: view.name,
    materialized: view.materialized,
    definition: view.definition,
    ...(view.columns === undefined || view.columns.length === 0
      ? {}
      : { columns: view.columns.map(mapViewOutputColumn) }),
    ...(view.dependsOn === undefined || view.dependsOn.length === 0
      ? {}
      : { dependsOn: view.dependsOn.map(mapViewDependency) }),
    ...(view.indexes === undefined || view.indexes.length === 0
      ? {}
      : { indexes: view.indexes.map(mapIndex) }),
    ...(view.checkOption === undefined ? {} : { checkOption: view.checkOption }),
    ...(view.comment === undefined ? {} : { comment: view.comment }),
  };
}

function mapExtension(extension: Extension): object {
  return {
    schema: extension.schema,
    name: extension.name,
    ...(extension.comment === undefined ? {} : { comment: extension.comment }),
  };
}

/** A routine reference: identity, canonical argument types, and kind. */
function mapRoutineReference(reference: RoutineReference): object {
  return {
    schema: reference.schema,
    name: reference.name,
    args: [...reference.args],
    kind: reference.kind,
  };
}

/** One routine privilege: the grant fields plus the explicit action. */
function mapRoutinePrivilege(privilege: RoutinePrivilege): object {
  return { ...mapGrant(privilege), action: privilege.action };
}

/** One routine argument: mode, optional name, opaque type, and optional default. */
function mapRoutineArgument(argument: RoutineArgument): object {
  return {
    mode: argument.mode,
    ...(argument.name === undefined ? {} : { name: argument.name }),
    type: argument.type,
    ...(argument.default === undefined ? {} : { default: argument.default }),
  };
}

/** A routine, with `serializeModel`'s field names and optional-field omission. */
function mapRoutine(routine: Routine): object {
  return {
    schema: routine.schema,
    name: routine.name,
    args: [...routine.args],
    kind: routine.kind,
    ...(routine.parameters === undefined
      ? {}
      : { parameters: routine.parameters.map(mapRoutineArgument) }),
    body: routine.body,
    bodyKind: routine.bodyKind,
    ...(routine.language === undefined ? {} : { language: routine.language }),
    volatility: routine.volatility,
    strict: routine.strict,
    security: routine.security,
    parallel: routine.parallel,
    ...(routine.cost === undefined ? {} : { cost: routine.cost }),
    ...(routine.rows === undefined ? {} : { rows: routine.rows }),
    ...(routine.support === undefined ? {} : { support: routine.support }),
    ...(routine.set === undefined ? {} : { set: { ...routine.set } }),
    ...(routine.window === undefined ? {} : { window: routine.window }),
    ...(routine.leakproof === undefined ? {} : { leakproof: routine.leakproof }),
    ...(routine.returnType === undefined ? {} : { returnType: routine.returnType }),
    ...(routine.owner === undefined ? {} : { owner: routine.owner }),
    ...(routine.privileges === undefined
      ? {}
      : { privileges: routine.privileges.map(mapRoutinePrivilege) }),
    ...(routine.comment === undefined ? {} : { comment: routine.comment }),
    ...(routine.replace === true ? { replace: true } : {}),
    ...(routine.unsupportedForms === undefined
      ? {}
      : {
          unsupportedForms: routine.unsupportedForms.map((form) => ({
            ...form,
            position: { ...form.position },
          })),
        }),
  };
}

/** A trigger, with `serializeModel`'s field names and optional-field omission. */
function mapTrigger(trigger: Trigger): object {
  return {
    table: mapTableIdentity(trigger.table),
    name: trigger.name,
    timing: trigger.timing,
    events: [...trigger.events],
    ...(trigger.level === undefined ? {} : { level: trigger.level }),
    function: mapTableIdentity(trigger.function),
    ...(trigger.columns === undefined ? {} : { columns: [...trigger.columns] }),
    ...(trigger.when === undefined ? {} : { when: trigger.when }),
    ...(trigger.constraint === undefined ? {} : { constraint: trigger.constraint }),
    ...(trigger.comment === undefined ? {} : { comment: trigger.comment }),
    ...(trigger.unsupportedForms === undefined
      ? {}
      : {
          unsupportedForms: trigger.unsupportedForms.map((form) => ({
            ...form,
            position: { ...form.position },
          })),
        }),
  };
}

/** A rule, with `serializeModel`'s field names and optional-field omission. */
function mapRule(rule: Rule): object {
  return {
    table: mapTableIdentity(rule.table),
    name: rule.name,
    event: rule.event,
    ...(rule.also === true ? { also: true } : {}),
    ...(rule.where === undefined ? {} : { where: rule.where }),
    ...(rule.comment === undefined ? {} : { comment: rule.comment }),
    ...(rule.unsupportedForms === undefined
      ? {}
      : {
          unsupportedForms: rule.unsupportedForms.map((form) => ({
            ...form,
            position: { ...form.position },
          })),
        }),
  };
}

function mapTable(table: Table): object {
  return {
    schema: table.schema,
    name: table.name,
    columns: table.columns.map(mapColumn),
    ...(table.primaryKey === undefined ? {} : { primaryKey: mapPrimaryKey(table.primaryKey) }),
    foreignKeys: table.foreignKeys.map(mapForeignKey),
    uniqueConstraints: table.uniqueConstraints.map(mapUniqueConstraint),
    checkConstraints: table.checkConstraints.map(mapCheckConstraint),
    ...(table.exclusionConstraints === undefined
      ? {}
      : { exclusionConstraints: table.exclusionConstraints.map(mapExclusionConstraint) }),
    indexes: table.indexes.map(mapIndex),
    policies: table.policies.map(mapPolicy),
    ...(table.rowLevelSecurity === undefined
      ? {}
      : { rowLevelSecurity: mapRowLevelSecurity(table.rowLevelSecurity) }),
    ...(table.persistence === undefined ? {} : { persistence: table.persistence }),
    ...(table.storageParameters === undefined
      ? {}
      : { storageParameters: { ...table.storageParameters } }),
    ...(table.partition === undefined
      ? {}
      : { partition: { strategy: table.partition.strategy, key: [...table.partition.key] } }),
    ...(table.partitionOf === undefined ? {} : { partitionOf: structuredClone(table.partitionOf) }),
    ...(table.partitionDetach === undefined
      ? {}
      : { partitionDetach: structuredClone(table.partitionDetach) }),
    ...(table.unsupportedForms === undefined
      ? {}
      : {
          unsupportedForms: table.unsupportedForms.map((form) => ({
            ...form,
            position: { ...form.position },
          })),
        }),
    ...(table.owner === undefined ? {} : { owner: table.owner }),
    ...(table.privileges === undefined ? {} : { privileges: table.privileges.map(mapGrant) }),
    ...(table.comment === undefined ? {} : { comment: table.comment }),
  };
}

/** One grant: the `ALL` marker or an explicit list, then columns and the grant option. */
function mapGrant(grant: Grant): object {
  return {
    grantee: grant.grantee,
    privileges: grant.privileges === 'ALL' ? 'ALL' : [...grant.privileges],
    ...(grant.columns === undefined ? {} : { columns: [...grant.columns] }),
    ...(grant.grantOption === undefined ? {} : { grantOption: grant.grantOption }),
  };
}

/** One default-privilege scope, with roles, schemas, action, object type, and grants. */
function mapDefaultPrivilege(privilege: DefaultPrivilege): object {
  return {
    ...(privilege.roles === undefined ? {} : { roles: [...privilege.roles] }),
    ...(privilege.schemas === undefined ? {} : { schemas: [...privilege.schemas] }),
    objectType: privilege.objectType,
    kind: privilege.kind,
    grants: privilege.grants.map(mapGrant),
  };
}

/** The table, sequence, or routine a privilege step addresses. */
function mapPrivilegeObject(object: ObjectPrivilegeTarget): object {
  switch (object.kind) {
    case 'table':
      return { kind: 'table', table: mapTableIdentity(object.table) };
    case 'sequence':
      return { kind: 'sequence', sequence: mapSequenceIdentity(object.sequence) };
    case 'routine':
      return { kind: 'routine', routine: mapRoutineReference(object.routine) };
    default:
      return assertNever(object, 'ObjectPrivilegeTarget');
  }
}

function mapIndexOwner(owner: IndexOwner): object {
  switch (owner.kind) {
    case 'table':
      return { kind: 'table', table: mapTableIdentity(owner.table) };
    case 'materialized-view':
      return { kind: 'materialized-view', view: mapViewIdentity(owner.view) };
    default:
      return assertNever(owner, 'IndexOwner');
  }
}

// --- Differing-field payloads: field, before?, after?, converted? ------------------------------

function isSequenceOwner(value: unknown): value is SequenceOwner {
  return typeof value === 'object' && value !== null && 'table' in value && 'column' in value;
}

function mapFieldPair(field: string, before: unknown, after: unknown, converted?: boolean): object {
  return {
    field,
    ...(before === undefined
      ? {}
      : { before: isSequenceOwner(before) ? mapOwner(before) : before }),
    ...(after === undefined ? {} : { after: isSequenceOwner(after) ? mapOwner(after) : after }),
    ...(converted === undefined ? {} : { converted }),
  };
}

function mapColumnFieldChange(change: ColumnFieldChange): object {
  if (change.field === 'generated') {
    return {
      field: 'generated',
      ...(change.before === undefined ? {} : { before: mapGeneratedColumn(change.before) }),
      ...(change.after === undefined ? {} : { after: mapGeneratedColumn(change.after) }),
    };
  }
  return mapFieldPair(change.field, change.before, change.after);
}

/** One generation descriptor in the JSON shape. */
function mapGeneratedColumn(generated: GeneratedColumn): object {
  return { expression: generated.expression, stored: generated.stored };
}

function mapIdentityFieldChange(change: IdentityFieldChange): object {
  return mapFieldPair(
    change.field,
    change.before,
    change.after,
    'converted' in change ? change.converted : undefined,
  );
}

function mapSequenceFieldChange(change: SequenceFieldChange): object {
  if (change.field === 'privileges') {
    return {
      field: 'privileges',
      ...(change.before === undefined ? {} : { before: change.before.map(mapGrant) }),
      ...(change.after === undefined ? {} : { after: change.after.map(mapGrant) }),
    };
  }
  return mapFieldPair(
    change.field,
    change.before,
    change.after,
    'converted' in change ? change.converted : undefined,
  );
}

function mapViewFieldChange(change: ViewFieldChange): object {
  if (change.field !== 'columns') {
    return mapFieldPair(change.field, change.before, change.after);
  }
  return {
    field: 'columns',
    ...(change.before === undefined ? {} : { before: change.before.map(mapViewOutputColumn) }),
    ...(change.after === undefined ? {} : { after: change.after.map(mapViewOutputColumn) }),
    ...(change.column === undefined ? {} : { column: change.column }),
    ...(change.reason === undefined ? {} : { reason: change.reason }),
  };
}

function mapExtensionFieldChange(change: ExtensionFieldChange): object {
  return mapFieldPair(change.field, change.before, change.after);
}

function mapRoutineFieldChange(change: RoutineFieldChange): object {
  if (change.field === 'parameters') {
    return {
      field: 'parameters',
      ...(change.before === undefined ? {} : { before: change.before.map(mapRoutineArgument) }),
      ...(change.after === undefined ? {} : { after: change.after.map(mapRoutineArgument) }),
    };
  }
  if (change.field === 'privileges') {
    return {
      field: 'privileges',
      ...(change.before === undefined ? {} : { before: change.before.map(mapRoutinePrivilege) }),
      ...(change.after === undefined ? {} : { after: change.after.map(mapRoutinePrivilege) }),
    };
  }
  if (change.field === 'set') {
    return {
      field: 'set',
      ...(change.before === undefined ? {} : { before: { ...change.before } }),
      ...(change.after === undefined ? {} : { after: { ...change.after } }),
    };
  }
  return mapFieldPair(change.field, change.before, change.after);
}

function mapTriggerFieldChange(change: TriggerFieldChange): object {
  switch (change.field) {
    case 'events':
      return { field: 'events', before: [...change.before], after: [...change.after] };
    case 'function':
      return {
        field: 'function',
        before: mapTableIdentity(change.before),
        after: mapTableIdentity(change.after),
      };
    case 'columns':
      return {
        field: 'columns',
        ...(change.before === undefined ? {} : { before: [...change.before] }),
        ...(change.after === undefined ? {} : { after: [...change.after] }),
      };
    case 'timing':
    case 'level':
    case 'when':
    case 'constraint':
      return mapFieldPair(change.field, change.before, change.after);
    default:
      return assertNever(change, 'TriggerFieldChange');
  }
}

function mapRuleFieldChange(change: RuleFieldChange): object {
  return mapFieldPair(change.field, change.before, change.after);
}

// --- Comment targets and hazard entities ------------------------------------------------------

function mapCommentTarget(target: CommentTarget): object {
  switch (target.kind) {
    case 'table':
      return { kind: 'table', table: mapTableIdentity(target.table) };
    case 'column':
      return { kind: 'column', table: mapTableIdentity(target.table), column: target.column };
    case 'identity-sequence':
      return {
        kind: 'identity-sequence',
        table: mapTableIdentity(target.table),
        column: target.column,
        ...(target.sequenceName === undefined
          ? {}
          : { sequenceName: mapSequenceIdentity(target.sequenceName) }),
      };
    case 'not-null':
      return {
        kind: 'not-null',
        table: mapTableIdentity(target.table),
        column: mapColumn(target.column),
      };
    case 'sequence':
      return { kind: 'sequence', sequence: mapSequenceIdentity(target.sequence) };
    case 'view':
      return {
        kind: 'view',
        view: mapViewIdentity(target.view),
        materialized: target.materialized,
      };
    case 'view-column':
      return {
        kind: 'view-column',
        view: mapViewIdentity(target.view),
        column: target.column,
      };
    case 'extension':
      return { kind: 'extension', extension: mapExtensionIdentity(target.extension) };
    case 'routine':
      return { kind: 'routine', routine: mapRoutineReference(target.routine) };
    case 'trigger':
      return { kind: 'trigger', trigger: mapProgrammableObjectIdentity(target.trigger) };
    case 'rule':
      return { kind: 'rule', rule: mapProgrammableObjectIdentity(target.rule) };
    case 'index':
      return {
        kind: 'index',
        table: mapTableIdentity(target.table),
        index: mapIndex(target.index),
      };
    case 'primary-key':
      return {
        kind: 'primary-key',
        table: mapTableIdentity(target.table),
        primaryKey: mapPrimaryKey(target.primaryKey),
      };
    case 'unique-constraint':
      return {
        kind: 'unique-constraint',
        table: mapTableIdentity(target.table),
        uniqueConstraint: mapUniqueConstraint(target.uniqueConstraint),
      };
    case 'check-constraint':
      return {
        kind: 'check-constraint',
        table: mapTableIdentity(target.table),
        checkConstraint: mapCheckConstraint(target.checkConstraint),
      };
    case 'foreign-key':
      return {
        kind: 'foreign-key',
        table: mapTableIdentity(target.table),
        foreignKey: mapForeignKey(target.foreignKey),
      };
    case 'exclusion-constraint':
      return {
        kind: 'exclusion-constraint',
        table: mapTableIdentity(target.table),
        exclusionConstraint: mapExclusionConstraint(target.exclusionConstraint),
      };
    default:
      return assertNever(target, 'CommentTarget');
  }
}

/**
 * A refused form's hazard identity key: the table variant keeps its original top-level `table`
 * spelling, and the programmable families nest their identity under their own key.
 */
function mapRefusedFormIdentity(entity: Extract<HazardEntity, { kind: 'refused-form' }>): object {
  if ('table' in entity) return { table: mapTableIdentity(entity.table) };
  if ('routine' in entity) return { routine: mapRoutineIdentity(entity.routine) };
  if ('trigger' in entity) return { trigger: mapProgrammableObjectIdentity(entity.trigger) };
  return { rule: mapProgrammableObjectIdentity(entity.rule) };
}

function mapHazardEntity(entity: HazardEntity): object {
  switch (entity.kind) {
    case 'sequence':
      return { kind: 'sequence', sequence: mapSequenceIdentity(entity.sequence) };
    case 'identity-column':
      return {
        kind: 'identity-column',
        table: mapTableIdentity(entity.table),
        column: entity.column,
      };
    case 'generated-column':
      return {
        kind: 'generated-column',
        table: mapTableIdentity(entity.table),
        column: entity.column,
      };
    case 'table':
      return { kind: 'table', table: mapTableIdentity(entity.table) };
    case 'name-collision':
      return {
        kind: 'name-collision',
        scope: entity.scope,
        schema: entity.schema,
        ...(entity.table === undefined ? {} : { table: entity.table }),
        names: [entity.names[0], entity.names[1]],
      };
    case 'unsupported-declaration':
      return {
        kind: 'unsupported-declaration',
        schema: entity.schema,
        ...(entity.table === undefined ? {} : { table: entity.table }),
        declaration: entity.declaration,
        targetVersion: entity.targetVersion,
        floor: entity.floor,
      };
    case 'refused-form':
      return {
        kind: 'refused-form',
        ...mapRefusedFormIdentity(entity),
        form: entity.form,
        detail: entity.detail,
        position: { ...entity.position },
      };
    case 'partition-detach':
      return {
        kind: 'partition-detach',
        table: mapTableIdentity(entity.table),
        mode: entity.mode,
      };
    default:
      return assertNever(entity, 'HazardEntity');
  }
}

// --- Change, TableChange, Step and Hazard DTOs -------------------------------------------------

function mapChange(change: Change): object {
  switch (change.kind) {
    case 'table-added':
      return { kind: 'table-added', table: mapTable(change.table) };
    case 'table-removed':
      return { kind: 'table-removed', table: mapTable(change.table) };
    case 'table-changed':
      return {
        kind: 'table-changed',
        table: mapTableIdentity(change.table),
        changes: change.changes.map(mapTableChange),
      };
    case 'sequence-added':
      return { kind: 'sequence-added', sequence: mapSequence(change.sequence) };
    case 'sequence-removed':
      return { kind: 'sequence-removed', sequence: mapSequence(change.sequence) };
    case 'sequence-changed':
      return {
        kind: 'sequence-changed',
        sequence: mapSequenceIdentity(change.sequence),
        changes: change.changes.map(mapSequenceFieldChange),
      };
    case 'view-added':
      return { kind: 'view-added', view: mapView(change.view) };
    case 'view-removed':
      return { kind: 'view-removed', view: mapView(change.view) };
    case 'view-changed':
      return {
        kind: 'view-changed',
        view: mapViewIdentity(change.view),
        changes: change.changes.map(mapViewFieldChange),
        before: mapView(change.before),
        after: mapView(change.after),
      };
    case 'view-index-added':
      return {
        kind: 'view-index-added',
        owner: mapIndexOwner(change.owner),
        index: mapIndex(change.index),
      };
    case 'view-index-removed':
      return {
        kind: 'view-index-removed',
        owner: mapIndexOwner(change.owner),
        index: mapIndex(change.index),
      };
    case 'view-index-changed':
      return {
        kind: 'view-index-changed',
        owner: mapIndexOwner(change.owner),
        before: mapIndex(change.before),
        after: mapIndex(change.after),
      };
    case 'extension-added':
      return { kind: 'extension-added', extension: mapExtension(change.extension) };
    case 'extension-removed':
      return { kind: 'extension-removed', extension: mapExtension(change.extension) };
    case 'extension-changed':
      return {
        kind: 'extension-changed',
        extension: mapExtensionIdentity(change.extension),
        changes: change.changes.map(mapExtensionFieldChange),
      };
    case 'routine-added':
      return { kind: 'routine-added', routine: mapRoutine(change.routine) };
    case 'routine-removed':
      return { kind: 'routine-removed', routine: mapRoutine(change.routine) };
    case 'routine-changed':
      return {
        kind: 'routine-changed',
        routine: mapRoutineReference(change.routine),
        changes: change.changes.map(mapRoutineFieldChange),
        before: mapRoutine(change.before),
        after: mapRoutine(change.after),
      };
    case 'trigger-added':
      return { kind: 'trigger-added', trigger: mapTrigger(change.trigger) };
    case 'trigger-removed':
      return { kind: 'trigger-removed', trigger: mapTrigger(change.trigger) };
    case 'trigger-changed':
      return {
        kind: 'trigger-changed',
        trigger: mapProgrammableObjectIdentity(change.trigger),
        changes: change.changes.map(mapTriggerFieldChange),
        before: mapTrigger(change.before),
        after: mapTrigger(change.after),
      };
    case 'rule-added':
      return { kind: 'rule-added', rule: mapRule(change.rule) };
    case 'rule-removed':
      return { kind: 'rule-removed', rule: mapRule(change.rule) };
    case 'rule-changed':
      return {
        kind: 'rule-changed',
        rule: mapProgrammableObjectIdentity(change.rule),
        changes: change.changes.map(mapRuleFieldChange),
        before: mapRule(change.before),
        after: mapRule(change.after),
      };
    case 'default-privileges-changed':
      return {
        kind: 'default-privileges-changed',
        before: change.before.map(mapDefaultPrivilege),
        after: change.after.map(mapDefaultPrivilege),
      };
    case 'comment-changed':
      return {
        kind: 'comment-changed',
        target: mapCommentTarget(change.target),
        ...(change.before === undefined ? {} : { before: change.before }),
        ...(change.after === undefined ? {} : { after: change.after }),
      };
    default:
      return assertNever(change, 'Change');
  }
}

/** A policy's canonical fields, in declaration order. */
function mapPolicy(policy: Policy): object {
  return {
    name: policy.name,
    command: policy.command,
    permissive: policy.permissive,
    roles: [...policy.roles],
    ...(policy.using === undefined ? {} : { using: policy.using }),
    ...(policy.withCheck === undefined ? {} : { withCheck: policy.withCheck }),
  };
}

function mapRowLevelSecurity(value: RowLevelSecurity): object {
  return { enabled: value.enabled, forced: value.forced };
}

function mapTableChange(change: TableChange): object {
  switch (change.kind) {
    case 'column-added':
      return { kind: 'column-added', column: mapColumn(change.column) };
    case 'column-removed':
      return { kind: 'column-removed', column: mapColumn(change.column) };
    case 'column-changed':
      return {
        kind: 'column-changed',
        name: change.name,
        fields: change.fields.map(mapColumnFieldChange),
        ...(change.identity === undefined ? {} : { identity: mapIdentityChange(change.identity) }),
        ...(change.attributes === undefined
          ? {}
          : { attributes: mapColumnAttributes(change.attributes) }),
      };
    case 'primary-key-added':
      return { kind: 'primary-key-added', primaryKey: mapPrimaryKey(change.primaryKey) };
    case 'primary-key-removed':
      return { kind: 'primary-key-removed', primaryKey: mapPrimaryKey(change.primaryKey) };
    case 'primary-key-changed':
      return {
        kind: 'primary-key-changed',
        before: mapPrimaryKey(change.before),
        after: mapPrimaryKey(change.after),
      };
    case 'foreign-key-added':
      return { kind: 'foreign-key-added', foreignKey: mapForeignKey(change.foreignKey) };
    case 'foreign-key-removed':
      return { kind: 'foreign-key-removed', foreignKey: mapForeignKey(change.foreignKey) };
    case 'foreign-key-changed':
      return {
        kind: 'foreign-key-changed',
        before: mapForeignKey(change.before),
        after: mapForeignKey(change.after),
      };
    case 'unique-constraint-added':
      return {
        kind: 'unique-constraint-added',
        uniqueConstraint: mapUniqueConstraint(change.uniqueConstraint),
      };
    case 'unique-constraint-removed':
      return {
        kind: 'unique-constraint-removed',
        uniqueConstraint: mapUniqueConstraint(change.uniqueConstraint),
      };
    case 'unique-constraint-changed':
      return {
        kind: 'unique-constraint-changed',
        before: mapUniqueConstraint(change.before),
        after: mapUniqueConstraint(change.after),
      };
    case 'check-constraint-added':
      return {
        kind: 'check-constraint-added',
        checkConstraint: mapCheckConstraint(change.checkConstraint),
      };
    case 'check-constraint-removed':
      return {
        kind: 'check-constraint-removed',
        checkConstraint: mapCheckConstraint(change.checkConstraint),
      };
    case 'check-constraint-changed':
      return {
        kind: 'check-constraint-changed',
        before: mapCheckConstraint(change.before),
        after: mapCheckConstraint(change.after),
      };
    case 'exclusion-constraint-added':
      return {
        kind: 'exclusion-constraint-added',
        exclusionConstraint: mapExclusionConstraint(change.exclusionConstraint),
      };
    case 'exclusion-constraint-removed':
      return {
        kind: 'exclusion-constraint-removed',
        exclusionConstraint: mapExclusionConstraint(change.exclusionConstraint),
      };
    case 'exclusion-constraint-changed':
      return {
        kind: 'exclusion-constraint-changed',
        before: mapExclusionConstraint(change.before),
        after: mapExclusionConstraint(change.after),
      };
    case 'index-added':
      return { kind: 'index-added', index: mapIndex(change.index) };
    case 'index-removed':
      return { kind: 'index-removed', index: mapIndex(change.index) };
    case 'index-changed':
      return {
        kind: 'index-changed',
        before: mapIndex(change.before),
        after: mapIndex(change.after),
      };
    case 'policy-added':
      return { kind: 'policy-added', policy: mapPolicy(change.policy) };
    case 'policy-removed':
      return { kind: 'policy-removed', policy: mapPolicy(change.policy) };
    case 'policy-changed':
      return {
        kind: 'policy-changed',
        before: mapPolicy(change.before),
        after: mapPolicy(change.after),
      };
    case 'row-level-security-changed':
      return {
        kind: 'row-level-security-changed',
        ...(change.before === undefined ? {} : { before: mapRowLevelSecurity(change.before) }),
        ...(change.after === undefined ? {} : { after: mapRowLevelSecurity(change.after) }),
      };
    case 'storage-parameters-changed':
      return {
        kind: 'storage-parameters-changed',
        before: { ...change.before },
        after: { ...change.after },
      };
    case 'persistence-changed':
      return {
        kind: 'persistence-changed',
        ...(change.before === undefined ? {} : { before: change.before }),
        ...(change.after === undefined ? {} : { after: change.after }),
      };
    case 'partition-changed':
      return {
        kind: 'partition-changed',
        ...(change.before === undefined
          ? {}
          : { before: { strategy: change.before.strategy, key: [...change.before.key] } }),
        ...(change.after === undefined
          ? {}
          : { after: { strategy: change.after.strategy, key: [...change.after.key] } }),
      };
    case 'partition-membership-changed':
      return {
        kind: 'partition-membership-changed',
        ...(change.before === undefined ? {} : { before: structuredClone(change.before) }),
        ...(change.after === undefined ? {} : { after: structuredClone(change.after) }),
      };
    case 'partition-detach':
      return {
        kind: 'partition-detach',
        parent: mapTableIdentity(change.parent),
        ...(change.mode === undefined ? {} : { mode: change.mode }),
      };
    case 'unsupported-form':
      return {
        kind: 'unsupported-form',
        form: change.form,
        detail: change.detail,
        position: { ...change.position },
      };
    case 'owner-changed':
      return {
        kind: 'owner-changed',
        ...(change.before === undefined ? {} : { before: change.before }),
        ...(change.after === undefined ? {} : { after: change.after }),
      };
    case 'privileges-changed':
      return {
        kind: 'privileges-changed',
        ...(change.before === undefined ? {} : { before: change.before.map(mapGrant) }),
        ...(change.after === undefined ? {} : { after: change.after.map(mapGrant) }),
      };
    default:
      return assertNever(change, 'TableChange');
  }
}

/**
 * `IdentityChange` is not in the brief's three exhaustive unions, but it is mapped exhaustively
 * too: a new variant must be projected here before the document can carry it.
 */
function mapIdentityChange(change: IdentityChange): object {
  switch (change.kind) {
    case 'added':
      return { kind: 'added', identity: mapIdentity(change.identity) };
    case 'removed':
      return { kind: 'removed', identity: mapIdentity(change.identity) };
    case 'recreated':
      return { kind: 'recreated', identity: mapIdentity(change.identity) };
    case 'changed':
      return {
        kind: 'changed',
        fields: change.fields.map(mapIdentityFieldChange),
      };
    default:
      return assertNever(change, 'IdentityChange');
  }
}

function mapStep(step: Step): object {
  switch (step.kind) {
    case 'create-schema':
      return { kind: 'create-schema', schema: step.schema };
    case 'create-table':
      return { kind: 'create-table', table: mapTable(step.table) };
    case 'drop-table':
      return { kind: 'drop-table', table: mapTableIdentity(step.table) };
    case 'add-column':
      return {
        kind: 'add-column',
        table: mapTableIdentity(step.table),
        column: mapColumn(step.column),
      };
    case 'drop-column':
      return {
        kind: 'drop-column',
        table: mapTableIdentity(step.table),
        column: mapColumn(step.column),
      };
    case 'alter-column':
      return {
        kind: 'alter-column',
        table: mapTableIdentity(step.table),
        name: step.name,
        fields: step.fields.map(mapColumnFieldChange),
        ...(step.attributes === undefined
          ? {}
          : { attributes: mapColumnAttributes(step.attributes) }),
      };
    case 'drop-not-null':
      return {
        kind: 'drop-not-null',
        table: mapTableIdentity(step.table),
        column: step.column,
        ...(step.name === undefined ? {} : { name: step.name }),
      };
    case 'add-not-null':
      return {
        kind: 'add-not-null',
        table: mapTableIdentity(step.table),
        column: step.column,
        ...(step.name === undefined ? {} : { name: step.name }),
      };
    case 'alter-storage-parameters':
      return {
        kind: 'alter-storage-parameters',
        table: mapTableIdentity(step.table),
        set: { ...step.set },
        reset: [...step.reset],
      };
    case 'alter-persistence':
      return {
        kind: 'alter-persistence',
        table: mapTableIdentity(step.table),
        ...(step.persistence === undefined ? {} : { persistence: step.persistence }),
      };
    case 'attach-partition':
      return {
        kind: 'attach-partition',
        table: mapTableIdentity(step.table),
        parent: mapTableIdentity(step.parent),
        bound: structuredClone(step.bound),
      };
    case 'detach-partition':
      return {
        kind: 'detach-partition',
        table: mapTableIdentity(step.table),
        parent: mapTableIdentity(step.parent),
        mode: step.mode,
      };
    case 'alter-partitioning':
      return {
        kind: 'alter-partitioning',
        table: mapTableIdentity(step.table),
        ...(step.partition === undefined
          ? {}
          : {
              partition: {
                strategy: step.partition.strategy,
                key: [...step.partition.key],
              },
            }),
      };
    case 'refuse-unsupported-form':
      return {
        kind: 'refuse-unsupported-form',
        identity: mapUnsupportedFormTarget(step.identity),
        form: step.form,
        detail: step.detail,
        position: { ...step.position },
      };
    case 'add-identity':
      return {
        kind: 'add-identity',
        table: mapTableIdentity(step.table),
        name: step.name,
        identity: mapIdentity(step.identity),
      };
    case 'drop-identity':
      return { kind: 'drop-identity', table: mapTableIdentity(step.table), name: step.name };
    case 'alter-identity':
      return {
        kind: 'alter-identity',
        table: mapTableIdentity(step.table),
        name: step.name,
        fields: step.fields.map(mapIdentityFieldChange),
      };
    case 'add-primary-key':
      return {
        kind: 'add-primary-key',
        table: mapTableIdentity(step.table),
        primaryKey: mapPrimaryKey(step.primaryKey),
      };
    case 'drop-primary-key':
      return {
        kind: 'drop-primary-key',
        table: mapTableIdentity(step.table),
        primaryKey: mapPrimaryKey(step.primaryKey),
      };
    case 'add-foreign-key':
      return {
        kind: 'add-foreign-key',
        table: mapTableIdentity(step.table),
        foreignKey: mapForeignKey(step.foreignKey),
      };
    case 'drop-foreign-key':
      return {
        kind: 'drop-foreign-key',
        table: mapTableIdentity(step.table),
        foreignKey: mapForeignKey(step.foreignKey),
      };
    case 'add-unique-constraint':
      return {
        kind: 'add-unique-constraint',
        table: mapTableIdentity(step.table),
        uniqueConstraint: mapUniqueConstraint(step.uniqueConstraint),
      };
    case 'drop-unique-constraint':
      return {
        kind: 'drop-unique-constraint',
        table: mapTableIdentity(step.table),
        uniqueConstraint: mapUniqueConstraint(step.uniqueConstraint),
      };
    case 'add-check-constraint':
      return {
        kind: 'add-check-constraint',
        table: mapTableIdentity(step.table),
        checkConstraint: mapCheckConstraint(step.checkConstraint),
      };
    case 'drop-check-constraint':
      return {
        kind: 'drop-check-constraint',
        table: mapTableIdentity(step.table),
        checkConstraint: mapCheckConstraint(step.checkConstraint),
      };
    case 'add-exclusion-constraint':
      return {
        kind: 'add-exclusion-constraint',
        table: mapTableIdentity(step.table),
        exclusionConstraint: mapExclusionConstraint(step.exclusionConstraint),
      };
    case 'drop-exclusion-constraint':
      return {
        kind: 'drop-exclusion-constraint',
        table: mapTableIdentity(step.table),
        exclusionConstraint: mapExclusionConstraint(step.exclusionConstraint),
      };
    case 'create-index':
      return {
        kind: 'create-index',
        owner: mapIndexOwner(step.owner),
        index: mapIndex(step.index),
      };
    case 'drop-index':
      return { kind: 'drop-index', owner: mapIndexOwner(step.owner), index: mapIndex(step.index) };
    case 'create-index-concurrently':
      return {
        kind: 'create-index-concurrently',
        owner: mapIndexOwner(step.owner),
        index: mapIndex(step.index),
      };
    case 'drop-index-concurrently':
      return {
        kind: 'drop-index-concurrently',
        owner: mapIndexOwner(step.owner),
        index: mapIndex(step.index),
      };
    case 'create-policy':
      return {
        kind: 'create-policy',
        table: mapTableIdentity(step.table),
        policy: mapPolicy(step.policy),
      };
    case 'drop-policy':
      return {
        kind: 'drop-policy',
        table: mapTableIdentity(step.table),
        policy: mapPolicy(step.policy),
      };
    case 'alter-policy':
      return {
        kind: 'alter-policy',
        table: mapTableIdentity(step.table),
        before: mapPolicy(step.before),
        after: mapPolicy(step.after),
      };
    case 'alter-row-level-security':
      return {
        kind: 'alter-row-level-security',
        table: mapTableIdentity(step.table),
        field: step.field,
        value: step.value,
      };
    case 'create-sequence':
      return { kind: 'create-sequence', sequence: mapSequence(step.sequence) };
    case 'drop-sequence':
      return { kind: 'drop-sequence', sequence: mapSequenceIdentity(step.sequence) };
    case 'alter-sequence':
      return {
        kind: 'alter-sequence',
        sequence: mapSequenceIdentity(step.sequence),
        fields: step.fields.map(mapSequenceFieldChange),
      };
    case 'create-extension':
      return { kind: 'create-extension', extension: mapExtension(step.extension) };
    case 'alter-extension':
      return {
        kind: 'alter-extension',
        extension: mapExtensionIdentity(step.extension),
        fields: step.fields.map(mapExtensionFieldChange),
      };
    case 'drop-extension':
      return { kind: 'drop-extension', extension: mapExtensionIdentity(step.extension) };
    case 'create-routine':
      return {
        kind: 'create-routine',
        routine: mapRoutine(step.routine),
        ...(step.replace === true ? { replace: true } : {}),
      };
    case 'drop-routine':
      return { kind: 'drop-routine', routine: mapRoutineReference(step.routine) };
    case 'create-trigger':
      return { kind: 'create-trigger', trigger: mapTrigger(step.trigger) };
    case 'drop-trigger':
      return { kind: 'drop-trigger', trigger: mapProgrammableObjectIdentity(step.trigger) };
    case 'create-rule':
      return {
        kind: 'create-rule',
        rule: mapRule(step.rule),
        ...(step.replace === true ? { replace: true } : {}),
      };
    case 'drop-rule':
      return { kind: 'drop-rule', rule: mapProgrammableObjectIdentity(step.rule) };
    case 'create-view':
      return { kind: 'create-view', view: mapView(step.view) };
    case 'drop-view':
      return {
        kind: 'drop-view',
        view: mapViewIdentity(step.view),
        materialized: step.materialized,
      };
    case 'replace-view':
      return { kind: 'replace-view', view: mapView(step.view) };
    case 'alter-owner':
      return {
        kind: 'alter-owner',
        object: mapPrivilegeObject(step.object),
        owner: step.owner,
      };
    case 'grant':
      return {
        kind: 'grant',
        object: mapPrivilegeObject(step.object),
        grant: mapGrant(step.grant),
      };
    case 'revoke':
      return {
        kind: 'revoke',
        object: mapPrivilegeObject(step.object),
        grant: mapGrant(step.grant),
      };
    case 'alter-default-privileges':
      return {
        kind: 'alter-default-privileges',
        privilege: mapDefaultPrivilege(step.privilege),
      };
    case 'comment':
      return {
        kind: 'comment',
        target: mapCommentTarget(step.target),
        ...(step.text === undefined ? {} : { text: step.text }),
      };
    default:
      return assertNever(step, 'Step');
  }
}

function mapHazard(hazard: Hazard): object {
  const entity = mapHazardEntity(hazard.entity);
  switch (hazard.kind) {
    case 'increment-zero':
      return {
        kind: 'increment-zero',
        step: hazard.step,
        entity,
        increment: hazard.increment,
      };
    case 'cache-nonpositive':
      return { kind: 'cache-nonpositive', step: hazard.step, entity, cache: hazard.cache };
    case 'bounds-inverted':
      return {
        kind: 'bounds-inverted',
        step: hazard.step,
        entity,
        minValue: hazard.minValue,
        maxValue: hazard.maxValue,
      };
    case 'start-out-of-bounds':
      return {
        kind: 'start-out-of-bounds',
        step: hazard.step,
        entity,
        start: hazard.start,
        minValue: hazard.minValue,
        maxValue: hazard.maxValue,
      };
    case 'bound-out-of-type-range':
      return {
        kind: 'bound-out-of-type-range',
        step: hazard.step,
        entity,
        dataType: hazard.dataType,
        field: hazard.field,
        value: hazard.value,
      };
    case 'bound-tightened':
      return {
        kind: 'bound-tightened',
        step: hazard.step,
        entity,
        field: hazard.field,
        before: hazard.before,
        after: hazard.after,
      };
    case 'table-rewrite':
      return {
        kind: 'table-rewrite',
        step: hazard.step,
        entity,
        ...(hazard.persistence === undefined ? {} : { persistence: hazard.persistence }),
      };
    case 'generated-column-rewrite':
      return { kind: 'generated-column-rewrite', step: hazard.step, entity };
    case 'render-refusal':
      return { kind: 'render-refusal', step: hazard.step, entity };
    default:
      return assertNever(hazard, 'Hazard');
  }
}
