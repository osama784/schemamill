import type { SourcePosition } from './diagnostic.ts';
import { compareIndexElements, indexElementsKey, sameIndexElements } from './index-elements.ts';
import { canonicalIntType } from './identity.ts';
import type { Identity, IdentityGeneration } from './identity.ts';
import type {
  CheckConstraint,
  Column,
  ColumnAttributes,
  ColumnCompression,
  ColumnStorage,
  DefaultPrivilege,
  ExclusionConstraint,
  Extension,
  ExtensionIdentity,
  ForeignKey,
  GeneratedColumn,
  Grant,
  Index,
  IndexOwner,
  Model,
  PrimaryKey,
  Policy,
  ProgrammableObjectIdentity,
  RowLevelSecurity,
  Routine,
  RoutineArgument,
  RoutineBodyKind,
  RoutineLanguage,
  RoutineParallel,
  RoutinePrivilege,
  RoutineReference,
  RoutineSecurity,
  RoutineVolatility,
  Rule,
  Sequence,
  SequenceDataType,
  SequenceIdentity,
  SequenceOwner,
  Table,
  TableIdentity,
  TablePersistence,
  Trigger,
  UniqueConstraint,
  View,
  ViewCheckOption,
  ViewIdentity,
  ViewOutputColumn,
} from './model.ts';
import type { CommentTarget } from './plan.ts';
import {
  canonicalDefaultPrivileges,
  canonicalGrants,
  canonicalRoutinePrivileges,
  compareRoutinePrivileges,
  copyRoutinePrivilege,
  sameDefaultPrivileges,
  sameGrants,
} from './privileges.ts';
import { effectiveSequence, sequenceTypeChange } from './sequence.ts';
import {
  canonicalPolicies,
  canonicalRowLevelSecurity,
  compareProgrammableObjects,
  compareRoutines,
} from './workspace.ts';
import { sameViewColumns, viewColumnIncompatibility } from './view-columns.ts';

/**
 * The diff: what changed between a baseline model and a target model.
 *
 * `diff` compares two models and reports one change per added, removed, or changed table,
 * column, primary key, foreign key, unique constraint, check constraint, index, sequence, view,
 * or extension, plus one `comment-changed` per target entity whose comment text differs (or
 * that the baseline lacks while it states one). Object owners, object privileges, and default
 * privileges are compared as canonical arrays; role names are opaque and `ALL` is never expanded
 * into an explicit privilege list.
 * It never guesses a rename: a table or column under a new name is a removal and an addition,
 * a primary key with a different column list is a primary-key change, a foreign key pointing
 * at a different table is a removal and an addition, and so are a unique constraint with a
 * different column list, a check constraint with a different expression, and an index under a
 * different name.
 *
 * Identity is the model's identity. A table is its schema and name; a column is its name
 * within its table; a table has at most one primary key, compared by its name, its column
 * list, and its deferrability; two foreign keys belong together when their referencing columns
 * (order-sensitive) and their referenced table are the same, and any other difference — name,
 * actions, enforcement, deferrability — reads as a change to that pair. Their referenced
 * columns compare equivalent when both sides omit them, when one side omits them and the other
 * lists exactly the omitting side's own model's referenced-table primary key in primary-key
 * order, or element-wise when both state a list; an absent referenced table or primary key
 * leaves an omission unequal to every explicit list, and a resolved list is comparison-only —
 * it never enters a payload;
 * two unique constraints belong together when their ordered column lists are the same and two
 * check constraints when their expressions are the same, with any other difference — a name or
 * an attribute, for either — reading as a change to that pair; a named index is identified by
 * its name, so a rename is a removal and an addition, and an unnamed index by its structure —
 * `unique`, its authored element order, its `INCLUDE` columns, and its partial `where` — with a
 * missing name itself distinct in a diff; `concurrently` is apply metadata and never a
 * difference. A sequence is its schema and name, like a table.
 *
 * A view is identified by its schema and name, like a sequence, and one identity names either
 * a view or a materialized view: a change between the two kinds is a `view-changed` carrying
 * the `materialized` field, never a removal and an addition. The definition is compared
 * exactly as stored, like any other opaque text, and the check option compares as an optional
 * enum whose absent side is reported by omission.
 *
 * An extension is identified by its name alone — database-unique, never schema-qualified —
 * and its install schema is a mutable attribute, not identity: a schema difference is an
 * `extension-changed` carrying one value-carrying field, never a removal and an addition.
 *
 * `Index.concurrently` is apply metadata, not structure: it never makes a difference. An index
 * whose only stated difference is its flag is not a change, and an added or removed index
 * payload carries its flag as stored, so a create step follows the target's flag and a drop
 * step follows the baseline's.
 *
 * Text is compared exactly as stored. Core never normalizes or lexes SQL: import
 * whitespace-normalizes at the boundary, so even a difference in whitespace is a change.
 * Names are case-sensitive. Sequence options are the exception: they compare on effective
 * values, so an omitted option and its explicit default are the same value, and a sequence
 * that only restates its defaults is not a change (`sequence.ts` holds the rules). A sequence
 * whose `dataType` differs is additionally compared against the engine's `AS` conversion: a
 * bound equal to the old type's bound becomes the new type's bound, so the conversion is
 * applied first and `minValue`/`maxValue` are reported against its result.
 *
 * A table's partitioning and membership are compared as opaque canonical structures: a strategy
 * or key difference, or a parent or bound difference, is one finding carrying both sides.
 * Detach intent comes from the target's recorded `partitionDetach` (a non-transactional form)
 * or, when none is recorded, a baseline membership the target no longer states (plain detach).
 * Refused source forms are not structural attributes to converge: each target marker is
 * reported as its own finding, verbatim, so an unchanged table can still refuse a plan.
 *
 * A column's identity — its `GENERATED … AS IDENTITY` descriptor — is a column property, not
 * a sequence entity, and compares as the `identity` part of the column's change, alongside
 * the scalar fields `type`, `notNull`, `notNullName`, `default`, `collation`, `storage`,
 * and `compression`. One identity against a column without one is an addition or a removal
 * carrying that descriptor; two identities
 * compare as a change with only their differing options, in the fixed order `generated`,
 * `increment`, `minValue`, `maxValue`, `start`, `cache`, `cycle`. The sequence name is
 * deliberately not an option: it compares only when both sides state one, a stated mismatch is
 * a recreation carrying the target descriptor (the plan drops the baseline identity and adds
 * the target's), and a name absent on either side is a don't-care. When the column's type
 * change crosses canonical integer types (`canonicalIntType`), the identity's
 * `minValue`/`maxValue` compare against the bounds the engine's `AS` conversion would leave,
 * exactly like a sequence's, so the conversion never churns a bound and any bound it would
 * move is restated.
 *
 * A column is identified by name alone: the ordinal position of an existing column is not
 * part of the diff. The model stores `columns` in source order for fidelity, and column
 * entries are reported in the stored order of the side they come from, but a pure reorder of
 * existing columns is not a change, the change vocabulary has no positional change, and an
 * added column carries no position.
 *
 * The result is deterministic and never depends on the order arrays arrive in:
 *
 * 1. Table identities are merge-walked over the union of both models, sorted by schema, then
 *    name (plain JavaScript string comparison, not locale collation). A baseline-only
 *    identity is a removal, a target-only identity an addition, and an identity present in
 *    both is compared; when nothing differs, it produces no entry. An added or removed table
 *    is reported as a canonical copy of the table whose foreign keys, unique constraints,
 *    check constraints, and indexes are in the model's order, so the caller's array order
 *    never leaks into the result.
 * 2. A changed table reports its members in this exact order: columns removed (baseline
 *    column order), columns added (target column order), columns changed (target column
 *    order, with only the scalar fields that differ, in the fixed order `type`, `notNull`,
 *    `notNullName`, `default`, `collation`, `storage`, `compression`, plus the column's
 *    identity change when it has one); then at most one primary-key addition, removal, or
 *    change; then foreign keys removed, added, and
 *    changed, each sorted in the model's foreign-key order (referencing columns element-wise,
 *    referenced table schema then name, then name, absent first — an absent name sorts before
 *    any present one, including the empty string, which remains a distinct, later entry); then
 *    unique constraints removed, added, and changed, each sorted in the model's
 *    unique-constraint order (columns element-wise, then name, absent first the same way);
 *    then check constraints removed, added, and changed, each sorted in the model's
 *    check-constraint order (expression, then name, absent first); then indexes removed,
 *    added, and changed, each sorted by name, absent first; then the table's
 *    `persistence-changed` entry when the two sides' persistence differs, followed by
 *    `partition-changed`, `partition-membership-changed`, `partition-detach`, and one
 *    `unsupported-form` per target marker, in that fixed order; then `owner-changed` and
 *    `privileges-changed` when the role owner or canonical grant list differs. Changed pairs are
 *    ordered by their baseline member in that member's order, then by their target member the
 *    same way. A marker on an otherwise unchanged table still produces its finding.
 * 3. Columns are never sorted: column entries keep the stored source order of the side they
 *    come from, as point 2 describes, and no entry states a column's position. A table with no
 *    reported changes is therefore not necessarily structurally identical to its counterpart:
 *    the two may store their columns in different orders.
 * 4. Sequence identities are merge-walked the same way, after every table change, and reported
 *    as a group in identity order: a baseline-only identity is `sequence-removed`, a target-only
 *    identity `sequence-added`, and a shared identity is compared on effective option values.
 *    A changed sequence reports only the fields that differ, in the fixed order `dataType`,
 *    `increment`, `minValue`, `maxValue`, `start`, `cache`, `cycle`, `ownedBy`; with a
 *    `dataType` change, `minValue`/`maxValue` compare the bounds the engine's `AS` conversion
 *    would leave, so a bound that only differs from the target after the conversion is still
 *    reported. A sequence's role owner and object privileges compare after `ownedBy`, as the
 *    `owner` and `privileges` sequence fields, with canonical grant equality.
 * 5. View identities are merge-walked the same way, after every sequence change, and reported
 *    as a group in identity order: a baseline-only identity is `view-removed`, a target-only
 *    identity `view-added`, and a shared identity is compared on `materialized`, `definition`,
 *    and `checkOption`, in that fixed order. A changed view carries both stored sides —
 *    `before` and `after` — because the plan recreates a materialized view from its target
 *    payload; an absent check option is reported by omission.
 * 6. Extension identities are merge-walked the same way, after every view change, and reported
 *    as a group in name order: a baseline-only identity is `extension-removed`, a target-only
 *    identity `extension-added`, and a shared identity is compared on `schema`, its one mutable
 *    field, reported value-carrying as `before` and `after`. The added and changed entries keep
 *    target name order and the removed entries baseline name order, so a model's array order
 *    never leaks into the result.
 * 6a. Cluster-wide default privileges are compared as one canonical array after every extension
 *    change: a differing array yields one `default-privileges-changed` carrying both sides'
 *    canonically ordered scopes as `before` and `after`, each side's REVOKE before its GRANT.
 *    The plan needs both sides to revoke a scope the target removes; carrying only the target
 *    would emit zero steps and leave the grant in the database. Source order never matters, and
 *    `ALL` never compares equal to an explicit list.
 * 7. Comment changes are walked over the target model, after every extension change, and
 *    reported as a group in target identity order: the schema-qualified relation, then the
 *    target kind, then the member's name or identity. An entity the target removes contributes
 *    nothing — dropping it drops its comment — and an entity whose identity fields changed reads
 *    as absent from the baseline, so its comment is an addition. The payload is a copy without
 *    the carried node's own `comment`: `before` and `after` are the only text.
 *
 * Duplicate identities — several foreign keys with the same referencing columns and referenced
 * table, unique constraints with the same columns, check constraints with the same expression,
 * or indexes with the same name — cancel structurally identical entries first, then pair the
 * rest positionally after sorting each side, every order total so the caller's array order
 * never decides: foreign keys by referenced columns (element-wise), then `name`, `onUpdate`,
 * and `onDelete`; unique constraints and check constraints by `name`; indexes by `name`, then
 * `unique`, then columns. Each name is presence-aware: absent first, then present values
 * compare as strings, so an absent name precedes the empty string, which remains a distinct,
 * later entry. Leftovers are reported as removals and additions. Structurally equal models
 * therefore produce identical output no matter how their arrays were built.
 *
 * Returned payloads are independent copies: mutating a payload never affects the caller's
 * models, and `diff` never mutates its inputs.
 */

/** One difference at the table level: a table added, removed, or changed. */
export type Change =
  /** The target has a table the baseline does not. */
  | { kind: 'table-added'; table: Table }
  /** The baseline has a table the target does not. */
  | { kind: 'table-removed'; table: Table }
  /** Both sides have the table, and at least one of its members differs. */
  | { kind: 'table-changed'; table: TableIdentity; changes: readonly TableChange[] }
  /** The target has a sequence the baseline does not. */
  | { kind: 'sequence-added'; sequence: Sequence }
  /** The baseline has a sequence the target does not. */
  | { kind: 'sequence-removed'; sequence: Sequence }
  /** Both sides have the sequence, and at least one of its options differs. */
  | {
      kind: 'sequence-changed';
      sequence: SequenceIdentity;
      changes: readonly SequenceFieldChange[];
    }
  /** The target has a view or materialized view the baseline does not. */
  | { kind: 'view-added'; view: View }
  /** The baseline has a view or materialized view the target does not. */
  | { kind: 'view-removed'; view: View }
  /**
   * Both sides have the view identity, and at least one field differs. `before` and `after`
   * carry the stored views — the plan recreates a materialized view or a kind change from
   * them — while `changes` reports only the differing fields.
   */
  | {
      kind: 'view-changed';
      view: ViewIdentity;
      changes: readonly ViewFieldChange[];
      before: View;
      after: View;
    }
  /** An index only the target has on a kept materialized view. */
  | { kind: 'view-index-added'; owner: IndexOwner; index: Index }
  /** An index only the baseline has on a kept materialized view. */
  | { kind: 'view-index-removed'; owner: IndexOwner; index: Index }
  /** A matched index pair on a kept materialized view with any structural difference. */
  | { kind: 'view-index-changed'; owner: IndexOwner; before: Index; after: Index }
  /** The target has an extension the baseline does not. */
  | { kind: 'extension-added'; extension: Extension }
  /** The baseline has an extension the target does not. */
  | { kind: 'extension-removed'; extension: Extension }
  /**
   * Both sides have the extension identity, and at least one of its fields differs. The fields
   * are value-carrying — today `schema` alone — so the plan needs no baseline lookup.
   */
  | {
      kind: 'extension-changed';
      extension: ExtensionIdentity;
      changes: readonly ExtensionFieldChange[];
    }
  /** The target has a routine the baseline does not. */
  | { kind: 'routine-added'; routine: Routine }
  /** The baseline has a routine the target does not. */
  | { kind: 'routine-removed'; routine: Routine }
  /**
   * Both sides have the routine identity, and at least one structural field differs. `changes`
   * reports only the differing fields; `before` and `after` carry both stored sides so the plan
   * can decide between `CREATE OR REPLACE` and a refusal without a baseline lookup.
   */
  | {
      kind: 'routine-changed';
      routine: RoutineReference;
      changes: readonly RoutineFieldChange[];
      before: Routine;
      after: Routine;
    }
  /** The target has a trigger the baseline does not. */
  | { kind: 'trigger-added'; trigger: Trigger }
  /** The baseline has a trigger the target does not. */
  | { kind: 'trigger-removed'; trigger: Trigger }
  /**
   * Both sides have the trigger identity, and at least one field differs. A trigger never
   * replaces in place, so the plan always decomposes the pair into a drop and a create.
   */
  | {
      kind: 'trigger-changed';
      trigger: ProgrammableObjectIdentity;
      changes: readonly TriggerFieldChange[];
      before: Trigger;
      after: Trigger;
    }
  /** The target has a rule the baseline does not. */
  | { kind: 'rule-added'; rule: Rule }
  /** The baseline has a rule the target does not. */
  | { kind: 'rule-removed'; rule: Rule }
  /** Both sides have the rule identity, and at least one field differs; `before`/`after` travel. */
  | {
      kind: 'rule-changed';
      rule: ProgrammableObjectIdentity;
      changes: readonly RuleFieldChange[];
      before: Rule;
      after: Rule;
    }
  /**
   * Cluster-wide default privileges differ. Both sides' canonically ordered scopes travel as
   * `before` and `after`: the plan revokes baseline-only grants as well as applying target-only
   * ones, and an empty side is carried as an empty array rather than omitted.
   */
  | {
      kind: 'default-privileges-changed';
      before: readonly DefaultPrivilege[];
      after: readonly DefaultPrivilege[];
    }
  /**
   * A comment differs, or the entity is new: `before`/`after` are the stored texts, a side
   * that states none omitted (a removal is `COMMENT … IS NULL`). Comment changes come last, in
   * target identity order, and the target is a copy without any carried node's own `comment`.
   * An entity the target removes emits nothing — dropping it drops its comment — and a
   * constraint or index whose identity fields changed reads as absent from the baseline, so
   * its comment is reported as an addition even when the model held one before.
   */
  | { kind: 'comment-changed'; target: CommentTarget; before?: string; after?: string };

/** One difference within a changed table. */
export type TableChange =
  /** A column only the target has. */
  | { kind: 'column-added'; column: Column }
  /** A column only the baseline has. */
  | { kind: 'column-removed'; column: Column }
  /**
   * A column both sides have with differing fields: the scalar fields, plus the identity
   * difference when the column's identity differs, plus the target-side attribute carrier
   * when any of `type`, `collation`, `storage`, `compression`, or `statisticsTarget` differs.
   */
  | {
      kind: 'column-changed';
      name: string;
      fields: readonly ColumnFieldChange[];
      identity?: IdentityChange;
      attributes?: ColumnAttributes;
    }
  /** The target has a primary key the baseline does not. */
  | { kind: 'primary-key-added'; primaryKey: PrimaryKey }
  /** The baseline has a primary key the target does not. */
  | { kind: 'primary-key-removed'; primaryKey: PrimaryKey }
  /** Both sides have a primary key, and its name or column list differs. */
  | { kind: 'primary-key-changed'; before: PrimaryKey; after: PrimaryKey }
  /** A foreign key only the target has. */
  | { kind: 'foreign-key-added'; foreignKey: ForeignKey }
  /** A foreign key only the baseline has. */
  | { kind: 'foreign-key-removed'; foreignKey: ForeignKey }
  /** A matched foreign key pair with any difference. */
  | { kind: 'foreign-key-changed'; before: ForeignKey; after: ForeignKey }
  /** A unique constraint only the target has. */
  | { kind: 'unique-constraint-added'; uniqueConstraint: UniqueConstraint }
  /** A unique constraint only the baseline has. */
  | { kind: 'unique-constraint-removed'; uniqueConstraint: UniqueConstraint }
  /** A matched unique constraint pair with any difference. */
  | {
      kind: 'unique-constraint-changed';
      before: UniqueConstraint;
      after: UniqueConstraint;
    }
  /** A check constraint only the target has. */
  | { kind: 'check-constraint-added'; checkConstraint: CheckConstraint }
  /** A check constraint only the baseline has. */
  | { kind: 'check-constraint-removed'; checkConstraint: CheckConstraint }
  /** A matched check constraint pair with any difference. */
  | { kind: 'check-constraint-changed'; before: CheckConstraint; after: CheckConstraint }
  /** An exclusion constraint only the target has. */
  | { kind: 'exclusion-constraint-added'; exclusionConstraint: ExclusionConstraint }
  /** An exclusion constraint only the baseline has. */
  | { kind: 'exclusion-constraint-removed'; exclusionConstraint: ExclusionConstraint }
  /** A matched exclusion constraint pair with any difference. */
  | {
      kind: 'exclusion-constraint-changed';
      before: ExclusionConstraint;
      after: ExclusionConstraint;
    }
  /** An index only the target has. */
  | { kind: 'index-added'; index: Index }
  /** An index only the baseline has. */
  | { kind: 'index-removed'; index: Index }
  /** A matched index pair with any structural difference. */
  | { kind: 'index-changed'; before: Index; after: Index }
  /** A policy only the target has, identified by its name within the table. */
  | { kind: 'policy-added'; policy: Policy }
  /** A policy only the baseline has; a rename reads as a removal and an addition. */
  | { kind: 'policy-removed'; policy: Policy }
  /**
   * A matched policy pair whose command, permissive flag, roles, or expressions differ. `inPlace`
   * marks structural eligibility for `ALTER POLICY`: identity, command and permissive are kept, no
   * clause present in `before` is absent in `after`, and every clause in `after` is legal for its
   * command. Without it the pair keeps the drop+create decomposition.
   */
  | { kind: 'policy-changed'; before: Policy; after: Policy; inPlace?: true }
  /**
   * A table's row-level-security bits differ; a side that states none has both bits false.
   * Both sides are carried when both are stated, so a single-bit flip keeps its other bit.
   */
  | { kind: 'row-level-security-changed'; before?: RowLevelSecurity; after?: RowLevelSecurity }
  /**
   * A table both sides have whose storage-parameter maps differ. Both sides are always stated,
   * canonicalized to sorted key order; an absent map reads as the empty map. A key the target
   * omits is reset, a key it states with a different value is set, and never both.
   */
  | {
      kind: 'storage-parameters-changed';
      before: Readonly<Record<string, string>>;
      after: Readonly<Record<string, string>>;
    }
  /**
   * A table both sides have whose persistence differs; a side that states none is `LOGGED`,
   * the default, and is omitted.
   */
  | { kind: 'persistence-changed'; before?: TablePersistence; after?: TablePersistence }
  /**
   * A table's partitioning descriptor differs. Both sides are carried when both state one;
   * an absent side means the table is not partitioned on that side.
   */
  | {
      kind: 'partition-changed';
      before?: NonNullable<Table['partition']>;
      after?: NonNullable<Table['partition']>;
    }
  /**
   * A table's partition membership differs: its parent and/or bound. Both sides are carried
   * when both state one; an absent side means the table is not a partition on that side.
   */
  | {
      kind: 'partition-membership-changed';
      before?: NonNullable<Table['partitionOf']>;
      after?: NonNullable<Table['partitionOf']>;
    }
  /**
   * A table is detached from its parent. `mode` is absent for a plain `DETACH PARTITION`,
   * which is transactional, and states the non-transactional form the importer recorded.
   */
  | {
      kind: 'partition-detach';
      parent: TableIdentity;
      mode?: 'concurrently' | 'finalize';
    }
  /**
   * One source form the importer refused by name. The marker rides on the target table even
   * when the table is otherwise unchanged, so the plan can refuse it rather than model it
   * wrongly. Its exact detail and source position are carried verbatim.
   */
  | {
      kind: 'unsupported-form';
      form: NonNullable<Table['unsupportedForms']>[number]['form'];
      detail: string;
      position: SourcePosition;
    }
  /** A table's role owner differs; a side that states none is omitted. */
  | { kind: 'owner-changed'; before?: string; after?: string }
  /** A table's canonical grant list differs; each side's list is an independent copy. */
  | { kind: 'privileges-changed'; before?: readonly Grant[]; after?: readonly Grant[] };

/**
 * One differing scalar field of a changed column; only fields that differ are reported, in
 * the fixed order `type`, `notNull`, `notNullName`, `default`, `generated`, `collation`, `storage`,
 * `compression`, `statisticsTarget`. A `default`, `generated`, `notNullName`, `collation`,
 * `storage`, `compression`, or `statisticsTarget` change omits the side that states none: a target
 * reset to the server default carries only `before`, so `after` is `undefined`. A column's identity
 * is not a scalar field: it travels as the `identity` part of the `column-changed` entry.
 */
export type ColumnFieldChange =
  | { field: 'type'; before: string; after: string }
  | { field: 'notNull'; before: boolean; after: boolean }
  | { field: 'notNullName'; before?: string; after?: string }
  | { field: 'default'; before?: string; after?: string }
  | { field: 'generated'; before?: GeneratedColumn; after?: GeneratedColumn }
  | { field: 'collation'; before?: string; after?: string }
  | { field: 'storage'; before?: ColumnStorage; after?: ColumnStorage }
  | { field: 'compression'; before?: ColumnCompression; after?: ColumnCompression }
  | { field: 'statisticsTarget'; before?: number; after?: number };

/**
 * One differing option of a changed identity; only options that differ are reported, in the
 * fixed order `generated`, `increment`, `minValue`, `maxValue`, `start`, `cache`, `cycle`.
 * The sequence name is never a field: it compares only when both sides state one, and a
 * stated mismatch recreates the identity. A `minValue`/`maxValue` change reports the value in
 * effect after the column's integer-type change — the engine rewrites a bound equal to the
 * old type's bound to the new type's — as `before`, flagged `converted` when the conversion
 * is what produced it, so a bound the target restores after that conversion is still reported
 * and never reads as an as-written baseline value.
 */
export type IdentityFieldChange =
  | { field: 'generated'; before: IdentityGeneration; after: IdentityGeneration }
  | { field: 'increment'; before: string; after: string }
  | { field: 'minValue'; before: string; after: string; converted?: boolean }
  | { field: 'maxValue'; before: string; after: string; converted?: boolean }
  | { field: 'start'; before: string; after: string }
  | { field: 'cache'; before: string; after: string }
  | { field: 'cycle'; before: boolean; after: boolean };

/**
 * One column's identity difference. `added` and `removed` carry the one descriptor; a
 * `recreated` carries the target descriptor when both sides state sequence names that differ,
 * and the plan replaces the whole identity; `changed` carries only the differing options.
 */
export type IdentityChange =
  | { kind: 'added'; identity: Identity }
  | { kind: 'removed'; identity: Identity }
  | { kind: 'recreated'; identity: Identity }
  | { kind: 'changed'; fields: readonly IdentityFieldChange[] };

/**
 * One differing option of a changed sequence; only fields that differ are reported, in the
 * fixed order `dataType`, `increment`, `minValue`, `maxValue`, `start`, `cache`, `cycle`,
 * `ownedBy`, `owner`, `privileges`. A `minValue`/`maxValue` change reports the value in effect after the step's
 * `dataType` change — the engine rewrites a bound equal to the old type's bound to the new
 * type's — as `before`, flagged `converted` when the conversion is what produced it, so a
 * bound the target restores after that conversion is still reported and never reads as an
 * as-written baseline value. An `ownedBy` change omits the side that has no owner.
 */
export type SequenceFieldChange =
  | { field: 'dataType'; before: SequenceDataType; after: SequenceDataType }
  | { field: 'increment'; before: string; after: string }
  | { field: 'minValue'; before: string; after: string; converted?: boolean }
  | { field: 'maxValue'; before: string; after: string; converted?: boolean }
  | { field: 'start'; before: string; after: string }
  | { field: 'cache'; before: string; after: string }
  | { field: 'cycle'; before: boolean; after: boolean }
  | { field: 'ownedBy'; before?: SequenceOwner; after?: SequenceOwner }
  | { field: 'owner'; before?: string; after?: string }
  | { field: 'privileges'; before?: readonly Grant[]; after?: readonly Grant[] };

/**
 * One differing field of a changed view; only fields that differ are reported, in the fixed
 * order `materialized`, `definition`, `checkOption`, `columns`. A `checkOption` change omits the
 * side that states none. A `columns` change carries both ordered lists and, when the core
 * preflight found positive evidence, the offending `column` and its `reason`.
 */
export type ViewFieldChange =
  | { field: 'materialized'; before: boolean; after: boolean }
  | { field: 'definition'; before: string; after: string }
  | { field: 'checkOption'; before?: ViewCheckOption; after?: ViewCheckOption }
  | {
      field: 'columns';
      before?: readonly ViewOutputColumn[];
      after?: readonly ViewOutputColumn[];
      column?: string;
      reason?: string;
    };

/**
 * One differing field of a changed extension; only fields that differ are reported. The union
 * holds one member today — the install schema — so the plan's `assertNever` default is real
 * from day one, and every value the destination needs travels in `after`.
 */
export type ExtensionFieldChange = { field: 'schema'; before: string; after: string };

/**
 * One differing field of a changed routine; only fields that differ are reported, in the fixed
 * order `kind`, `parameters`, `body`, `bodyKind`, `language`, `volatility`, `strict`, `security`,
 * `parallel`, `cost`, `rows`, `support`, `set`, `window`, `leakproof`, `returnType`, `owner`,
 * `privileges`. `replace` is a declaration flag, never structure, and `unsupportedForms` is a
 * refusal, not a change: both are excluded. A `language`/`cost`/`rows`/`support`/`set`/`window`/
 * `leakproof`/`returnType`/`owner` change omits the side that states none.
 */
export type RoutineFieldChange =
  | { field: 'kind'; before: Routine['kind']; after: Routine['kind'] }
  | { field: 'parameters'; before?: readonly RoutineArgument[]; after?: readonly RoutineArgument[] }
  | { field: 'body'; before: string; after: string }
  | { field: 'bodyKind'; before: RoutineBodyKind; after: RoutineBodyKind }
  | { field: 'language'; before?: RoutineLanguage; after?: RoutineLanguage }
  | { field: 'volatility'; before: RoutineVolatility; after: RoutineVolatility }
  | { field: 'strict'; before: boolean; after: boolean }
  | { field: 'security'; before: RoutineSecurity; after: RoutineSecurity }
  | { field: 'parallel'; before: RoutineParallel; after: RoutineParallel }
  | { field: 'cost'; before?: number; after?: number }
  | { field: 'rows'; before?: number; after?: number }
  | { field: 'support'; before?: string; after?: string }
  | {
      field: 'set';
      before?: Readonly<Record<string, string>>;
      after?: Readonly<Record<string, string>>;
    }
  | { field: 'window'; before?: boolean; after?: boolean }
  | { field: 'leakproof'; before?: boolean; after?: boolean }
  | { field: 'returnType'; before?: string; after?: string }
  | { field: 'owner'; before?: string; after?: string }
  | {
      field: 'privileges';
      before?: readonly RoutinePrivilege[];
      after?: readonly RoutinePrivilege[];
    };

/**
 * One differing field of a changed trigger, in the fixed order `timing`, `events`, `level`,
 * `function`, `columns`, `when`, `constraint`; a side that states none is omitted.
 */
export type TriggerFieldChange =
  | { field: 'timing'; before: Trigger['timing']; after: Trigger['timing'] }
  | { field: 'events'; before: Trigger['events']; after: Trigger['events'] }
  | { field: 'level'; before?: Trigger['level']; after?: Trigger['level'] }
  | { field: 'function'; before: TableIdentity; after: TableIdentity }
  | { field: 'columns'; before?: readonly string[]; after?: readonly string[] }
  | { field: 'when'; before?: string; after?: string }
  | { field: 'constraint'; before?: boolean; after?: boolean };

/** One differing field of a changed rule, in the fixed order `event`, `also`, `where`. */
export type RuleFieldChange =
  | { field: 'event'; before: Rule['event']; after: Rule['event'] }
  | { field: 'also'; before?: boolean; after?: boolean }
  | { field: 'where'; before?: string; after?: string };

/**
 * The changes from `baseline` to `target`, in the module's deterministic order. Returned
 * payloads are independent copies: mutating them never affects the caller's models, and
 * neither input is mutated.
 */
export function diff(baseline: Model, target: Model): readonly Change[] {
  const baselineTables = [...baseline.tables].sort(compareTables);
  const targetTables = [...target.tables].sort(compareTables);
  const baselinePrimaryKeys = primaryKeyMap(baseline);
  const targetPrimaryKeys = primaryKeyMap(target);

  const changes: Change[] = [];
  let baselineIndex = 0;
  let targetIndex = 0;

  while (baselineIndex < baselineTables.length && targetIndex < targetTables.length) {
    const baselineTable = baselineTables[baselineIndex]!;
    const targetTable = targetTables[targetIndex]!;
    const comparison = compareTables(baselineTable, targetTable);
    if (comparison < 0) {
      changes.push({ kind: 'table-removed', table: copyTable(baselineTable) });
      baselineIndex += 1;
    } else if (comparison > 0) {
      changes.push({ kind: 'table-added', table: copyTable(targetTable) });
      targetIndex += 1;
    } else {
      const tableChanges = diffTable(
        baselineTable,
        targetTable,
        baselinePrimaryKeys,
        targetPrimaryKeys,
      );
      if (tableChanges.length > 0) {
        changes.push({
          kind: 'table-changed',
          table: { schema: baselineTable.schema, name: baselineTable.name },
          changes: tableChanges,
        });
      }
      baselineIndex += 1;
      targetIndex += 1;
    }
  }

  for (; baselineIndex < baselineTables.length; baselineIndex += 1) {
    changes.push({ kind: 'table-removed', table: copyTable(baselineTables[baselineIndex]!) });
  }
  for (; targetIndex < targetTables.length; targetIndex += 1) {
    changes.push({ kind: 'table-added', table: copyTable(targetTables[targetIndex]!) });
  }

  return [
    ...changes,
    ...diffSequences(baseline, target),
    ...diffViews(baseline, target),
    ...diffViewIndexesFor(baseline, target),
    ...diffExtensions(baseline, target),
    ...diffRoutines(baseline, target),
    ...diffTriggers(baseline, target),
    ...diffRules(baseline, target),
    ...diffDefaultPrivileges(baseline, target),
    ...diffComments(baseline, target),
  ];
}

/**
 * The sequence group of the diff, in identity order. Sequences compare on effective option
 * values: both sides normalize through `effectiveSequence`, so an omitted option and its
 * explicit default are not a change, and reported payloads are effective sequences.
 */
function diffSequences(baseline: Model, target: Model): readonly Change[] {
  const baselineSequences = [...baseline.sequences].sort(compareSequences).map(effectiveSequence);
  const targetSequences = [...target.sequences].sort(compareSequences).map(effectiveSequence);

  const changes: Change[] = [];
  let baselineIndex = 0;
  let targetIndex = 0;

  while (baselineIndex < baselineSequences.length && targetIndex < targetSequences.length) {
    const baselineSequence = baselineSequences[baselineIndex]!;
    const targetSequence = targetSequences[targetIndex]!;
    const comparison = compareSequences(baselineSequence, targetSequence);
    if (comparison < 0) {
      changes.push({ kind: 'sequence-removed', sequence: copySequence(baselineSequence) });
      baselineIndex += 1;
    } else if (comparison > 0) {
      changes.push({ kind: 'sequence-added', sequence: copySequence(targetSequence) });
      targetIndex += 1;
    } else {
      const fields = diffSequenceFields(baselineSequence, targetSequence);
      if (fields.length > 0) {
        changes.push({
          kind: 'sequence-changed',
          sequence: { schema: baselineSequence.schema, name: baselineSequence.name },
          changes: fields,
        });
      }
      baselineIndex += 1;
      targetIndex += 1;
    }
  }

  for (; baselineIndex < baselineSequences.length; baselineIndex += 1) {
    changes.push({
      kind: 'sequence-removed',
      sequence: copySequence(baselineSequences[baselineIndex]!),
    });
  }
  for (; targetIndex < targetSequences.length; targetIndex += 1) {
    changes.push({ kind: 'sequence-added', sequence: copySequence(targetSequences[targetIndex]!) });
  }

  return changes;
}

/**
 * The view group of the diff, in identity order. A changed view reports the fields that differ
 * in the fixed order `materialized`, `definition`, `checkOption`, and carries both stored sides
 * for the plan's recreate.
 */
function diffViews(baseline: Model, target: Model): readonly Change[] {
  const baselineViews = [...baseline.views].sort(compareViews);
  const targetViews = [...target.views].sort(compareViews);

  const changes: Change[] = [];
  let baselineIndex = 0;
  let targetIndex = 0;

  while (baselineIndex < baselineViews.length && targetIndex < targetViews.length) {
    const baselineView = baselineViews[baselineIndex]!;
    const targetView = targetViews[targetIndex]!;
    const comparison = compareViews(baselineView, targetView);
    if (comparison < 0) {
      changes.push({ kind: 'view-removed', view: copyView(baselineView) });
      baselineIndex += 1;
    } else if (comparison > 0) {
      changes.push({ kind: 'view-added', view: copyView(targetView) });
      targetIndex += 1;
    } else {
      const fields = diffViewFields(baselineView, targetView);
      if (fields.length > 0) {
        changes.push({
          kind: 'view-changed',
          view: { schema: baselineView.schema, name: baselineView.name },
          changes: fields,
          before: copyView(baselineView),
          after: copyView(targetView),
        });
      }
      baselineIndex += 1;
      targetIndex += 1;
    }
  }

  for (; baselineIndex < baselineViews.length; baselineIndex += 1) {
    changes.push({ kind: 'view-removed', view: copyView(baselineViews[baselineIndex]!) });
  }
  for (; targetIndex < targetViews.length; targetIndex += 1) {
    changes.push({ kind: 'view-added', view: copyView(targetViews[targetIndex]!) });
  }

  return changes;
}

function diffViewFields(baseline: View, target: View): ViewFieldChange[] {
  const fields: ViewFieldChange[] = [];
  if (baseline.materialized !== target.materialized) {
    fields.push({
      field: 'materialized',
      before: baseline.materialized,
      after: target.materialized,
    });
  }
  if (baseline.definition !== target.definition) {
    fields.push({ field: 'definition', before: baseline.definition, after: target.definition });
  }
  if (baseline.checkOption !== target.checkOption) {
    fields.push({
      field: 'checkOption',
      ...(baseline.checkOption === undefined ? {} : { before: baseline.checkOption }),
      ...(target.checkOption === undefined ? {} : { after: target.checkOption }),
    });
  }
  if (!sameViewColumns(baseline.columns, target.columns)) {
    const incompatibility = viewColumnIncompatibility(baseline.columns, target.columns);
    fields.push({
      field: 'columns',
      ...(baseline.columns === undefined ? {} : { before: baseline.columns.map(copyViewColumn) }),
      ...(target.columns === undefined ? {} : { after: target.columns.map(copyViewColumn) }),
      ...(incompatibility.kind === 'compatible'
        ? {}
        : { column: incompatibility.column, reason: incompatibility.reason }),
    });
  }
  return fields;
}

/**
 * The extension group of the diff, in name order. Extensions identify by name alone, so a
 * schema move is an `extension-changed` with its value-carrying field — never a removal and an
 * addition.
 */
function diffExtensions(baseline: Model, target: Model): readonly Change[] {
  const baselineExtensions = [...baseline.extensions].sort(compareExtensions);
  const targetExtensions = [...target.extensions].sort(compareExtensions);

  const changes: Change[] = [];
  let baselineIndex = 0;
  let targetIndex = 0;

  while (baselineIndex < baselineExtensions.length && targetIndex < targetExtensions.length) {
    const baselineExtension = baselineExtensions[baselineIndex]!;
    const targetExtension = targetExtensions[targetIndex]!;
    const comparison = compareStrings(baselineExtension.name, targetExtension.name);
    if (comparison < 0) {
      changes.push({ kind: 'extension-removed', extension: copyExtension(baselineExtension) });
      baselineIndex += 1;
    } else if (comparison > 0) {
      changes.push({ kind: 'extension-added', extension: copyExtension(targetExtension) });
      targetIndex += 1;
    } else {
      const fields = diffExtensionFields(baselineExtension, targetExtension);
      if (fields.length > 0) {
        changes.push({
          kind: 'extension-changed',
          extension: { name: baselineExtension.name },
          changes: fields,
        });
      }
      baselineIndex += 1;
      targetIndex += 1;
    }
  }

  for (; baselineIndex < baselineExtensions.length; baselineIndex += 1) {
    changes.push({
      kind: 'extension-removed',
      extension: copyExtension(baselineExtensions[baselineIndex]!),
    });
  }
  for (; targetIndex < targetExtensions.length; targetIndex += 1) {
    changes.push({
      kind: 'extension-added',
      extension: copyExtension(targetExtensions[targetIndex]!),
    });
  }

  return changes;
}

function diffExtensionFields(baseline: Extension, target: Extension): ExtensionFieldChange[] {
  const fields: ExtensionFieldChange[] = [];
  if (baseline.schema !== target.schema) {
    fields.push({ field: 'schema', before: baseline.schema, after: target.schema });
  }
  return fields;
}

/**
 * The routine group of the diff, in identity order (schema, name, argument types). A routine
 * compares on every structural field; `replace` is a declaration flag and `unsupportedForms` a
 * refusal, so neither is a change. Owner and privileges compare as canonical arrays, the
 * privilege list with the routine comparator that tie-breaks on the action.
 */
function diffRoutines(baseline: Model, target: Model): readonly Change[] {
  const baselineRoutines = [...(baseline.routines ?? [])].sort(compareRoutines);
  const targetRoutines = [...(target.routines ?? [])].sort(compareRoutines);

  const changes: Change[] = [];
  let baselineIndex = 0;
  let targetIndex = 0;

  while (baselineIndex < baselineRoutines.length && targetIndex < targetRoutines.length) {
    const baselineRoutine = baselineRoutines[baselineIndex]!;
    const targetRoutine = targetRoutines[targetIndex]!;
    const comparison = compareRoutines(baselineRoutine, targetRoutine);
    if (comparison < 0) {
      changes.push({ kind: 'routine-removed', routine: copyRoutine(baselineRoutine) });
      baselineIndex += 1;
    } else if (comparison > 0) {
      changes.push({ kind: 'routine-added', routine: copyRoutine(targetRoutine) });
      targetIndex += 1;
    } else {
      const fields = diffRoutineFields(baselineRoutine, targetRoutine);
      if (fields.length > 0) {
        changes.push({
          kind: 'routine-changed',
          routine: routineReference(targetRoutine),
          changes: fields,
          before: copyRoutine(baselineRoutine),
          after: copyRoutine(targetRoutine),
        });
      }
      baselineIndex += 1;
      targetIndex += 1;
    }
  }

  for (; baselineIndex < baselineRoutines.length; baselineIndex += 1) {
    changes.push({
      kind: 'routine-removed',
      routine: copyRoutine(baselineRoutines[baselineIndex]!),
    });
  }
  for (; targetIndex < targetRoutines.length; targetIndex += 1) {
    changes.push({ kind: 'routine-added', routine: copyRoutine(targetRoutines[targetIndex]!) });
  }

  return changes;
}

function diffRoutineFields(baseline: Routine, target: Routine): RoutineFieldChange[] {
  const fields: RoutineFieldChange[] = [];
  if (baseline.kind !== target.kind) {
    fields.push({ field: 'kind', before: baseline.kind, after: target.kind });
  }
  if (!sameRoutineArguments(baseline.parameters, target.parameters)) {
    fields.push({
      field: 'parameters',
      ...(baseline.parameters === undefined
        ? {}
        : { before: baseline.parameters.map(copyRoutineArgument) }),
      ...(target.parameters === undefined
        ? {}
        : { after: target.parameters.map(copyRoutineArgument) }),
    });
  }
  if (baseline.body !== target.body) {
    fields.push({ field: 'body', before: baseline.body, after: target.body });
  }
  if (baseline.bodyKind !== target.bodyKind) {
    fields.push({ field: 'bodyKind', before: baseline.bodyKind, after: target.bodyKind });
  }
  if (baseline.language !== target.language) {
    fields.push({
      field: 'language',
      ...(baseline.language === undefined ? {} : { before: baseline.language }),
      ...(target.language === undefined ? {} : { after: target.language }),
    });
  }
  if (baseline.volatility !== target.volatility) {
    fields.push({ field: 'volatility', before: baseline.volatility, after: target.volatility });
  }
  if (baseline.strict !== target.strict) {
    fields.push({ field: 'strict', before: baseline.strict, after: target.strict });
  }
  if (baseline.security !== target.security) {
    fields.push({ field: 'security', before: baseline.security, after: target.security });
  }
  if (baseline.parallel !== target.parallel) {
    fields.push({ field: 'parallel', before: baseline.parallel, after: target.parallel });
  }
  if (baseline.cost !== target.cost) {
    fields.push({
      field: 'cost',
      ...(baseline.cost === undefined ? {} : { before: baseline.cost }),
      ...(target.cost === undefined ? {} : { after: target.cost }),
    });
  }
  if (baseline.rows !== target.rows) {
    fields.push({
      field: 'rows',
      ...(baseline.rows === undefined ? {} : { before: baseline.rows }),
      ...(target.rows === undefined ? {} : { after: target.rows }),
    });
  }
  if (baseline.support !== target.support) {
    fields.push({
      field: 'support',
      ...(baseline.support === undefined ? {} : { before: baseline.support }),
      ...(target.support === undefined ? {} : { after: target.support }),
    });
  }
  if (!sameStringMap(baseline.set, target.set)) {
    fields.push({
      field: 'set',
      ...(baseline.set === undefined ? {} : { before: { ...baseline.set } }),
      ...(target.set === undefined ? {} : { after: { ...target.set } }),
    });
  }
  if (baseline.window !== target.window) {
    fields.push({
      field: 'window',
      ...(baseline.window === undefined ? {} : { before: baseline.window }),
      ...(target.window === undefined ? {} : { after: target.window }),
    });
  }
  if (baseline.leakproof !== target.leakproof) {
    fields.push({
      field: 'leakproof',
      ...(baseline.leakproof === undefined ? {} : { before: baseline.leakproof }),
      ...(target.leakproof === undefined ? {} : { after: target.leakproof }),
    });
  }
  if (baseline.returnType !== target.returnType) {
    fields.push({
      field: 'returnType',
      ...(baseline.returnType === undefined ? {} : { before: baseline.returnType }),
      ...(target.returnType === undefined ? {} : { after: target.returnType }),
    });
  }
  if (baseline.owner !== target.owner) {
    fields.push({
      field: 'owner',
      ...(baseline.owner === undefined ? {} : { before: baseline.owner }),
      ...(target.owner === undefined ? {} : { after: target.owner }),
    });
  }
  if (!sameRoutinePrivileges(baseline.privileges, target.privileges)) {
    fields.push({
      field: 'privileges',
      ...(baseline.privileges === undefined
        ? {}
        : { before: canonicalRoutinePrivileges(baseline.privileges) }),
      ...(target.privileges === undefined
        ? {}
        : { after: canonicalRoutinePrivileges(target.privileges) }),
    });
  }
  return fields;
}

/** Whether two optional routine-argument lists are equal, element-wise over every field. */
function sameRoutineArguments(
  left: readonly RoutineArgument[] | undefined,
  right: readonly RoutineArgument[] | undefined,
): boolean {
  if (left === undefined || right === undefined) return left === right;
  if (left.length !== right.length) return false;
  return left.every((argument, index) => {
    const other = right[index]!;
    return (
      argument.mode === other.mode &&
      argument.name === other.name &&
      argument.type === other.type &&
      argument.default === other.default
    );
  });
}

/** Whether two optional routine-privilege lists are equal as canonical arrays. */
function sameRoutinePrivileges(
  left: readonly RoutinePrivilege[] | undefined,
  right: readonly RoutinePrivilege[] | undefined,
): boolean {
  if (left === undefined || right === undefined) return left === right;
  const first = canonicalRoutinePrivileges(left);
  const second = canonicalRoutinePrivileges(right);
  return (
    first.length === second.length &&
    first.every((privilege, index) => compareRoutinePrivileges(privilege, second[index]!) === 0)
  );
}

/** Whether two optional string maps carry the same entries, whatever their key insertion order. */
function sameStringMap(
  left: Readonly<Record<string, string>> | undefined,
  right: Readonly<Record<string, string>> | undefined,
): boolean {
  if (left === undefined || right === undefined) return left === right;
  const leftKeys = Object.keys(left).sort(compareStrings);
  const rightKeys = Object.keys(right).sort(compareStrings);
  if (leftKeys.length !== rightKeys.length) return false;
  return leftKeys.every((key, index) => key === rightKeys[index] && left[key] === right[key]);
}

/**
 * The trigger group of the diff, in identity order (target table, then name). A trigger
 * compares on every structural field but its comment, which the comment pass owns.
 */
function diffTriggers(baseline: Model, target: Model): readonly Change[] {
  const baselineTriggers = [...(baseline.triggers ?? [])].sort(compareProgrammableObjects);
  const targetTriggers = [...(target.triggers ?? [])].sort(compareProgrammableObjects);

  const changes: Change[] = [];
  let baselineIndex = 0;
  let targetIndex = 0;

  while (baselineIndex < baselineTriggers.length && targetIndex < targetTriggers.length) {
    const baselineTrigger = baselineTriggers[baselineIndex]!;
    const targetTrigger = targetTriggers[targetIndex]!;
    const comparison = compareProgrammableObjects(baselineTrigger, targetTrigger);
    if (comparison < 0) {
      changes.push({ kind: 'trigger-removed', trigger: copyTrigger(baselineTrigger) });
      baselineIndex += 1;
    } else if (comparison > 0) {
      changes.push({ kind: 'trigger-added', trigger: copyTrigger(targetTrigger) });
      targetIndex += 1;
    } else {
      const fields = diffTriggerFields(baselineTrigger, targetTrigger);
      if (fields.length > 0) {
        changes.push({
          kind: 'trigger-changed',
          trigger: copyProgrammableIdentity(targetTrigger),
          changes: fields,
          before: copyTrigger(baselineTrigger),
          after: copyTrigger(targetTrigger),
        });
      }
      baselineIndex += 1;
      targetIndex += 1;
    }
  }

  for (; baselineIndex < baselineTriggers.length; baselineIndex += 1) {
    changes.push({
      kind: 'trigger-removed',
      trigger: copyTrigger(baselineTriggers[baselineIndex]!),
    });
  }
  for (; targetIndex < targetTriggers.length; targetIndex += 1) {
    changes.push({ kind: 'trigger-added', trigger: copyTrigger(targetTriggers[targetIndex]!) });
  }

  return changes;
}

function diffTriggerFields(baseline: Trigger, target: Trigger): TriggerFieldChange[] {
  const fields: TriggerFieldChange[] = [];
  if (baseline.timing !== target.timing) {
    fields.push({ field: 'timing', before: baseline.timing, after: target.timing });
  }
  if (!sameStrings(baseline.events, target.events)) {
    fields.push({ field: 'events', before: [...baseline.events], after: [...target.events] });
  }
  if (baseline.level !== target.level) {
    fields.push({
      field: 'level',
      ...(baseline.level === undefined ? {} : { before: baseline.level }),
      ...(target.level === undefined ? {} : { after: target.level }),
    });
  }
  if (
    baseline.function.schema !== target.function.schema ||
    baseline.function.name !== target.function.name
  ) {
    fields.push({
      field: 'function',
      before: { ...baseline.function },
      after: { ...target.function },
    });
  }
  if (!sameOptionalStrings(baseline.columns, target.columns)) {
    fields.push({
      field: 'columns',
      ...(baseline.columns === undefined ? {} : { before: [...baseline.columns] }),
      ...(target.columns === undefined ? {} : { after: [...target.columns] }),
    });
  }
  if (baseline.when !== target.when) {
    fields.push({
      field: 'when',
      ...(baseline.when === undefined ? {} : { before: baseline.when }),
      ...(target.when === undefined ? {} : { after: target.when }),
    });
  }
  if (baseline.constraint !== target.constraint) {
    fields.push({
      field: 'constraint',
      ...(baseline.constraint === undefined ? {} : { before: baseline.constraint }),
      ...(target.constraint === undefined ? {} : { after: target.constraint }),
    });
  }
  return fields;
}

/**
 * The rule group of the diff, in identity order (target table, then name). A rule compares on
 * its event, `ALSO` flag, and `WHERE` text; its comment travels through the comment pass.
 */
function diffRules(baseline: Model, target: Model): readonly Change[] {
  const baselineRules = [...(baseline.rules ?? [])].sort(compareProgrammableObjects);
  const targetRules = [...(target.rules ?? [])].sort(compareProgrammableObjects);

  const changes: Change[] = [];
  let baselineIndex = 0;
  let targetIndex = 0;

  while (baselineIndex < baselineRules.length && targetIndex < targetRules.length) {
    const baselineRule = baselineRules[baselineIndex]!;
    const targetRule = targetRules[targetIndex]!;
    const comparison = compareProgrammableObjects(baselineRule, targetRule);
    if (comparison < 0) {
      changes.push({ kind: 'rule-removed', rule: copyRule(baselineRule) });
      baselineIndex += 1;
    } else if (comparison > 0) {
      changes.push({ kind: 'rule-added', rule: copyRule(targetRule) });
      targetIndex += 1;
    } else {
      const fields = diffRuleFields(baselineRule, targetRule);
      if (fields.length > 0) {
        changes.push({
          kind: 'rule-changed',
          rule: copyProgrammableIdentity(targetRule),
          changes: fields,
          before: copyRule(baselineRule),
          after: copyRule(targetRule),
        });
      }
      baselineIndex += 1;
      targetIndex += 1;
    }
  }

  for (; baselineIndex < baselineRules.length; baselineIndex += 1) {
    changes.push({ kind: 'rule-removed', rule: copyRule(baselineRules[baselineIndex]!) });
  }
  for (; targetIndex < targetRules.length; targetIndex += 1) {
    changes.push({ kind: 'rule-added', rule: copyRule(targetRules[targetIndex]!) });
  }

  return changes;
}

function diffRuleFields(baseline: Rule, target: Rule): RuleFieldChange[] {
  const fields: RuleFieldChange[] = [];
  if (baseline.event !== target.event) {
    fields.push({ field: 'event', before: baseline.event, after: target.event });
  }
  const beforeAlso = baseline.also === true ? true : undefined;
  const afterAlso = target.also === true ? true : undefined;
  if (beforeAlso !== afterAlso) {
    fields.push({
      field: 'also',
      ...(beforeAlso === undefined ? {} : { before: beforeAlso }),
      ...(afterAlso === undefined ? {} : { after: afterAlso }),
    });
  }
  if (baseline.where !== target.where) {
    fields.push({
      field: 'where',
      ...(baseline.where === undefined ? {} : { before: baseline.where }),
      ...(target.where === undefined ? {} : { after: target.where }),
    });
  }
  return fields;
}

/**
 * Cluster-wide default privileges compare as one canonical array. Absence on both sides is no
 * change; any difference emits one entry carrying both sides' canonically ordered scopes, so a
 * removed scope can be revoked instead of silently left behind in the database.
 */
function diffDefaultPrivileges(baseline: Model, target: Model): readonly Change[] {
  const before = canonicalDefaultPrivileges(baseline.defaultPrivileges ?? []);
  const after = canonicalDefaultPrivileges(target.defaultPrivileges ?? []);
  return sameDefaultPrivileges(before, after)
    ? []
    : [{ kind: 'default-privileges-changed', before, after }];
}

/** A `comment-changed` entry, as the comment pass emits it. */
type CommentChange = Extract<Change, { kind: 'comment-changed' }>;

/**
 * The comment group of the diff, in target identity order. The pass walks the target model only:
 * a target entity whose comment differs from its baseline counterpart's, or that the baseline
 * lacks while stating a comment, is an entry; a removed entity is not, because dropping it drops
 * its comment.
 *
 * Counterparts match by the model's identity — table, sequence, view, or extension identity, a
 * column's name, a primary key's or unique constraint's columns, a check constraint's
 * expression, a foreign key's referencing columns and referenced table, and an index's name (an
 * unnamed index by its structure) — so a name or attribute change still compares both sides'
 * comments, while an identity change reads as absent from the baseline and reports an addition.
 * Identity sequences compare by the column's table key and name: an identity added on the
 * target reports its comment only when stated, a removed identity emits nothing, and an
 * identity present on both sides keeps the baseline sequence name when the target omits it
 * unless both sides state different names (a recreation). View output columns compare by the
 * view key and column name, reading an absent baseline view or column as no comment; a removed
 * output column emits nothing. Every differing entry is emitted; the plan's terminal phase
 * keeps one step per target, the first in target order, mirroring its target key.
 */
function diffComments(baseline: Model, target: Model): readonly CommentChange[] {
  const changes: CommentChange[] = [];
  const baselineTables = new Map(baseline.tables.map((table) => [tableKey(table), table]));
  const baselineSequences = new Map(
    baseline.sequences.map((sequence) => [tableKey(sequence), sequence]),
  );
  const baselineViews = new Map(baseline.views.map((view) => [tableKey(view), view]));
  const baselineExtensions = new Map(
    baseline.extensions.map((extension) => [extension.name, extension]),
  );

  const emit = (
    commentTarget: CommentTarget,
    before: string | undefined,
    after: string | undefined,
  ): void => {
    if (before === after) return;
    changes.push({
      kind: 'comment-changed',
      target: copyTarget(commentTarget),
      ...(before === undefined ? {} : { before }),
      ...(after === undefined ? {} : { after }),
    });
  };

  for (const table of target.tables) {
    const before = baselineTables.get(tableKey(table));
    emit({ kind: 'table', table }, before?.comment, table.comment);

    const beforeColumns = new Map((before?.columns ?? []).map((entry) => [entry.name, entry]));
    for (const column of table.columns) {
      const beforeColumn = beforeColumns.get(column.name);
      emit({ kind: 'column', table, column: column.name }, beforeColumn?.comment, column.comment);
      emit(
        { kind: 'not-null', table, column },
        beforeColumn?.notNullComment,
        column.notNullComment,
      );
      if (column.identity !== undefined) {
        const beforeIdentity = beforeColumn?.identity;
        const recreated =
          beforeIdentity !== undefined &&
          !sameIdentityName(beforeIdentity.sequenceName, column.identity.sequenceName);
        const sequenceName =
          beforeIdentity !== undefined && !recreated
            ? (column.identity.sequenceName ?? beforeIdentity.sequenceName)
            : column.identity.sequenceName;
        emit(
          {
            kind: 'identity-sequence',
            table,
            column: column.name,
            ...(sequenceName === undefined ? {} : { sequenceName }),
          },
          beforeIdentity?.comment,
          column.identity.comment,
        );
      }
    }

    if (table.primaryKey !== undefined) {
      const prior =
        before?.primaryKey !== undefined &&
        sameStrings(before.primaryKey.columns, table.primaryKey.columns)
          ? before.primaryKey
          : undefined;
      emit(
        { kind: 'primary-key', table, primaryKey: table.primaryKey },
        prior?.comment,
        table.primaryKey.comment,
      );
    }

    const beforeForeignKeys = new Map(
      (before?.foreignKeys ?? []).map((entry) => [foreignKeyIdentity(entry), entry]),
    );
    for (const foreignKey of table.foreignKeys) {
      emit(
        { kind: 'foreign-key', table, foreignKey },
        beforeForeignKeys.get(foreignKeyIdentity(foreignKey))?.comment,
        foreignKey.comment,
      );
    }

    const beforeUniqueConstraints = new Map(
      (before?.uniqueConstraints ?? []).map((entry) => [uniqueConstraintIdentity(entry), entry]),
    );
    for (const uniqueConstraint of table.uniqueConstraints) {
      emit(
        { kind: 'unique-constraint', table, uniqueConstraint },
        beforeUniqueConstraints.get(uniqueConstraintIdentity(uniqueConstraint))?.comment,
        uniqueConstraint.comment,
      );
    }

    const beforeCheckConstraints = new Map(
      (before?.checkConstraints ?? []).map((entry) => [checkConstraintIdentity(entry), entry]),
    );
    for (const checkConstraint of table.checkConstraints) {
      emit(
        { kind: 'check-constraint', table, checkConstraint },
        beforeCheckConstraints.get(checkConstraintIdentity(checkConstraint))?.comment,
        checkConstraint.comment,
      );
    }

    const beforeExclusionConstraints = new Map(
      (before?.exclusionConstraints ?? []).map((entry) => [
        exclusionConstraintIdentity(entry),
        entry,
      ]),
    );
    for (const exclusionConstraint of table.exclusionConstraints ?? []) {
      emit(
        { kind: 'exclusion-constraint', table, exclusionConstraint },
        beforeExclusionConstraints.get(exclusionConstraintIdentity(exclusionConstraint))?.comment,
        exclusionConstraint.comment,
      );
    }

    const beforeIndexes = new Map(
      (before?.indexes ?? []).map((entry) => [commentIndexIdentity(entry), entry]),
    );
    for (const index of table.indexes) {
      emit(
        { kind: 'index', table, index },
        beforeIndexes.get(commentIndexIdentity(index))?.comment,
        index.comment,
      );
    }
  }

  for (const sequence of target.sequences) {
    emit(
      { kind: 'sequence', sequence },
      baselineSequences.get(tableKey(sequence))?.comment,
      sequence.comment,
    );
  }

  for (const view of target.views) {
    const before = baselineViews.get(tableKey(view));
    emit({ kind: 'view', view, materialized: view.materialized }, before?.comment, view.comment);
    const beforeColumns = new Map((before?.columns ?? []).map((entry) => [entry.name, entry]));
    for (const column of view.columns ?? []) {
      emit(
        {
          kind: 'view-column',
          view: { schema: view.schema, name: view.name },
          column: column.name,
        },
        beforeColumns.get(column.name)?.comment,
        column.comment,
      );
    }
  }

  for (const extension of target.extensions) {
    emit(
      { kind: 'extension', extension },
      baselineExtensions.get(extension.name)?.comment,
      extension.comment,
    );
  }

  const baselineRoutines = new Map(
    (baseline.routines ?? []).map((routine) => [routineIdentityKey(routine), routine]),
  );
  for (const routine of target.routines ?? []) {
    emit(
      { kind: 'routine', routine: routineReference(routine) },
      baselineRoutines.get(routineIdentityKey(routine))?.comment,
      routine.comment,
    );
  }

  const baselineTriggers = new Map(
    (baseline.triggers ?? []).map((trigger) => [programmableIdentityKey(trigger), trigger]),
  );
  for (const trigger of target.triggers ?? []) {
    emit(
      { kind: 'trigger', trigger: copyProgrammableIdentity(trigger) },
      baselineTriggers.get(programmableIdentityKey(trigger))?.comment,
      trigger.comment,
    );
  }

  const baselineRules = new Map(
    (baseline.rules ?? []).map((rule) => [programmableIdentityKey(rule), rule]),
  );
  for (const rule of target.rules ?? []) {
    emit(
      { kind: 'rule', rule: copyProgrammableIdentity(rule) },
      baselineRules.get(programmableIdentityKey(rule))?.comment,
      rule.comment,
    );
  }

  changes.sort((left, right) =>
    compareStrings(commentTargetKey(left.target), commentTargetKey(right.target)),
  );
  return changes;
}

/** The identity key of an index for the comment pass: its name, or an unnamed index's structure. */
function commentIndexIdentity(index: Index): string {
  return index.name !== undefined
    ? indexIdentity(index)
    : JSON.stringify([
        null,
        index.unique,
        indexElementsKey(index.columns),
        index.include ?? null,
        index.where ?? null,
      ]);
}

/** A writable view of a model payload, for the one place a copy is stripped. */
type Mutable<T> = { -readonly [K in keyof T]: T[K] };

/**
 * A copy of `target` with every carried node stripped of its `comment` and reduced to what the
 * variant needs: identities for the identity-carrying variants, whole node copies — less
 * `comment` — for the constraint and index variants. The change's `before` and `after` are the
 * single source of the comment text, like the plan's step target.
 */
function copyTarget(target: CommentTarget): CommentTarget {
  switch (target.kind) {
    case 'table':
      return { kind: 'table', table: copyTargetIdentity(target.table) };
    case 'column':
      return {
        kind: 'column',
        table: copyTargetIdentity(target.table),
        column: target.column,
      };
    case 'identity-sequence':
      return {
        kind: 'identity-sequence',
        table: copyTargetIdentity(target.table),
        column: target.column,
        ...(target.sequenceName === undefined
          ? {}
          : { sequenceName: copyTargetIdentity(target.sequenceName) }),
      };
    case 'not-null': {
      const column: Mutable<Column> = copyColumn(target.column);
      delete column.comment;
      delete column.notNullComment;
      return { kind: 'not-null', table: copyTargetIdentity(target.table), column };
    }
    case 'sequence':
      return { kind: 'sequence', sequence: copyTargetIdentity(target.sequence) };
    case 'view':
      return {
        kind: 'view',
        view: copyTargetIdentity(target.view),
        materialized: target.materialized,
      };
    case 'view-column':
      return {
        kind: 'view-column',
        view: copyTargetIdentity(target.view),
        column: target.column,
      };
    case 'extension':
      return { kind: 'extension', extension: { name: target.extension.name } };
    case 'routine':
      return { kind: 'routine', routine: { ...target.routine, args: [...target.routine.args] } };
    case 'trigger':
      return { kind: 'trigger', trigger: copyProgrammableIdentity(target.trigger) };
    case 'rule':
      return { kind: 'rule', rule: copyProgrammableIdentity(target.rule) };
    case 'index': {
      const index: Mutable<Index> = copyIndex(target.index);
      delete index.comment;
      return { kind: 'index', table: copyTargetIdentity(target.table), index };
    }
    case 'primary-key': {
      const primaryKey: Mutable<PrimaryKey> = copyPrimaryKey(target.primaryKey);
      delete primaryKey.comment;
      return { kind: 'primary-key', table: copyTargetIdentity(target.table), primaryKey };
    }
    case 'unique-constraint': {
      const uniqueConstraint: Mutable<UniqueConstraint> = copyUniqueConstraint(
        target.uniqueConstraint,
      );
      delete uniqueConstraint.comment;
      return {
        kind: 'unique-constraint',
        table: copyTargetIdentity(target.table),
        uniqueConstraint,
      };
    }
    case 'check-constraint': {
      const checkConstraint: Mutable<CheckConstraint> = copyCheckConstraint(target.checkConstraint);
      delete checkConstraint.comment;
      return {
        kind: 'check-constraint',
        table: copyTargetIdentity(target.table),
        checkConstraint,
      };
    }
    case 'foreign-key': {
      const foreignKey: Mutable<ForeignKey> = copyForeignKey(target.foreignKey);
      delete foreignKey.comment;
      return { kind: 'foreign-key', table: copyTargetIdentity(target.table), foreignKey };
    }
    case 'exclusion-constraint': {
      const exclusionConstraint: Mutable<ExclusionConstraint> = copyExclusionConstraint(
        target.exclusionConstraint,
      );
      delete exclusionConstraint.comment;
      return {
        kind: 'exclusion-constraint',
        table: copyTargetIdentity(target.table),
        exclusionConstraint,
      };
    }
  }
}

/** A copy of a relation identity, independent of the target's node. */
function copyTargetIdentity(identity: TableIdentity): TableIdentity {
  return { schema: identity.schema, name: identity.name };
}

/**
 * The identity key of a comment target: the relation identity — a schema-qualified relation or
 * the name-only extension, whose empty schema slot sorts it before every qualified relation —
 * the target kind, then the member's name or identity. It mirrors `plan.ts`'s private key so
 * the diff's order and the plan's terminal phase agree, and it never reads a comment.
 */
function commentTargetKey(target: CommentTarget): string {
  switch (target.kind) {
    case 'table':
      return JSON.stringify([target.table.schema, target.table.name, 'table', '']);
    case 'column':
      return JSON.stringify([target.table.schema, target.table.name, 'column', target.column]);
    case 'identity-sequence':
      return JSON.stringify([
        target.table.schema,
        target.table.name,
        'identity-sequence',
        target.column,
      ]);
    case 'not-null':
      return JSON.stringify([
        target.table.schema,
        target.table.name,
        'not-null',
        target.column.name,
      ]);
    case 'sequence':
      return JSON.stringify([target.sequence.schema, target.sequence.name, 'sequence', '']);
    case 'view':
      return JSON.stringify([target.view.schema, target.view.name, 'view', '']);
    case 'view-column':
      return JSON.stringify([target.view.schema, target.view.name, 'view-column', target.column]);
    case 'extension':
      return JSON.stringify(['', target.extension.name, 'extension', '']);
    case 'routine':
      return JSON.stringify([
        target.routine.schema,
        target.routine.name,
        'routine',
        target.routine.args,
      ]);
    case 'trigger':
      return JSON.stringify([
        target.trigger.table.schema,
        target.trigger.table.name,
        'trigger',
        target.trigger.name,
      ]);
    case 'rule':
      return JSON.stringify([
        target.rule.table.schema,
        target.rule.table.name,
        'rule',
        target.rule.name,
      ]);
    case 'index':
      return JSON.stringify([
        target.table.schema,
        target.table.name,
        'index',
        target.index.name ?? [
          null,
          target.index.unique,
          indexElementsKey(target.index.columns),
          target.index.include ?? null,
          target.index.where ?? null,
        ],
      ]);
    case 'primary-key':
      return JSON.stringify([
        target.table.schema,
        target.table.name,
        'primary-key',
        target.primaryKey.columns,
      ]);
    case 'unique-constraint':
      return JSON.stringify([
        target.table.schema,
        target.table.name,
        'unique-constraint',
        target.uniqueConstraint.columns,
      ]);
    case 'check-constraint':
      return JSON.stringify([
        target.table.schema,
        target.table.name,
        'check-constraint',
        target.checkConstraint.expression,
      ]);
    case 'foreign-key':
      return JSON.stringify([
        target.table.schema,
        target.table.name,
        'foreign-key',
        [
          target.foreignKey.columns,
          target.foreignKey.referencedTable.schema,
          target.foreignKey.referencedTable.name,
        ],
      ]);
    case 'exclusion-constraint':
      return JSON.stringify([
        target.table.schema,
        target.table.name,
        'exclusion-constraint',
        target.exclusionConstraint.elements,
      ]);
  }
}

function diffSequenceFields(baseline: Sequence, target: Sequence): SequenceFieldChange[] {
  const fields: SequenceFieldChange[] = [];
  const dataTypeChanged = baseline.dataType !== target.dataType;
  if (dataTypeChanged) {
    fields.push({ field: 'dataType', before: baseline.dataType, after: target.dataType });
  }
  if (baseline.increment !== target.increment) {
    fields.push({ field: 'increment', before: baseline.increment, after: target.increment });
  }
  // With a data type change, the bounds the step lands on without explicit clauses are the
  // ones the engine's `AS` conversion leaves, not the baseline's: a bound equal to the old
  // type's bound becomes the new type's. Compare against those so the plan restates a bound
  // the conversion would otherwise move, and flag a rewritten bound as converted so no output
  // presents it as the as-written baseline value.
  const converted = dataTypeChanged
    ? sequenceTypeChange(baseline.dataType, baseline.minValue, baseline.maxValue, target.dataType)
    : {
        minValue: baseline.minValue,
        maxValue: baseline.maxValue,
        resetMin: false,
        resetMax: false,
      };
  if (converted.minValue !== target.minValue) {
    fields.push({
      field: 'minValue',
      before: converted.minValue,
      after: target.minValue,
      ...(converted.resetMin ? { converted: true } : {}),
    });
  }
  if (converted.maxValue !== target.maxValue) {
    fields.push({
      field: 'maxValue',
      before: converted.maxValue,
      after: target.maxValue,
      ...(converted.resetMax ? { converted: true } : {}),
    });
  }
  if (baseline.start !== target.start) {
    fields.push({ field: 'start', before: baseline.start, after: target.start });
  }
  if (baseline.cache !== target.cache) {
    fields.push({ field: 'cache', before: baseline.cache, after: target.cache });
  }
  if (baseline.cycle !== target.cycle) {
    fields.push({ field: 'cycle', before: baseline.cycle, after: target.cycle });
  }
  if (!sameOwner(baseline.ownedBy, target.ownedBy)) {
    fields.push({
      field: 'ownedBy',
      ...(baseline.ownedBy === undefined ? {} : { before: copyOwner(baseline.ownedBy) }),
      ...(target.ownedBy === undefined ? {} : { after: copyOwner(target.ownedBy) }),
    });
  }
  if (baseline.owner !== target.owner) {
    fields.push({
      field: 'owner',
      ...(baseline.owner === undefined ? {} : { before: baseline.owner }),
      ...(target.owner === undefined ? {} : { after: target.owner }),
    });
  }
  if (!sameGrants(baseline.privileges ?? [], target.privileges ?? [])) {
    fields.push({
      field: 'privileges',
      ...(baseline.privileges === undefined
        ? {}
        : { before: canonicalGrants(baseline.privileges) }),
      ...(target.privileges === undefined ? {} : { after: canonicalGrants(target.privileges) }),
    });
  }
  return fields;
}

/** Whether two optional owners name the same table and column. */
function sameOwner(left: SequenceOwner | undefined, right: SequenceOwner | undefined): boolean {
  if (left === undefined) return right === undefined;
  if (right === undefined) return false;
  return sameIdentity(left.table, right.table) && left.column === right.column;
}

/** Whether both identities name the same table. */
function sameIdentity(left: TableIdentity, right: TableIdentity): boolean {
  return left.schema === right.schema && left.name === right.name;
}

/**
 * The primary-key columns of every table in a model, keyed by table identity. The whole model is
 * indexed once per `diff`, so a foreign key that omits its referenced columns can be resolved
 * against its own side's tables.
 */
type PrimaryKeyMap = ReadonlyMap<string, readonly string[]>;

function primaryKeyMap(model: Model): PrimaryKeyMap {
  const primaryKeys = new Map<string, readonly string[]>();
  for (const table of model.tables) {
    if (table.primaryKey !== undefined) primaryKeys.set(tableKey(table), table.primaryKey.columns);
  }
  return primaryKeys;
}

/**
 * The map key of a relation identity; JSON keeps names — which may contain any character —
 * unambiguous. Tables, sequences, and views all identify by schema and name, so the one key
 * serves all three.
 */
function tableKey(identity: TableIdentity): string {
  return JSON.stringify([identity.schema, identity.name]);
}

/** A copy of `column`, independent of the caller's model, nested descriptors included. */
function copyColumn(column: Column): Column {
  return {
    ...column,
    ...(column.generated === undefined ? {} : { generated: copyGenerated(column.generated) }),
    ...(column.identity === undefined ? {} : { identity: copyIdentity(column.identity) }),
  };
}

/** A copy of `primaryKey`, independent of the caller's model. */
function copyPrimaryKey(primaryKey: PrimaryKey): PrimaryKey {
  return { ...primaryKey, columns: [...primaryKey.columns] };
}

/** A copy of `foreignKey`, independent of the caller's model. */
function copyForeignKey(foreignKey: ForeignKey): ForeignKey {
  return {
    ...foreignKey,
    columns: [...foreignKey.columns],
    referencedTable: { ...foreignKey.referencedTable },
    referencedColumns: [...foreignKey.referencedColumns],
  };
}

/** A copy of `uniqueConstraint`, independent of the caller's model. */
function copyUniqueConstraint(uniqueConstraint: UniqueConstraint): UniqueConstraint {
  return { ...uniqueConstraint, columns: [...uniqueConstraint.columns] };
}

/** A copy of `checkConstraint`, independent of the caller's model. */
function copyCheckConstraint(checkConstraint: CheckConstraint): CheckConstraint {
  return { ...checkConstraint };
}

/** A copy of `exclusionConstraint`, independent of the caller's model. */
function copyExclusionConstraint(exclusionConstraint: ExclusionConstraint): ExclusionConstraint {
  return { ...exclusionConstraint };
}

/** A copy of `index`, independent of the caller's model. */
function copyIndex(index: Index): Index {
  return {
    ...index,
    columns: index.columns.map((element) =>
      typeof element === 'string' ? element : { expression: element.expression },
    ),
    ...(index.include === undefined ? {} : { include: [...index.include] }),
  };
}

/** A copy of `owner`, independent of the caller's model. */
function copyOwner(owner: SequenceOwner): SequenceOwner {
  return { table: { ...owner.table }, column: owner.column };
}

/** A copy of `sequence`, independent of the caller's model. */
function copySequence(sequence: Sequence): Sequence {
  return {
    ...sequence,
    ...(sequence.ownedBy === undefined ? {} : { ownedBy: copyOwner(sequence.ownedBy) }),
    ...(sequence.privileges === undefined
      ? {}
      : { privileges: canonicalGrants(sequence.privileges) }),
  };
}

/** A copy of one output column, independent of the caller's model. */
function copyViewColumn(column: ViewOutputColumn): ViewOutputColumn {
  return {
    name: column.name,
    type: column.type,
    ...(column.comment === undefined ? {} : { comment: column.comment }),
  };
}

/** A copy of `view`, independent of the caller's model, including its indexes and columns. */
function copyView(view: View): View {
  return {
    ...view,
    ...(view.columns === undefined ? {} : { columns: view.columns.map(copyViewColumn) }),
    ...(view.dependsOn === undefined
      ? {}
      : { dependsOn: view.dependsOn.map((dependency) => ({ ...dependency })) }),
    ...(view.indexes === undefined ? {} : { indexes: view.indexes.map(copyIndex) }),
  };
}

/** A copy of `extension`, independent of the caller's model. */
function copyExtension(extension: Extension): Extension {
  return { ...extension };
}

/** A copy of one routine argument, independent of the caller's model. */
function copyRoutineArgument(argument: RoutineArgument): RoutineArgument {
  return {
    mode: argument.mode,
    ...(argument.name === undefined ? {} : { name: argument.name }),
    type: argument.type,
    ...(argument.default === undefined ? {} : { default: argument.default }),
  };
}

/**
 * A copy of `routine`, independent of the caller's model: argument descriptors, `SET` map,
 * canonical routine privileges, and refused-form markers are all fresh. `replace` is copied
 * as stored; it is a declaration flag, not structure.
 */
function copyRoutine(routine: Routine): Routine {
  return {
    ...routine,
    args: [...routine.args],
    ...(routine.parameters === undefined
      ? {}
      : { parameters: routine.parameters.map(copyRoutineArgument) }),
    ...(routine.set === undefined ? {} : { set: { ...routine.set } }),
    ...(routine.privileges === undefined
      ? {}
      : { privileges: canonicalRoutinePrivileges(routine.privileges).map(copyRoutinePrivilege) }),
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

/** The reference a step or comment needs to name `routine` without its structure. */
function routineReference(routine: Routine): RoutineReference {
  return {
    schema: routine.schema,
    name: routine.name,
    args: [...routine.args],
    kind: routine.kind,
  };
}

/** The identity key of a routine: schema, name, and canonical argument types. */
function routineIdentityKey(routine: RoutineReference): string {
  return JSON.stringify([routine.schema, routine.name, routine.args]);
}

/** The identity key of a table-targeted trigger or rule: target table, then name. */
function programmableIdentityKey(identity: ProgrammableObjectIdentity): string {
  return JSON.stringify([identity.table.schema, identity.table.name, identity.name]);
}

/** A copy of a table-targeted trigger or rule identity, independent of the caller's model. */
function copyProgrammableIdentity(
  identity: ProgrammableObjectIdentity,
): ProgrammableObjectIdentity {
  return {
    table: { schema: identity.table.schema, name: identity.table.name },
    name: identity.name,
  };
}

/** A copy of `trigger`, independent of the caller's model. */
function copyTrigger(trigger: Trigger): Trigger {
  return {
    ...trigger,
    table: { schema: trigger.table.schema, name: trigger.table.name },
    events: [...trigger.events],
    function: { schema: trigger.function.schema, name: trigger.function.name },
    ...(trigger.columns === undefined ? {} : { columns: [...trigger.columns] }),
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

/** A copy of `rule`, independent of the caller's model. */
function copyRule(rule: Rule): Rule {
  return {
    ...rule,
    table: { schema: rule.table.schema, name: rule.table.name },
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

/**
 * A copy of `table`, independent of the caller's model, whose foreign keys, unique
 * constraints, check constraints, and indexes are in canonical order: the model's order,
 * ties on it broken by the duplicate-pairing order. Added and removed tables are reported
 * this way, so the caller's array order cannot leak into the result.
 */
function copyTable(table: Table): Table {
  const rowLevelSecurity = canonicalRowLevelSecurity(table.rowLevelSecurity);
  return {
    ...table,
    columns: table.columns.map(copyColumn),
    ...(table.primaryKey === undefined ? {} : { primaryKey: copyPrimaryKey(table.primaryKey) }),
    policies: canonicalPolicies(table.policies),
    ...(rowLevelSecurity === undefined ? {} : { rowLevelSecurity }),
    foreignKeys: [...table.foreignKeys].sort(compareForeignKeysCanonically).map(copyForeignKey),
    uniqueConstraints: [...table.uniqueConstraints]
      .sort(compareUniqueConstraintsCanonically)
      .map(copyUniqueConstraint),
    checkConstraints: [...table.checkConstraints]
      .sort(compareCheckConstraintsCanonically)
      .map(copyCheckConstraint),
    ...(table.exclusionConstraints === undefined
      ? {}
      : {
          exclusionConstraints: [...table.exclusionConstraints]
            .sort(compareExclusionConstraintsCanonically)
            .map(copyExclusionConstraint),
        }),
    indexes: [...table.indexes].sort(compareIndexesCanonically).map(copyIndex),
    ...(table.storageParameters === undefined
      ? {}
      : { storageParameters: canonicalStorageParameters(table.storageParameters) }),
    ...(table.partition === undefined
      ? {}
      : { partition: { strategy: table.partition.strategy, key: [...table.partition.key] } }),
    ...(table.partitionOf === undefined
      ? {}
      : {
          partitionOf: {
            parent: copyTableIdentity(table.partitionOf.parent),
            bound: copyBound(table.partitionOf.bound),
          },
        }),
    ...(table.partitionDetach === undefined
      ? {}
      : {
          partitionDetach: {
            parent: copyTableIdentity(table.partitionDetach.parent),
            mode: table.partitionDetach.mode,
          },
        }),
    ...(table.unsupportedForms === undefined
      ? {}
      : { unsupportedForms: table.unsupportedForms.map(copyUnsupportedForm) }),
    ...(table.privileges === undefined ? {} : { privileges: canonicalGrants(table.privileges) }),
  };
}

/** An independent copy of a partition bound, including every nested value. */
function copyBound(
  bound: NonNullable<Table['partitionOf']>['bound'],
): NonNullable<Table['partitionOf']>['bound'] {
  switch (bound.kind) {
    case 'default':
      return { kind: 'default' };
    case 'range':
      return {
        kind: 'range',
        lower: bound.lower.map((value) => ({ ...value })),
        upper: bound.upper.map((value) => ({ ...value })),
      };
    case 'list':
      return { kind: 'list', values: bound.values.map((value) => ({ ...value })) };
    case 'hash':
      return { kind: 'hash', modulus: bound.modulus, remainder: bound.remainder };
  }
}

/** An independent copy of a refused-form marker and its source position. */
function copyUnsupportedForm(
  form: NonNullable<Table['unsupportedForms']>[number],
): NonNullable<Table['unsupportedForms']>[number] {
  return { ...form, position: { ...form.position } };
}

/** A table identity independent of the caller's model. */
function copyTableIdentity(identity: TableIdentity): TableIdentity {
  return { schema: identity.schema, name: identity.name };
}

/** Whether two partitioning descriptors state the same strategy and key list. */
function samePartition(
  before: NonNullable<Table['partition']> | undefined,
  after: NonNullable<Table['partition']> | undefined,
): boolean {
  if (before === undefined || after === undefined) return before === after;
  return (
    before.strategy === after.strategy && JSON.stringify(before.key) === JSON.stringify(after.key)
  );
}

/** Whether two membership descriptors state the same parent and bound. */
function sameMembership(
  before: NonNullable<Table['partitionOf']> | undefined,
  after: NonNullable<Table['partitionOf']> | undefined,
): boolean {
  if (before === undefined || after === undefined) return before === after;
  return (
    before.parent.schema === after.parent.schema &&
    before.parent.name === after.parent.name &&
    JSON.stringify(before.bound) === JSON.stringify(after.bound)
  );
}

/** One matched foreign-key pair, remembered with both sides for a change entry. */
interface ForeignKeyPair {
  readonly before: ForeignKey;
  readonly after: ForeignKey;
}

/** The map's entries in lexicographic key order, so insertion order can never reach a diff. */
function sortedStorageEntries(
  parameters: Readonly<Record<string, string>> | undefined,
): readonly (readonly [string, string])[] {
  if (parameters === undefined) return [];
  return Object.entries(parameters).sort(([left], [right]) =>
    left < right ? -1 : left > right ? 1 : 0,
  );
}

/** A caller-independent copy of a storage-parameter map in canonical key order. */
function canonicalStorageParameters(
  parameters: Readonly<Record<string, string>> | undefined,
): Readonly<Record<string, string>> {
  return Object.fromEntries(sortedStorageEntries(parameters));
}

/** Whether both sides state the same keys with the same textual values, regardless of order. */
function sameStorageParameters(
  baseline: Readonly<Record<string, string>> | undefined,
  target: Readonly<Record<string, string>> | undefined,
): boolean {
  const before = sortedStorageEntries(baseline);
  const after = sortedStorageEntries(target);
  return (
    before.length === after.length &&
    before.every(([key, value], index) => after[index]?.[0] === key && after[index]?.[1] === value)
  );
}

function diffTable(
  baseline: Table,
  target: Table,
  baselinePrimaryKeys: PrimaryKeyMap,
  targetPrimaryKeys: PrimaryKeyMap,
): TableChange[] {
  const changes = diffColumns(baseline.columns, target.columns);
  const primaryKey = diffPrimaryKey(baseline.primaryKey, target.primaryKey);
  if (primaryKey !== undefined) changes.push(primaryKey);
  changes.push(
    ...diffForeignKeys(
      baseline.foreignKeys,
      target.foreignKeys,
      baselinePrimaryKeys,
      targetPrimaryKeys,
    ),
  );
  changes.push(...diffUniqueConstraints(baseline.uniqueConstraints, target.uniqueConstraints));
  changes.push(...diffCheckConstraints(baseline.checkConstraints, target.checkConstraints));
  changes.push(
    ...diffExclusionConstraints(
      baseline.exclusionConstraints ?? [],
      target.exclusionConstraints ?? [],
    ),
  );
  changes.push(...diffIndexes(baseline.indexes, target.indexes));
  changes.push(...diffPolicies(baseline.policies, target.policies));
  const beforeSecurity = canonicalRowLevelSecurity(baseline.rowLevelSecurity);
  const afterSecurity = canonicalRowLevelSecurity(target.rowLevelSecurity);
  if (
    beforeSecurity?.enabled !== afterSecurity?.enabled ||
    beforeSecurity?.forced !== afterSecurity?.forced
  ) {
    changes.push({
      kind: 'row-level-security-changed',
      ...(beforeSecurity === undefined ? {} : { before: { ...beforeSecurity } }),
      ...(afterSecurity === undefined ? {} : { after: { ...afterSecurity } }),
    });
  }
  if (!sameStorageParameters(baseline.storageParameters, target.storageParameters)) {
    changes.push({
      kind: 'storage-parameters-changed',
      before: canonicalStorageParameters(baseline.storageParameters),
      after: canonicalStorageParameters(target.storageParameters),
    });
  }
  if (baseline.persistence !== target.persistence) {
    changes.push({
      kind: 'persistence-changed',
      ...(baseline.persistence === undefined ? {} : { before: baseline.persistence }),
      ...(target.persistence === undefined ? {} : { after: target.persistence }),
    });
  }
  if (!samePartition(baseline.partition, target.partition)) {
    changes.push({
      kind: 'partition-changed',
      ...(baseline.partition === undefined
        ? {}
        : {
            before: {
              strategy: baseline.partition.strategy,
              key: [...baseline.partition.key],
            },
          }),
      ...(target.partition === undefined
        ? {}
        : { after: { strategy: target.partition.strategy, key: [...target.partition.key] } }),
    });
  }
  // A removal of the baseline membership is always owned by the detach finding, whether the
  // target records a non-transactional form or falls back to a plain detach: reporting the
  // membership removal separately would emit a second detach for the same table.
  const detachOwnsMembership =
    baseline.partitionOf !== undefined && target.partitionOf === undefined;
  if (!detachOwnsMembership && !sameMembership(baseline.partitionOf, target.partitionOf)) {
    changes.push({
      kind: 'partition-membership-changed',
      ...(baseline.partitionOf === undefined
        ? {}
        : {
            before: {
              parent: copyTableIdentity(baseline.partitionOf.parent),
              bound: copyBound(baseline.partitionOf.bound),
            },
          }),
      ...(target.partitionOf === undefined
        ? {}
        : {
            after: {
              parent: copyTableIdentity(target.partitionOf.parent),
              bound: copyBound(target.partitionOf.bound),
            },
          }),
    });
  }
  if (target.partitionDetach !== undefined) {
    changes.push({
      kind: 'partition-detach',
      parent: copyTableIdentity(target.partitionDetach.parent),
      mode: target.partitionDetach.mode,
    });
  } else if (baseline.partitionOf !== undefined && target.partitionOf === undefined) {
    changes.push({
      kind: 'partition-detach',
      parent: copyTableIdentity(baseline.partitionOf.parent),
    });
  }
  for (const form of target.unsupportedForms ?? []) {
    changes.push({ kind: 'unsupported-form', ...copyUnsupportedForm(form) });
  }
  if (baseline.owner !== target.owner) {
    changes.push({
      kind: 'owner-changed',
      ...(baseline.owner === undefined ? {} : { before: baseline.owner }),
      ...(target.owner === undefined ? {} : { after: target.owner }),
    });
  }
  if (!sameGrants(baseline.privileges ?? [], target.privileges ?? [])) {
    changes.push({
      kind: 'privileges-changed',
      ...(baseline.privileges === undefined
        ? {}
        : { before: canonicalGrants(baseline.privileges) }),
      ...(target.privileges === undefined ? {} : { after: canonicalGrants(target.privileges) }),
    });
  }
  return changes;
}

function diffColumns(baseline: readonly Column[], target: readonly Column[]): TableChange[] {
  const changes: TableChange[] = [];
  const baselineColumns = indexColumns(baseline);
  const targetColumns = indexColumns(target);

  for (const column of baseline) {
    if (!targetColumns.has(column.name)) {
      changes.push({ kind: 'column-removed', column: copyColumn(column) });
    }
  }
  for (const column of target) {
    if (!baselineColumns.has(column.name)) {
      changes.push({ kind: 'column-added', column: copyColumn(column) });
    }
  }
  for (const column of target) {
    const before = baselineColumns.get(column.name);
    if (before === undefined) continue;
    const fields = diffColumnFields(before, column);
    const identity = diffIdentity(before, column);
    if (fields.length > 0 || identity !== undefined) {
      const attributes = columnAttributes(before, column);
      changes.push({
        kind: 'column-changed',
        name: column.name,
        fields,
        ...(identity === undefined ? {} : { identity }),
        ...(attributes === undefined ? {} : { attributes }),
      });
    }
  }

  return changes;
}

/**
 * The target-side attribute carrier of a changed column, or `undefined` when the five
 * render-relevant values compare equal. The carrier restates the target's explicit
 * attributes even when only the type differed: the renderer merges a type and collation
 * change into one `TYPE` statement, which resets storage and compression to the type's
 * defaults. A statistics-target change alone also produces a carrier, so the reset can be
 * rendered from the target side; a target that states no target carries none.
 */
function columnAttributes(baseline: Column, target: Column): ColumnAttributes | undefined {
  if (
    baseline.type === target.type &&
    baseline.collation === target.collation &&
    baseline.storage === target.storage &&
    baseline.compression === target.compression &&
    baseline.statisticsTarget === target.statisticsTarget
  ) {
    return undefined;
  }
  return {
    type: target.type,
    ...(target.collation === undefined ? {} : { collation: target.collation }),
    ...(target.storage === undefined ? {} : { storage: target.storage }),
    ...(target.compression === undefined ? {} : { compression: target.compression }),
    ...(target.statisticsTarget === undefined ? {} : { statisticsTarget: target.statisticsTarget }),
  };
}

/** Whether two generation descriptors state the same opaque expression and storage flag. */
function sameGenerated(
  baseline: GeneratedColumn | undefined,
  target: GeneratedColumn | undefined,
): boolean {
  if (baseline === undefined || target === undefined) return baseline === target;
  return baseline.expression === target.expression && baseline.stored === target.stored;
}

/** A caller-independent copy of a generation descriptor. */
function copyGenerated(generated: GeneratedColumn): GeneratedColumn {
  return { expression: generated.expression, stored: generated.stored };
}

function diffColumnFields(baseline: Column, target: Column): ColumnFieldChange[] {
  const fields: ColumnFieldChange[] = [];
  if (baseline.type !== target.type) {
    fields.push({ field: 'type', before: baseline.type, after: target.type });
  }
  if (baseline.notNull !== target.notNull) {
    fields.push({ field: 'notNull', before: baseline.notNull, after: target.notNull });
  }
  if (baseline.notNullName !== target.notNullName) {
    fields.push({
      field: 'notNullName',
      ...(baseline.notNullName === undefined ? {} : { before: baseline.notNullName }),
      ...(target.notNullName === undefined ? {} : { after: target.notNullName }),
    });
  }
  if (baseline.default !== target.default) {
    fields.push({
      field: 'default',
      ...(baseline.default === undefined ? {} : { before: baseline.default }),
      ...(target.default === undefined ? {} : { after: target.default }),
    });
  }
  if (!sameGenerated(baseline.generated, target.generated)) {
    fields.push({
      field: 'generated',
      ...(baseline.generated === undefined ? {} : { before: copyGenerated(baseline.generated) }),
      ...(target.generated === undefined ? {} : { after: copyGenerated(target.generated) }),
    });
  }
  if (baseline.collation !== target.collation) {
    fields.push({
      field: 'collation',
      ...(baseline.collation === undefined ? {} : { before: baseline.collation }),
      ...(target.collation === undefined ? {} : { after: target.collation }),
    });
  }
  if (baseline.storage !== target.storage) {
    fields.push({
      field: 'storage',
      ...(baseline.storage === undefined ? {} : { before: baseline.storage }),
      ...(target.storage === undefined ? {} : { after: target.storage }),
    });
  }
  if (baseline.compression !== target.compression) {
    fields.push({
      field: 'compression',
      ...(baseline.compression === undefined ? {} : { before: baseline.compression }),
      ...(target.compression === undefined ? {} : { after: target.compression }),
    });
  }
  if (baseline.statisticsTarget !== target.statisticsTarget) {
    fields.push({
      field: 'statisticsTarget',
      ...(baseline.statisticsTarget === undefined ? {} : { before: baseline.statisticsTarget }),
      ...(target.statisticsTarget === undefined ? {} : { after: target.statisticsTarget }),
    });
  }
  return fields;
}

/**
 * The identity difference of a pair of columns, or `undefined` when the identities compare
 * equal. The sequence name compares only when both sides state one: a stated mismatch is a
 * recreation, and a name absent on either side is a don't-care.
 */
function diffIdentity(baseline: Column, target: Column): IdentityChange | undefined {
  const before = baseline.identity;
  const after = target.identity;
  if (before === undefined) {
    return after === undefined ? undefined : { kind: 'added', identity: copyIdentity(after) };
  }
  if (after === undefined) {
    return { kind: 'removed', identity: copyIdentity(before) };
  }
  if (!sameIdentityName(before.sequenceName, after.sequenceName)) {
    return { kind: 'recreated', identity: copyIdentity(after) };
  }
  const fields = diffIdentityFields(baseline.type, target.type, before, after);
  return fields.length === 0 ? undefined : { kind: 'changed', fields };
}

/**
 * The differing options of two identities, in the fixed order `generated`, `increment`,
 * `minValue`, `maxValue`, `start`, `cache`, `cycle`. When the column's type change crosses
 * canonical integer types, the bounds compare against the ones the engine's `AS` conversion
 * would leave, and a rewritten bound is flagged `converted`.
 */
function diffIdentityFields(
  baselineType: string,
  targetType: string,
  baseline: Identity,
  target: Identity,
): IdentityFieldChange[] {
  const fields: IdentityFieldChange[] = [];
  if (baseline.generated !== target.generated) {
    fields.push({ field: 'generated', before: baseline.generated, after: target.generated });
  }
  if (baseline.increment !== target.increment) {
    fields.push({ field: 'increment', before: baseline.increment, after: target.increment });
  }
  const baselineIntType = canonicalIntType(baselineType);
  const targetIntType = canonicalIntType(targetType);
  const converted =
    baselineIntType !== undefined &&
    targetIntType !== undefined &&
    baselineIntType !== targetIntType
      ? sequenceTypeChange(baselineIntType, baseline.minValue, baseline.maxValue, targetIntType)
      : {
          minValue: baseline.minValue,
          maxValue: baseline.maxValue,
          resetMin: false,
          resetMax: false,
        };
  if (converted.minValue !== target.minValue) {
    fields.push({
      field: 'minValue',
      before: converted.minValue,
      after: target.minValue,
      ...(converted.resetMin ? { converted: true } : {}),
    });
  }
  if (converted.maxValue !== target.maxValue) {
    fields.push({
      field: 'maxValue',
      before: converted.maxValue,
      after: target.maxValue,
      ...(converted.resetMax ? { converted: true } : {}),
    });
  }
  if (baseline.start !== target.start) {
    fields.push({ field: 'start', before: baseline.start, after: target.start });
  }
  if (baseline.cache !== target.cache) {
    fields.push({ field: 'cache', before: baseline.cache, after: target.cache });
  }
  if (baseline.cycle !== target.cycle) {
    fields.push({ field: 'cycle', before: baseline.cycle, after: target.cycle });
  }
  return fields;
}

/**
 * Whether two optional identity sequence names state the same name. A side that states none
 * is a don't-care: only two stated names can differ.
 */
function sameIdentityName(
  left: SequenceIdentity | undefined,
  right: SequenceIdentity | undefined,
): boolean {
  if (left === undefined || right === undefined) return true;
  return left.schema === right.schema && left.name === right.name;
}

/**
 * A copy of `identity`, independent of the caller's model. The descriptor is never mutated,
 * so only the optional nested sequence name needs its own copy.
 */
function copyIdentity(identity: Identity): Identity {
  return {
    ...identity,
    ...(identity.sequenceName === undefined ? {} : { sequenceName: { ...identity.sequenceName } }),
  };
}

function diffPrimaryKey(
  baseline: PrimaryKey | undefined,
  target: PrimaryKey | undefined,
): TableChange | undefined {
  if (baseline === undefined) {
    return target === undefined
      ? undefined
      : { kind: 'primary-key-added', primaryKey: copyPrimaryKey(target) };
  }
  if (target === undefined) {
    return { kind: 'primary-key-removed', primaryKey: copyPrimaryKey(baseline) };
  }
  if (
    baseline.name === target.name &&
    sameStrings(baseline.columns, target.columns) &&
    baseline.deferrable === target.deferrable &&
    baseline.initiallyDeferred === target.initiallyDeferred
  ) {
    return undefined;
  }
  return {
    kind: 'primary-key-changed',
    before: copyPrimaryKey(baseline),
    after: copyPrimaryKey(target),
  };
}

function diffForeignKeys(
  baseline: readonly ForeignKey[],
  target: readonly ForeignKey[],
  baselinePrimaryKeys: PrimaryKeyMap,
  targetPrimaryKeys: PrimaryKeyMap,
): TableChange[] {
  const baselineGroups = groupForeignKeys(baseline);
  const targetGroups = groupForeignKeys(target);

  const removed: ForeignKey[] = [];
  const added: ForeignKey[] = [];
  const changed: ForeignKeyPair[] = [];

  const identities = new Set([...baselineGroups.keys(), ...targetGroups.keys()]);
  for (const identity of identities) {
    const remainingBaseline = [...(baselineGroups.get(identity) ?? [])];
    const remainingTarget: ForeignKey[] = [];

    // Structurally identical foreign keys cancel; only the rest is paired by order.
    for (const after of targetGroups.get(identity) ?? []) {
      const match = remainingBaseline.findIndex((before) =>
        foreignKeysEqual(before, after, baselinePrimaryKeys, targetPrimaryKeys),
      );
      if (match === -1) remainingTarget.push(after);
      else remainingBaseline.splice(match, 1);
    }

    // What remains pairs positionally, ordered so the caller's array order never decides.
    remainingBaseline.sort(compareForeignKeyPairing);
    remainingTarget.sort(compareForeignKeyPairing);
    const paired = Math.min(remainingBaseline.length, remainingTarget.length);
    for (let index = 0; index < paired; index += 1) {
      changed.push({ before: remainingBaseline[index]!, after: remainingTarget[index]! });
    }
    removed.push(...remainingBaseline.slice(paired));
    added.push(...remainingTarget.slice(paired));
  }

  removed.sort(compareForeignKeys);
  added.sort(compareForeignKeys);
  changed.sort(compareForeignKeyChanges);

  return [
    ...removed.map((foreignKey): TableChange => ({
      kind: 'foreign-key-removed',
      foreignKey: copyForeignKey(foreignKey),
    })),
    ...added.map((foreignKey): TableChange => ({
      kind: 'foreign-key-added',
      foreignKey: copyForeignKey(foreignKey),
    })),
    ...changed.map((pair): TableChange => ({
      kind: 'foreign-key-changed',
      before: copyForeignKey(pair.before),
      after: copyForeignKey(pair.after),
    })),
  ];
}

/** One matched unique-constraint pair, remembered with both sides for a change entry. */
interface UniqueConstraintPair {
  readonly before: UniqueConstraint;
  readonly after: UniqueConstraint;
}

/** One matched check-constraint pair, remembered with both sides for a change entry. */
interface CheckConstraintPair {
  readonly before: CheckConstraint;
  readonly after: CheckConstraint;
}

/** One matched index pair, remembered with both sides for a change entry. */
interface IndexPair {
  readonly before: Index;
  readonly after: Index;
}

/**
 * Unique constraints pair like foreign keys: identity is the ordered column list, structurally
 * identical constraints cancel, the rest pairs positionally in name order, and different
 * identities are removals and additions. Emitted removals, additions, and changed pairs are
 * each in deterministic order.
 */
function diffUniqueConstraints(
  baseline: readonly UniqueConstraint[],
  target: readonly UniqueConstraint[],
): TableChange[] {
  const baselineGroups = groupUniqueConstraints(baseline);
  const targetGroups = groupUniqueConstraints(target);

  const removed: UniqueConstraint[] = [];
  const added: UniqueConstraint[] = [];
  const changed: UniqueConstraintPair[] = [];

  const identities = new Set([...baselineGroups.keys(), ...targetGroups.keys()]);
  for (const identity of identities) {
    const remainingBaseline = [...(baselineGroups.get(identity) ?? [])];
    const remainingTarget: UniqueConstraint[] = [];

    // Structurally identical constraints cancel; only the rest is paired by order.
    for (const after of targetGroups.get(identity) ?? []) {
      const match = remainingBaseline.findIndex((before) => uniqueConstraintsEqual(before, after));
      if (match === -1) remainingTarget.push(after);
      else remainingBaseline.splice(match, 1);
    }

    // What remains pairs positionally, ordered so the caller's array order never decides.
    remainingBaseline.sort(compareUniqueConstraintPairing);
    remainingTarget.sort(compareUniqueConstraintPairing);
    const paired = Math.min(remainingBaseline.length, remainingTarget.length);
    for (let index = 0; index < paired; index += 1) {
      changed.push({ before: remainingBaseline[index]!, after: remainingTarget[index]! });
    }
    removed.push(...remainingBaseline.slice(paired));
    added.push(...remainingTarget.slice(paired));
  }

  removed.sort(compareUniqueConstraints);
  added.sort(compareUniqueConstraints);
  changed.sort(compareUniqueConstraintChanges);

  return [
    ...removed.map((uniqueConstraint): TableChange => ({
      kind: 'unique-constraint-removed',
      uniqueConstraint: copyUniqueConstraint(uniqueConstraint),
    })),
    ...added.map((uniqueConstraint): TableChange => ({
      kind: 'unique-constraint-added',
      uniqueConstraint: copyUniqueConstraint(uniqueConstraint),
    })),
    ...changed.map((pair): TableChange => ({
      kind: 'unique-constraint-changed',
      before: copyUniqueConstraint(pair.before),
      after: copyUniqueConstraint(pair.after),
    })),
  ];
}

/**
 * Check constraints pair like unique constraints with the normalized expression as identity:
 * structurally identical constraints cancel, the rest pairs positionally in name order, and
 * different expressions are removals and additions.
 */
function diffCheckConstraints(
  baseline: readonly CheckConstraint[],
  target: readonly CheckConstraint[],
): TableChange[] {
  const baselineGroups = groupCheckConstraints(baseline);
  const targetGroups = groupCheckConstraints(target);

  const removed: CheckConstraint[] = [];
  const added: CheckConstraint[] = [];
  const changed: CheckConstraintPair[] = [];

  const identities = new Set([...baselineGroups.keys(), ...targetGroups.keys()]);
  for (const identity of identities) {
    const remainingBaseline = [...(baselineGroups.get(identity) ?? [])];
    const remainingTarget: CheckConstraint[] = [];

    // Structurally identical constraints cancel; only the rest is paired by order.
    for (const after of targetGroups.get(identity) ?? []) {
      const match = remainingBaseline.findIndex((before) => checkConstraintsEqual(before, after));
      if (match === -1) remainingTarget.push(after);
      else remainingBaseline.splice(match, 1);
    }

    // What remains pairs positionally, ordered so the caller's array order never decides.
    remainingBaseline.sort(compareCheckConstraintPairing);
    remainingTarget.sort(compareCheckConstraintPairing);
    const paired = Math.min(remainingBaseline.length, remainingTarget.length);
    for (let index = 0; index < paired; index += 1) {
      changed.push({ before: remainingBaseline[index]!, after: remainingTarget[index]! });
    }
    removed.push(...remainingBaseline.slice(paired));
    added.push(...remainingTarget.slice(paired));
  }

  removed.sort(compareCheckConstraints);
  added.sort(compareCheckConstraints);
  changed.sort(compareCheckConstraintChanges);

  return [
    ...removed.map((checkConstraint): TableChange => ({
      kind: 'check-constraint-removed',
      checkConstraint: copyCheckConstraint(checkConstraint),
    })),
    ...added.map((checkConstraint): TableChange => ({
      kind: 'check-constraint-added',
      checkConstraint: copyCheckConstraint(checkConstraint),
    })),
    ...changed.map((pair): TableChange => ({
      kind: 'check-constraint-changed',
      before: copyCheckConstraint(pair.before),
      after: copyCheckConstraint(pair.after),
    })),
  ];
}

/** One matched exclusion-constraint pair, remembered with both sides for a change entry. */
interface ExclusionConstraintPair {
  readonly before: ExclusionConstraint;
  readonly after: ExclusionConstraint;
}

/**
 * Exclusion constraints pair like check constraints, with the canonical element text as
 * identity and `name` as an attribute: identical constraints cancel, the rest pairs
 * positionally in name order, and a different element text is a removal and an addition.
 */
function diffExclusionConstraints(
  baseline: readonly ExclusionConstraint[],
  target: readonly ExclusionConstraint[],
): TableChange[] {
  const baselineGroups = groupExclusionConstraints(baseline);
  const targetGroups = groupExclusionConstraints(target);

  const removed: ExclusionConstraint[] = [];
  const added: ExclusionConstraint[] = [];
  const changed: ExclusionConstraintPair[] = [];

  const identities = new Set([...baselineGroups.keys(), ...targetGroups.keys()]);
  for (const identity of identities) {
    const remainingBaseline = [...(baselineGroups.get(identity) ?? [])];
    const remainingTarget: ExclusionConstraint[] = [];

    for (const after of targetGroups.get(identity) ?? []) {
      const match = remainingBaseline.findIndex((before) =>
        exclusionConstraintsEqual(before, after),
      );
      if (match === -1) remainingTarget.push(after);
      else remainingBaseline.splice(match, 1);
    }

    remainingBaseline.sort(compareExclusionConstraintPairing);
    remainingTarget.sort(compareExclusionConstraintPairing);
    const paired = Math.min(remainingBaseline.length, remainingTarget.length);
    for (let index = 0; index < paired; index += 1) {
      changed.push({ before: remainingBaseline[index]!, after: remainingTarget[index]! });
    }
    removed.push(...remainingBaseline.slice(paired));
    added.push(...remainingTarget.slice(paired));
  }

  removed.sort(compareExclusionConstraints);
  added.sort(compareExclusionConstraints);
  changed.sort(compareExclusionConstraintChanges);

  return [
    ...removed.map((exclusionConstraint): TableChange => ({
      kind: 'exclusion-constraint-removed',
      exclusionConstraint: copyExclusionConstraint(exclusionConstraint),
    })),
    ...added.map((exclusionConstraint): TableChange => ({
      kind: 'exclusion-constraint-added',
      exclusionConstraint: copyExclusionConstraint(exclusionConstraint),
    })),
    ...changed.map((pair): TableChange => ({
      kind: 'exclusion-constraint-changed',
      before: copyExclusionConstraint(pair.before),
      after: copyExclusionConstraint(pair.after),
    })),
  ];
}

/**
 * Indexes pair like tables and sequences: a named index's identity is its name, so a rename is
 * a removal and an addition, and two indexes with the same name differ by `unique` or
 * `columns`; every unnamed index groups by absence and pairs by structure (`unique`, then
 * columns). `concurrently` is apply metadata and never makes a difference.
 */
interface IndexPairs {
  readonly removed: readonly Index[];
  readonly added: readonly Index[];
  readonly changed: readonly IndexPair[];
}

/** The canonical pairing of two index arrays, shared by table and materialized-view owners. */
function pairIndexes(baseline: readonly Index[], target: readonly Index[]): IndexPairs {
  const baselineGroups = groupIndexes(baseline);
  const targetGroups = groupIndexes(target);

  const removed: Index[] = [];
  const added: Index[] = [];
  const changed: IndexPair[] = [];

  const identities = new Set([...baselineGroups.keys(), ...targetGroups.keys()]);
  for (const identity of identities) {
    const remainingBaseline = [...(baselineGroups.get(identity) ?? [])];
    const remainingTarget: Index[] = [];

    // Structurally identical indexes cancel; only the rest is paired by order.
    for (const after of targetGroups.get(identity) ?? []) {
      const match = remainingBaseline.findIndex((before) => indexesEqual(before, after));
      if (match === -1) remainingTarget.push(after);
      else remainingBaseline.splice(match, 1);
    }

    // What remains pairs positionally, ordered so the caller's array order never decides.
    remainingBaseline.sort(compareIndexPairing);
    remainingTarget.sort(compareIndexPairing);
    const paired = Math.min(remainingBaseline.length, remainingTarget.length);
    for (let index = 0; index < paired; index += 1) {
      changed.push({ before: remainingBaseline[index]!, after: remainingTarget[index]! });
    }
    removed.push(...remainingBaseline.slice(paired));
    added.push(...remainingTarget.slice(paired));
  }

  removed.sort(compareIndexes);
  added.sort(compareIndexes);
  changed.sort(compareIndexChanges);
  return { removed, added, changed };
}

function diffIndexes(baseline: readonly Index[], target: readonly Index[]): TableChange[] {
  const { removed, added, changed } = pairIndexes(baseline, target);
  return [
    ...removed.map((index): TableChange => ({
      kind: 'index-removed',
      index: copyIndex(index),
    })),
    ...added.map((index): TableChange => ({
      kind: 'index-added',
      index: copyIndex(index),
    })),
    ...changed.map((pair): TableChange => ({
      kind: 'index-changed',
      before: copyIndex(pair.before),
      after: copyIndex(pair.after),
    })),
  ];
}

/** An independent copy of a policy, with its own role array. */
function copyPolicy(policy: Policy): Policy {
  return { ...policy, roles: [...policy.roles] };
}

/** Whether two canonical policies carry the same declarations. */
function samePolicy(left: Policy, right: Policy): boolean {
  return (
    left.name === right.name &&
    left.command === right.command &&
    left.permissive === right.permissive &&
    left.using === right.using &&
    left.withCheck === right.withCheck &&
    left.roles.length === right.roles.length &&
    left.roles.every((role, index) => role === right.roles[index])
  );
}

/** Whether every modeled clause in `policy` is legal for its command under `ALTER POLICY`. */
function hasLegalPolicyClauses(policy: Policy): boolean {
  if (policy.command === 'insert' && policy.using !== undefined) return false;
  if (
    (policy.command === 'select' || policy.command === 'delete') &&
    policy.withCheck !== undefined
  ) {
    return false;
  }
  return true;
}

/**
 * Whether a matched policy pair can be authored in place rather than dropped and recreated.
 * Structural eligibility only: identity, command and permissive are preserved, no clause stated in
 * `before` is missing in `after`, and every clause emitted from `after` is legal for its command.
 */
export function canAlterPolicyInPlace(before: Policy, after: Policy): boolean {
  return (
    before.name === after.name &&
    before.command === after.command &&
    before.permissive === after.permissive &&
    !(before.using !== undefined && after.using === undefined) &&
    !(before.withCheck !== undefined && after.withCheck === undefined) &&
    hasLegalPolicyClauses(after)
  );
}

/**
 * Policy changes for two tables, in name order across both sides. Identity is the name within
 * the table: a rename reads as a removal beside an addition, and a matched pair whose opaque
 * text or declarations differ reads as a change with both halves.
 */
function diffPolicies(baseline: readonly Policy[], target: readonly Policy[]): TableChange[] {
  const before = new Map(canonicalPolicies(baseline).map((policy) => [policy.name, policy]));
  const after = new Map(canonicalPolicies(target).map((policy) => [policy.name, policy]));
  const names = [...new Set([...before.keys(), ...after.keys()])].sort();
  const changes: TableChange[] = [];
  for (const name of names) {
    const earlier = before.get(name);
    const later = after.get(name);
    if (earlier === undefined && later !== undefined) {
      changes.push({ kind: 'policy-added', policy: copyPolicy(later) });
    } else if (earlier !== undefined && later === undefined) {
      changes.push({ kind: 'policy-removed', policy: copyPolicy(earlier) });
    } else if (earlier !== undefined && later !== undefined && !samePolicy(earlier, later)) {
      const inPlace = canAlterPolicyInPlace(earlier, later);
      changes.push({
        kind: 'policy-changed',
        before: copyPolicy(earlier),
        after: copyPolicy(later),
        ...(inPlace ? { inPlace: true as const } : {}),
      });
    }
  }
  return changes;
}

/** A fresh owner payload for every index change, so no two changes share a mutable object. */
function viewIndexOwner(view: View): IndexOwner {
  return { kind: 'materialized-view', view: { schema: view.schema, name: view.name } };
}

/**
 * The index group of a view both sides hold, in the shared index pairing order. An added or
 * removed view contributes no group: its create or drop carries the whole view, and the plan
 * decomposes that payload into index steps. A view the plan recreates still reports its index
 * changes here; the plan suppresses them for that identity and emits the target's indexes
 * after the recreate instead.
 */
function diffViewIndexes(before: View, after: View): readonly Change[] {
  const { removed, added, changed } = pairIndexes(before.indexes ?? [], after.indexes ?? []);
  return [
    ...removed.map((index): Change => ({
      kind: 'view-index-removed',
      owner: viewIndexOwner(before),
      index: copyIndex(index),
    })),
    ...added.map((index): Change => ({
      kind: 'view-index-added',
      owner: viewIndexOwner(after),
      index: copyIndex(index),
    })),
    ...changed.map((pair): Change => ({
      kind: 'view-index-changed',
      owner: viewIndexOwner(after),
      before: copyIndex(pair.before),
      after: copyIndex(pair.after),
    })),
  ];
}

/** View index changes, in view identity order, for the views both models hold. */
function diffViewIndexesFor(baseline: Model, target: Model): readonly Change[] {
  const baselineViews = [...baseline.views].sort(compareViews);
  const targetViews = [...target.views].sort(compareViews);
  const changes: Change[] = [];
  let baselineIndex = 0;
  let targetIndex = 0;

  while (baselineIndex < baselineViews.length && targetIndex < targetViews.length) {
    const before = baselineViews[baselineIndex]!;
    const after = targetViews[targetIndex]!;
    const comparison = compareViews(before, after);
    if (comparison < 0) baselineIndex += 1;
    else if (comparison > 0) targetIndex += 1;
    else {
      changes.push(...diffViewIndexes(before, after));
      baselineIndex += 1;
      targetIndex += 1;
    }
  }
  return changes;
}

function indexColumns(columns: readonly Column[]): Map<string, Column> {
  const index = new Map<string, Column>();
  for (const column of columns) index.set(column.name, column);
  return index;
}

function groupForeignKeys(foreignKeys: readonly ForeignKey[]): Map<string, ForeignKey[]> {
  const groups = new Map<string, ForeignKey[]>();
  for (const foreignKey of [...foreignKeys].sort(compareForeignKeys)) {
    const identity = foreignKeyIdentity(foreignKey);
    const group = groups.get(identity);
    if (group === undefined) groups.set(identity, [foreignKey]);
    else group.push(foreignKey);
  }
  return groups;
}

/**
 * The matching key of a foreign key: its referencing columns and referenced table. JSON
 * encoding keeps names — which may contain any character — unambiguous across the parts.
 */
function foreignKeyIdentity(foreignKey: ForeignKey): string {
  return JSON.stringify([
    foreignKey.columns,
    foreignKey.referencedTable.schema,
    foreignKey.referencedTable.name,
  ]);
}

/**
 * Whether two foreign keys are equivalent. Every field other than `referencedColumns` — name,
 * referencing columns, referenced table, referential actions, enforcement, deferrability — stays
 * a conjunct; the referenced columns compare per `sameReferencedColumns`.
 */
function foreignKeysEqual(
  left: ForeignKey,
  right: ForeignKey,
  leftPrimaryKeys: PrimaryKeyMap,
  rightPrimaryKeys: PrimaryKeyMap,
): boolean {
  return (
    left.name === right.name &&
    sameStrings(left.columns, right.columns) &&
    left.referencedTable.schema === right.referencedTable.schema &&
    left.referencedTable.name === right.referencedTable.name &&
    sameReferencedColumns(left, right, leftPrimaryKeys, rightPrimaryKeys) &&
    left.onUpdate === right.onUpdate &&
    left.onDelete === right.onDelete &&
    left.enforcement === right.enforcement &&
    left.deferrable === right.deferrable &&
    left.initiallyDeferred === right.initiallyDeferred
  );
}

/**
 * Whether two foreign keys' referenced columns are equivalent. Both sides empty is equal
 * regardless of any primary key — the dependent-foreign-key synthesis owns primary-key moves. One
 * side empty is equal to an explicit list exactly when that list equals the empty side's own
 * model's referenced-table primary key, in primary-key order; an absent referenced table or a
 * table without a primary key leaves the two unequal. Two explicit lists compare element-wise.
 * The resolved columns never enter a payload: the equivalence is comparison-only.
 */
function sameReferencedColumns(
  left: ForeignKey,
  right: ForeignKey,
  leftPrimaryKeys: PrimaryKeyMap,
  rightPrimaryKeys: PrimaryKeyMap,
): boolean {
  if (left.referencedColumns.length === 0 && right.referencedColumns.length === 0) return true;
  if (left.referencedColumns.length === 0) {
    const resolved = leftPrimaryKeys.get(tableKey(left.referencedTable));
    return resolved !== undefined && sameStrings(resolved, right.referencedColumns);
  }
  if (right.referencedColumns.length === 0) {
    const resolved = rightPrimaryKeys.get(tableKey(right.referencedTable));
    return resolved !== undefined && sameStrings(resolved, left.referencedColumns);
  }
  return sameStrings(left.referencedColumns, right.referencedColumns);
}

function groupUniqueConstraints(
  uniqueConstraints: readonly UniqueConstraint[],
): Map<string, UniqueConstraint[]> {
  const groups = new Map<string, UniqueConstraint[]>();
  for (const uniqueConstraint of [...uniqueConstraints].sort(compareUniqueConstraints)) {
    const identity = uniqueConstraintIdentity(uniqueConstraint);
    const group = groups.get(identity);
    if (group === undefined) groups.set(identity, [uniqueConstraint]);
    else group.push(uniqueConstraint);
  }
  return groups;
}

/** The matching key of a unique constraint: its ordered column list. */
function uniqueConstraintIdentity(uniqueConstraint: UniqueConstraint): string {
  return JSON.stringify(uniqueConstraint.columns);
}

function uniqueConstraintsEqual(left: UniqueConstraint, right: UniqueConstraint): boolean {
  return (
    left.name === right.name &&
    sameStrings(left.columns, right.columns) &&
    left.deferrable === right.deferrable &&
    left.initiallyDeferred === right.initiallyDeferred
  );
}

function groupCheckConstraints(
  checkConstraints: readonly CheckConstraint[],
): Map<string, CheckConstraint[]> {
  const groups = new Map<string, CheckConstraint[]>();
  for (const checkConstraint of [...checkConstraints].sort(compareCheckConstraints)) {
    const identity = checkConstraintIdentity(checkConstraint);
    const group = groups.get(identity);
    if (group === undefined) groups.set(identity, [checkConstraint]);
    else group.push(checkConstraint);
  }
  return groups;
}

/** The matching key of a check constraint: its normalized expression. */
function checkConstraintIdentity(checkConstraint: CheckConstraint): string {
  return JSON.stringify(checkConstraint.expression);
}

function checkConstraintsEqual(left: CheckConstraint, right: CheckConstraint): boolean {
  return (
    left.name === right.name &&
    left.expression === right.expression &&
    left.enforcement === right.enforcement
  );
}

function groupExclusionConstraints(
  exclusionConstraints: readonly ExclusionConstraint[],
): Map<string, ExclusionConstraint[]> {
  const groups = new Map<string, ExclusionConstraint[]>();
  for (const exclusionConstraint of [...exclusionConstraints].sort(compareExclusionConstraints)) {
    const identity = exclusionConstraintIdentity(exclusionConstraint);
    const group = groups.get(identity);
    if (group === undefined) groups.set(identity, [exclusionConstraint]);
    else group.push(exclusionConstraint);
  }
  return groups;
}

/** The matching key of an exclusion constraint: its canonical element text. */
function exclusionConstraintIdentity(exclusionConstraint: ExclusionConstraint): string {
  return JSON.stringify(exclusionConstraint.elements);
}

/** Equality over every field; `name` is an attribute, never identity. */
function exclusionConstraintsEqual(left: ExclusionConstraint, right: ExclusionConstraint): boolean {
  return (
    left.name === right.name &&
    left.elements === right.elements &&
    left.accessMethod === right.accessMethod &&
    left.where === right.where &&
    left.deferrable === right.deferrable &&
    left.initiallyDeferred === right.initiallyDeferred
  );
}

function groupIndexes(indexes: readonly Index[]): Map<string, Index[]> {
  const groups = new Map<string, Index[]>();
  for (const index of [...indexes].sort(compareIndexes)) {
    const identity = indexIdentity(index);
    const group = groups.get(identity);
    if (group === undefined) groups.set(identity, [index]);
    else group.push(index);
  }
  return groups;
}

/**
 * The matching key of an index: its name, with absence distinct from the empty string. JSON
 * encodes the optional name so the two never collapse; every unnamed index shares the absent
 * key, and the positional pairing then separates them by structure.
 */
function indexIdentity(index: Index): string {
  return JSON.stringify([index.name]);
}

/** Whether two indexes are structurally equal; `concurrently` is apply metadata and excluded. */
function indexesEqual(left: Index, right: Index): boolean {
  return (
    left.name === right.name &&
    left.unique === right.unique &&
    sameIndexElements(left.columns, right.columns) &&
    sameOptionalStringArrays(left.include, right.include) &&
    left.where === right.where
  );
}

/** Whether two optional string arrays carry the same list, absence distinct from presence. */
function sameOptionalStringArrays(
  left: readonly string[] | undefined,
  right: readonly string[] | undefined,
): boolean {
  if (left === undefined || right === undefined) return left === right;
  return sameStrings(left, right);
}

function sameStrings(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((value, index) => value === right[index]);
}

/** Whether two optional string lists are both absent, or both present and element-wise equal. */
function sameOptionalStrings(
  left: readonly string[] | undefined,
  right: readonly string[] | undefined,
): boolean {
  if (left === undefined || right === undefined) return left === right;
  return sameStrings(left, right);
}

function compareTables(left: TableIdentity, right: TableIdentity): number {
  return compareStrings(left.schema, right.schema) || compareStrings(left.name, right.name);
}

function compareSequences(left: SequenceIdentity, right: SequenceIdentity): number {
  return compareStrings(left.schema, right.schema) || compareStrings(left.name, right.name);
}

function compareViews(left: ViewIdentity, right: ViewIdentity): number {
  return compareStrings(left.schema, right.schema) || compareStrings(left.name, right.name);
}

function compareExtensions(left: ExtensionIdentity, right: ExtensionIdentity): number {
  return compareStrings(left.name, right.name);
}

function compareForeignKeys(left: ForeignKey, right: ForeignKey): number {
  return (
    compareStringArrays(left.columns, right.columns) ||
    compareStrings(left.referencedTable.schema, right.referencedTable.schema) ||
    compareStrings(left.referencedTable.name, right.referencedTable.name) ||
    compareOptionalStrings(left.name, right.name)
  );
}

/**
 * The canonical order of a copied `foreignKeys` array: the model's foreign-key order, ties on
 * it — foreign keys differing only in referenced columns or actions — broken by the
 * duplicate-pairing order. Both comparators are shared with the rest of the module.
 */
function compareForeignKeysCanonically(left: ForeignKey, right: ForeignKey): number {
  return compareForeignKeys(left, right) || compareForeignKeyPairing(left, right);
}

/**
 * The pairing order for unmatched duplicates: referenced columns element-wise, then `name`,
 * `onUpdate`, and `onDelete`, each ordered by presence — absent first — and then by value.
 * Structurally identical foreign keys have already cancelled, so this full chain decides
 * which remaining baseline foreign key pairs with which remaining target foreign key.
 */
function compareForeignKeyPairing(left: ForeignKey, right: ForeignKey): number {
  return (
    compareStringArrays(left.referencedColumns, right.referencedColumns) ||
    compareOptionalStrings(left.name, right.name) ||
    compareOptionalStrings(left.onUpdate, right.onUpdate) ||
    compareOptionalStrings(left.onDelete, right.onDelete)
  );
}

/**
 * Orders changed pairs by their baseline foreign key in the model's foreign-key order, then
 * by their target foreign key the same way, so each pair has one deterministic position even
 * when its two sides would order differently.
 */
function compareForeignKeyChanges(left: ForeignKeyPair, right: ForeignKeyPair): number {
  return (
    compareForeignKeys(left.before, right.before) || compareForeignKeys(left.after, right.after)
  );
}

function compareUniqueConstraints(left: UniqueConstraint, right: UniqueConstraint): number {
  return (
    compareStringArrays(left.columns, right.columns) ||
    compareOptionalStrings(left.name, right.name)
  );
}

function compareCheckConstraints(left: CheckConstraint, right: CheckConstraint): number {
  return (
    compareStrings(left.expression, right.expression) ||
    compareOptionalStrings(left.name, right.name)
  );
}

function compareExclusionConstraints(
  left: ExclusionConstraint,
  right: ExclusionConstraint,
): number {
  return (
    compareStrings(left.elements, right.elements) ||
    compareOptionalStrings(left.name, right.name) ||
    compareOptionalStrings(left.accessMethod, right.accessMethod) ||
    compareOptionalStrings(left.where, right.where)
  );
}

function compareExclusionConstraintsCanonically(
  left: ExclusionConstraint,
  right: ExclusionConstraint,
): number {
  return compareExclusionConstraints(left, right) || compareExclusionConstraintPairing(left, right);
}

function compareExclusionConstraintPairing(
  left: ExclusionConstraint,
  right: ExclusionConstraint,
): number {
  return (
    compareOptionalStrings(left.name, right.name) ||
    compareOptionalStrings(left.accessMethod, right.accessMethod) ||
    compareOptionalStrings(left.where, right.where) ||
    (left.deferrable === right.deferrable ? 0 : left.deferrable ? 1 : -1) ||
    (left.initiallyDeferred === right.initiallyDeferred ? 0 : left.initiallyDeferred ? 1 : -1)
  );
}

function compareExclusionConstraintChanges(
  left: ExclusionConstraintPair,
  right: ExclusionConstraintPair,
): number {
  return (
    compareExclusionConstraints(left.before, right.before) ||
    compareExclusionConstraints(left.after, right.after)
  );
}

function compareIndexes(left: Index, right: Index): number {
  return (
    compareOptionalStrings(left.name, right.name) ||
    (left.unique === right.unique ? 0 : left.unique ? 1 : -1) ||
    compareIndexElements(left.columns, right.columns) ||
    compareOptionalStringArrays(left.include, right.include) ||
    compareOptionalStrings(left.where, right.where)
  );
}

/**
 * The canonical order of a copied `uniqueConstraints` array: the model's unique-constraint
 * order, ties on it broken by the duplicate-pairing order.
 */
function compareUniqueConstraintsCanonically(
  left: UniqueConstraint,
  right: UniqueConstraint,
): number {
  return compareUniqueConstraints(left, right) || compareUniqueConstraintPairing(left, right);
}

/**
 * The canonical order of a copied `checkConstraints` array: the model's check-constraint order,
 * ties on it broken by the duplicate-pairing order.
 */
function compareCheckConstraintsCanonically(left: CheckConstraint, right: CheckConstraint): number {
  return compareCheckConstraints(left, right) || compareCheckConstraintPairing(left, right);
}

/**
 * The canonical order of a copied `indexes` array: the model's index order, ties on it broken
 * by the duplicate-pairing order.
 */
function compareIndexesCanonically(left: Index, right: Index): number {
  return compareIndexes(left, right) || compareIndexPairing(left, right);
}

/**
 * The pairing order for unmatched duplicates. Structurally identical entries have already
 * cancelled, so this decides which remaining baseline entry pairs with which remaining target
 * entry: unique constraints and check constraints by name — ordered by presence, absent first,
 * then by value — and indexes by `unique`, then columns, since grouping already made their
 * names equal.
 */
function compareUniqueConstraintPairing(left: UniqueConstraint, right: UniqueConstraint): number {
  return compareOptionalStrings(left.name, right.name);
}

function compareCheckConstraintPairing(left: CheckConstraint, right: CheckConstraint): number {
  return compareOptionalStrings(left.name, right.name);
}

function compareIndexPairing(left: Index, right: Index): number {
  return (
    (left.unique === right.unique ? 0 : left.unique ? 1 : -1) ||
    compareIndexElements(left.columns, right.columns) ||
    compareOptionalStringArrays(left.include, right.include) ||
    compareOptionalStrings(left.where, right.where)
  );
}

/**
 * Orders changed pairs by their baseline member in the model's order, then by their target
 * member the same way, so each pair has one deterministic position even when its two sides
 * would order differently.
 */
function compareUniqueConstraintChanges(
  left: UniqueConstraintPair,
  right: UniqueConstraintPair,
): number {
  return (
    compareUniqueConstraints(left.before, right.before) ||
    compareUniqueConstraints(left.after, right.after)
  );
}

function compareCheckConstraintChanges(
  left: CheckConstraintPair,
  right: CheckConstraintPair,
): number {
  return (
    compareCheckConstraints(left.before, right.before) ||
    compareCheckConstraints(left.after, right.after)
  );
}

function compareIndexChanges(left: IndexPair, right: IndexPair): number {
  return compareIndexes(left.before, right.before) || compareIndexes(left.after, right.after);
}

function compareStrings(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

/**
 * Orders optional strings by presence first — absent before present — then by value, so
 * `undefined` sorts before every string, including `''`.
 */
function compareOptionalStrings(left: string | undefined, right: string | undefined): number {
  if (left === undefined) return right === undefined ? 0 : -1;
  if (right === undefined) return 1;
  return compareStrings(left, right);
}

function compareStringArrays(left: readonly string[], right: readonly string[]): number {
  const shared = Math.min(left.length, right.length);
  for (let index = 0; index < shared; index += 1) {
    const comparison = compareStrings(left[index]!, right[index]!);
    if (comparison !== 0) return comparison;
  }
  return left.length - right.length;
}

/** Orders an optional string list by absence first, then element-wise. */
function compareOptionalStringArrays(
  left: readonly string[] | undefined,
  right: readonly string[] | undefined,
): number {
  if (left === undefined) return right === undefined ? 0 : -1;
  if (right === undefined) return 1;
  return compareStringArrays(left, right);
}
