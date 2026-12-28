import {
  assertNever,
  canonicalIntType,
  sequenceTypeBounds,
  sequenceTypeChange,
} from '@schemamill/core';
import type {
  Column,
  Hazard,
  HazardAnalysisOptions,
  HazardAnalyzer,
  HazardEntity,
  Identity,
  Model,
  Plan,
  RefusedFormIdentity,
  Sequence,
  SequenceDataType,
  SequenceIdentity,
  SequenceTypeChange,
  Step,
  Table,
  TableIdentity,
  UnsupportedFormTarget,
} from '@schemamill/core';

import { collectDeclarationFacts } from './declaration-facts.ts';
import { collectGeneratedRewriteFacts } from './generated-rewrite.ts';
import {
  collectBaselineClaims,
  collectNameClaims,
  nameClaimIdentity,
  nameClaimKey,
  releasedBaselineKeys,
} from './name-claims.ts';
import type { NameClaim } from './name-claims.ts';
import { MIN_TARGET_VERSION } from './render.ts';

/**
 * PostgreSQL hazard analysis: the state edge of a migration plan.
 *
 * `analyzeHazards` reads the baseline and target models together with the plan and reports what
 * PostgreSQL would reject, what may fail, and what will certainly cost when the plan is
 * applied. It never changes the plan: a hazard is a fact beside it, and every hazard carries
 * the index of the step it belongs to and the entity the step applies to — a sequence identity,
 * an identity column's table and name, or a table. Entities are sequences — matched by schema
 * and name — identity columns — matched by table and column name — and tables, read from the
 * plan step rather than matched between the models. Each side's options are read as stored,
 * already effective from import. A baseline-only entity is a drop with nothing to apply, and an
 * entity the plan carries no step for reports nothing; the plan is the only source of step
 * indices.
 *
 * Definite hazards are self-inconsistent targets, rejected at apply regardless of stored state.
 * Each entity is checked in PostgreSQL's order and every violation is reported: `increment-zero`
 * first, then `bound-out-of-type-range` for a `MAXVALUE` and a `MINVALUE` that fall outside the
 * type's range — each bound checked against both ends, below the type's minimum and above its
 * maximum; a sequence reads its own `dataType`, an identity column its canonical integer type
 * (`canonicalIntType`; a column outside that family skips this pair and no other check) — then
 * `bounds-inverted` (`minValue >= maxValue`), `start-out-of-bounds` (`start` outside
 * `[minValue, maxValue]`, both edges inclusive), and `cache-nonpositive`. Every comparison is
 * `bigint` over the stored decimal strings, never JavaScript `number`.
 *
 * The one conditional kind is `bound-tightened`: an entity present on both sides whose target
 * `MINVALUE` rose above the baseline's, or whose target `MAXVALUE` fell below it. PostgreSQL
 * cross-checks the sequence's stored value against the new bound at apply, and that value is
 * not modeled, so the migration may fail; the hazard carries the actual baseline and target
 * values, `min` before `max` when both tightened. An entity with any definite hazard reports
 * none of its conditional ones: the definite failure happens first.
 *
 * The one certain-cost kind is `table-rewrite`: a persistence flip rewrites the table under an
 * ACCESS EXCLUSIVE lock at apply — neither a rejection nor a state-dependent failure. This
 * family reads the plan rather than the models: one hazard attaches to each
 * `alter-persistence` step, carrying the step's target persistence; an absent persistence is
 * the `LOGGED` default. A created or dropped unlogged table carries no `alter-persistence` step
 * and reports nothing. Because the plan is the only source, a hand-built `alter-persistence`
 * step on a table absent from both models still reports.
 *
 * The render-refusal kind is plan-local, not a state edge: the pure collectors behind `renderSql`'s
 * guards report the same facts here, so a caller that only analyzes (`compare`) sees what rendering
 * would refuse. For name collisions, an index name is schema-wide, a constraint name table-scoped
 * and kind-agnostic; polarity keeps a drop-then-recreate legal, and baseline occupancy is released
 * by a same-identity drop. The optional target major reaches the claim collector, so an unnamed
 * not-null claims a name only at PostgreSQL 18 or newer; without a declaring major no
 * version-dependent refusal appears. For unsupported declarations, the declaration-fact collector
 * supplies the same step-backed facts the renderer gates on; only facts below their floor report,
 * against the step that declares them. A model-carried declaration on a step-free table still
 * refuses in `plan`/`export`, but has no step to attach to and therefore no hazard — the named
 * asymmetry of this surface, never a sentinel step. The same family-independent kind also carries
 * the partition facts the renderer acts on: a refused form's verbatim marker on its
 * `refuse-unsupported-form` step and a non-plain detach's mode on its `detach-partition` step.
 * Neither adds a hazard family or a tenth hazard kind.
 *
 * A target-only sequence attaches to its `create-sequence` step; a matched one to the first
 * `alter-sequence` step carrying an option (any field but `ownedBy`), because that is the step
 * whose bounds PostgreSQL applies; an ownership-only alter applies no options at all and so
 * carries no hazard, and a matched sequence with no option step reports nothing. A target-only
 * identity attaches to its `add-identity` step. A matched identity attaches to its
 * `alter-identity` step, or, when the plan carries no identity step and the column's type
 * converts within the integer family, to the `alter-column` step carrying the `type` change —
 * the statement PostgreSQL converts and validates with. When both an `alter-identity` step and
 * that type step exist, a definite hazard whose kind — and, for `bound-out-of-type-range`,
 * field — also holds in the baseline options projected through the conversion attaches to the
 * type step, the statement that fails first; a hazard only the target carries stays on the
 * `alter-identity` step, the statement that introduces it. A definite hazard on a recreated
 * identity — the plan drops the old identity and adds a new one — falls back to that
 * `add-identity` step, the statement that would fail, and a recreated identity reports no
 * conditional hazard because its old sequence is dropped rather than cross-checked. A tightening
 * the column's type conversion moves attaches to the same `alter-column` type step unless the
 * `alter-identity` step restates that bound as its own field: the restatement is the statement
 * that applies the final bound, so it keeps the hazard. A table's persistence rewrite attaches
 * to its `alter-persistence` step. Hazards come back in plan order — step index ascending, then
 * the entity's fixed check order. Entities are iterated in sorted identity order, so neither
 * model's array order can affect the result.
 * Returned hazards are fresh objects: the models and the plan are never mutated.
 *
 * `hazardAnalyzer` binds `analyzeHazards` to core's `HazardAnalyzer` seam.
 */

/**
 * The analysis: every hazard the plan's state edge carries, in plan order. An optional target
 * version is resolved and validated exactly as `renderSql` resolves its own, so a caller that
 * declares the migration's PostgreSQL major reaches the analyzer through one contract. Only
 * `render-refusal` consumes it — for a version-dependent name claim or a step-backed declaration
 * below its floor; the other kinds and an absence of version-sensitive facts give identical
 * results for every valid major.
 */
export function analyzeHazards(
  baseline: Model,
  target: Model,
  plan: Plan,
  options?: HazardAnalysisOptions,
): readonly Hazard[] {
  const targetVersion = options?.targetVersion ?? MIN_TARGET_VERSION;
  if (!Number.isInteger(targetVersion) || targetVersion < MIN_TARGET_VERSION) {
    throw new Error(
      `targetVersion must be a PostgreSQL major of ${MIN_TARGET_VERSION} or newer, got ${String(targetVersion)}`,
    );
  }
  const steps = plan.steps;
  const hazards: Hazard[] = [];
  for (const entry of sequenceEntries(baseline, target)) {
    hazards.push(...sequenceHazards(entry, steps));
  }
  for (const entry of identityEntries(baseline, target)) {
    hazards.push(...identityHazards(entry, steps));
  }
  for (const [index, step] of steps.entries()) {
    if (step.kind !== 'alter-persistence') continue;
    hazards.push({
      kind: 'table-rewrite',
      step: index,
      entity: { kind: 'table', table: step.table },
      ...(step.persistence === undefined ? {} : { persistence: step.persistence }),
    });
  }
  hazards.push(...renderRefusalHazards(baseline, plan, options));
  hazards.push(...declarationHazards(target, plan, targetVersion));
  hazards.push(...refusalHazards(plan));
  // The generated rewrite is destructive even when every modeled dependent is re-created, so
  // the hazard is reported from the same collector that drives the render refusal.
  for (const fact of collectGeneratedRewriteFacts(baseline, target, plan)) {
    hazards.push({
      kind: 'generated-column-rewrite',
      step: fact.step,
      entity: { kind: 'generated-column', table: fact.table, column: fact.column },
    });
  }
  return inPlanOrder(hazards);
}

/**
 * The render-time name collisions the plan carries, reported through the hazard channel. The
 * facts come from the same pure claim collector the render guard uses: no name resolution is
 * repeated here. Two claims sharing a guard key (schema-wide index or table-scoped constraint,
 * with polarity) collide, as does a create that claims a name already materialized in the
 * baseline and not released by a same-identity drop. Each collision is reported once, against
 * the later plan step, with both claims' as-written or predicted names.
 *
 * The collector's version context is the analyzer's optional target major; without one it reads
 * the oldest supported major, where an unnamed not-null has no materialized constraint name, so
 * no version-dependent refusal is reported.
 */
function renderRefusalHazards(
  baseline: Model,
  plan: Plan,
  options?: HazardAnalysisOptions,
): readonly Hazard[] {
  const claims = collectNameClaims(plan, options);
  const hazards: Hazard[] = [];
  const first = new Map<string, NameClaim>();
  const reported = new Set<string>();
  for (const claim of claims) {
    const key = nameClaimKey(claim);
    const earlier = first.get(key);
    if (earlier === undefined) {
      first.set(key, claim);
    } else if (!reported.has(key)) {
      reported.add(key);
      hazards.push(nameCollisionHazard(claim, earlier));
    }
  }
  const released = releasedBaselineKeys(plan, baseline, options);
  const occupied = new Map<string, NameClaim>();
  for (const claim of collectBaselineClaims(baseline, options)) {
    const identity = nameClaimIdentity(claim);
    if (released.has(identity) || occupied.has(identity)) continue;
    occupied.set(identity, claim);
  }
  const baselineReported = new Set<string>();
  for (const claim of claims) {
    if (claim.polarity !== 'create') continue;
    const identity = nameClaimIdentity(claim);
    const earlier = occupied.get(identity);
    if (earlier === undefined || baselineReported.has(identity)) continue;
    baselineReported.add(identity);
    hazards.push(nameCollisionHazard(claim, earlier));
  }
  return hazards;
}

/** One refusal hazard: the later claim's step and the earlier-then-later pair of claim names. */
function nameCollisionHazard(later: NameClaim, earlier: NameClaim): Hazard {
  const names = [claimName(earlier), claimName(later)] as const;
  const entity: HazardEntity =
    later.scope === 'index'
      ? { kind: 'name-collision', scope: 'index', schema: later.schema, names }
      : {
          kind: 'name-collision',
          scope: 'constraint',
          schema: later.schema,
          table: later.table,
          names,
        };
  return { kind: 'render-refusal', step: later.step, entity };
}

/**
 * The declarations the declared target cannot express, reported through the hazard channel. The
 * facts come from the same pure collector the render gate uses; passing `target` keeps both paths
 * reading one collection, but only `origin: 'step'` facts are reported. A model-only declaration
 * refuses in the render path without a step to name here, so the two surfaces are deliberately
 * asymmetric and `step` stays a real plan index on every hazard.
 */
function declarationHazards(target: Model, plan: Plan, targetVersion: number): readonly Hazard[] {
  return collectDeclarationFacts(plan, { targetModel: target })
    .filter((fact) => fact.origin === 'step' && targetVersion < fact.floor)
    .map((fact) => ({
      kind: 'render-refusal' as const,
      step: fact.step,
      entity: {
        kind: 'unsupported-declaration' as const,
        schema: fact.table.schema,
        table: fact.table.name,
        declaration: fact.form,
        targetVersion,
        floor: fact.floor,
      },
    }));
}

/**
 * The refusal facts the renderer acts on: a refused source form on any target family rides
 * through as a `refuse-unsupported-form` step, and a `CONCURRENTLY`/`FINALIZE` detach as a
 * standalone step.
 */
function refusalHazards(plan: Plan): readonly Hazard[] {
  const hazards: Hazard[] = [];
  for (const [index, step] of plan.steps.entries()) {
    if (step.kind === 'refuse-unsupported-form') {
      hazards.push({
        kind: 'render-refusal',
        step: index,
        entity: {
          kind: 'refused-form',
          ...refusedFormIdentity(step.identity),
          form: step.form,
          detail: step.detail,
          position: step.position,
        },
      });
    }
    if (step.kind === 'detach-partition' && step.mode !== 'plain') {
      hazards.push({
        kind: 'render-refusal',
        step: index,
        entity: { kind: 'partition-detach', table: step.table, mode: step.mode },
      });
    }
  }
  return hazards;
}

/**
 * The hazard identity key for a refused form's target. The table variant keeps the original
 * top-level `table` key; the programmable families nest their identity under their own key.
 */
function refusedFormIdentity(target: UnsupportedFormTarget): RefusedFormIdentity {
  if (!('kind' in target)) return { table: { schema: target.schema, name: target.name } };
  switch (target.kind) {
    case 'routine':
      return { routine: { schema: target.routine.schema, name: target.routine.name } };
    case 'trigger':
      return {
        trigger: {
          table: { schema: target.trigger.table.schema, name: target.trigger.table.name },
          name: target.trigger.name,
        },
      };
    case 'rule':
      return {
        rule: {
          table: { schema: target.rule.table.schema, name: target.rule.table.name },
          name: target.rule.name,
        },
      };
    default:
      return assertNever(target, 'UnsupportedFormTarget');
  }
}

/** The as-written name when stated, otherwise the conventional prediction the guard compared. */
function claimName(claim: NameClaim): string {
  return claim.originalName ?? claim.name;
}

/** Binds `analyzeHazards` to the `HazardAnalyzer` seam. */
export const hazardAnalyzer: HazardAnalyzer<Model, Plan, Hazard> = { analyze: analyzeHazards };

/** A sequence on one or both sides, keyed by its schema-qualified identity. */
interface SequenceEntry {
  readonly identity: SequenceIdentity;
  baseline?: Sequence;
  target?: Sequence;
}

/** An identity-bearing column on one or both sides, keyed by its table and column name. */
interface IdentityEntry {
  readonly table: TableIdentity;
  readonly name: string;
  baseline?: Identity;
  /** The baseline column's as-written type; the identity's sequence type always follows it. */
  baselineType?: string;
  targetColumn?: Column;
}

/** The effective option values the definite and conditional checks read. */
interface Options {
  readonly minValue: string;
  readonly maxValue: string;
  readonly start: string;
  readonly increment: string;
  readonly cache: string;
}

/** Every sequence either model holds, merged by identity, in identity order. */
function sequenceEntries(baseline: Model, target: Model): readonly SequenceEntry[] {
  const entries = new Map<string, SequenceEntry>();
  for (const sequence of baseline.sequences) {
    entries.set(sequenceKey(sequence), {
      identity: sequenceIdentityOf(sequence),
      baseline: sequence,
    });
  }
  for (const sequence of target.sequences) {
    const key = sequenceKey(sequence);
    const entry = entries.get(key);
    if (entry === undefined) {
      entries.set(key, { identity: sequenceIdentityOf(sequence), target: sequence });
    } else {
      entry.target = sequence;
    }
  }
  return [...entries.values()].sort((left, right) =>
    compareSequenceIdentities(left.identity, right.identity),
  );
}

/** Every identity-bearing column either model holds, merged, in table and column order. */
function identityEntries(baseline: Model, target: Model): readonly IdentityEntry[] {
  const entries = new Map<string, IdentityEntry>();
  collectIdentities(entries, baseline.tables, 'baseline');
  collectIdentities(entries, target.tables, 'target');
  return [...entries.values()].sort(
    (left, right) =>
      compareStrings(left.table.schema, right.table.schema) ||
      compareStrings(left.table.name, right.table.name) ||
      compareStrings(left.name, right.name),
  );
}

/** Records every identity-bearing column of `tables`. */
function collectIdentities(
  entries: Map<string, IdentityEntry>,
  tables: readonly Table[],
  side: 'baseline' | 'target',
): void {
  for (const table of tables) {
    for (const column of table.columns) {
      if (column.identity === undefined) continue;
      const key = identityKey(table, column.name);
      let entry = entries.get(key);
      if (entry === undefined) {
        entry = { table: { schema: table.schema, name: table.name }, name: column.name };
        entries.set(key, entry);
      }
      if (side === 'baseline') {
        entry.baseline = column.identity;
        entry.baselineType = column.type;
      } else {
        entry.targetColumn = column;
      }
    }
  }
}

/** The hazards a sequence carries: definite on either side, plus tightening when matched. */
function sequenceHazards(entry: SequenceEntry, steps: readonly Step[]): readonly Hazard[] {
  const target = entry.target;
  if (target === undefined) return [];
  const step =
    entry.baseline === undefined
      ? findStepIndex(
          steps,
          (candidate) =>
            candidate.kind === 'create-sequence' &&
            sameIdentity(candidate.sequence, entry.identity),
        )
      : findSequenceAlterStep(steps, entry.identity);
  if (step === undefined) return [];
  const entity: HazardEntity = { kind: 'sequence', sequence: entry.identity };
  const definite = definiteHazards(target.dataType, target, entity, step);
  if (definite.length > 0 || entry.baseline === undefined) return definite;
  return tightenedHazards(entry.baseline, target, entity, () => step);
}

/**
 * The first `alter-sequence` step for `identity` that carries a non-ownership option, because
 * that is the step whose bounds PostgreSQL applies; an ownership-only alter applies no options
 * and so validates none of them.
 */
function findSequenceAlterStep(
  steps: readonly Step[],
  identity: SequenceIdentity,
): number | undefined {
  return findStepIndex(
    steps,
    (candidate) =>
      candidate.kind === 'alter-sequence' &&
      sameIdentity(candidate.sequence, identity) &&
      candidate.fields.some((field) => field.field !== 'ownedBy'),
  );
}

/** The hazards an identity column carries: definite on either side, plus tightening when matched. */
function identityHazards(entry: IdentityEntry, steps: readonly Step[]): readonly Hazard[] {
  const column = entry.targetColumn;
  if (column === undefined || column.identity === undefined) return [];
  const target = column.identity;
  const entity: HazardEntity = { kind: 'identity-column', table: entry.table, column: entry.name };
  const dataType = canonicalIntType(column.type);
  if (entry.baseline === undefined) {
    const step = findIdentityStep(steps, entry, 'add-identity');
    if (step === undefined) return [];
    return definiteHazards(dataType, target, entity, step);
  }
  const baseline = entry.baseline;
  const alterIdentity = findIdentityStep(steps, entry, 'alter-identity');
  const addIdentity = findIdentityStep(steps, entry, 'add-identity');
  // A recreation has no alter step: the add step carries the whole target descriptor. An
  // identity whose options survive the column's int-family type conversion has no identity step
  // either: that alter-column step is the statement whose conversion PostgreSQL validates.
  const typeStep = dataType === undefined ? undefined : findIdentityTypeStep(steps, entry);
  // The bounds the column's type conversion would leave, per the engine's `AS` rules: a bound
  // exactly equal to the old type's bound is rewritten to the new type's.
  const baselineType =
    entry.baselineType === undefined ? undefined : canonicalIntType(entry.baselineType);
  const projection =
    baselineType !== undefined && dataType !== undefined && baselineType !== dataType
      ? sequenceTypeChange(baselineType, baseline.minValue, baseline.maxValue, dataType)
      : undefined;
  const definiteStep = alterIdentity ?? addIdentity ?? typeStep;
  let definite: Hazard[];
  if (alterIdentity !== undefined && typeStep !== undefined && projection !== undefined) {
    definite = conversionDefiniteHazards(
      dataType,
      target,
      baseline,
      projection,
      entity,
      alterIdentity,
      typeStep,
    );
  } else {
    definite =
      definiteStep === undefined ? [] : definiteHazards(dataType, target, entity, definiteStep);
  }
  if (definite.length > 0) return definite;
  // A recreation drops the old sequence with its stored value; only a surviving identity's
  // value is cross-checked at apply.
  if (alterIdentity === undefined && addIdentity !== undefined) return [];
  // A conversion that moves a default bound is carried by the column's type step instead.
  const conditionalStep = alterIdentity ?? findIdentityStep(steps, entry, 'alter-column');
  if (conditionalStep === undefined) return [];
  // A bound the conversion lowers that the alter-identity step does not restate belongs to the
  // type step.
  const alterStep = alterIdentity === undefined ? undefined : steps[alterIdentity]!;
  const restated = (field: 'min' | 'max'): boolean =>
    alterStep !== undefined &&
    alterStep.kind === 'alter-identity' &&
    alterStep.fields.some(
      (candidate) => candidate.field === (field === 'min' ? 'minValue' : 'maxValue'),
    );
  const conversionTightens = (field: 'min' | 'max'): boolean =>
    projection !== undefined &&
    (field === 'min'
      ? BigInt(projection.minValue) > BigInt(baseline.minValue)
      : BigInt(projection.maxValue) < BigInt(baseline.maxValue));
  return tightenedHazards(baseline, target, entity, (field) => {
    if (alterIdentity !== undefined && restated(field)) return alterIdentity;
    if (conversionTightens(field) && typeStep !== undefined) return typeStep;
    return conditionalStep;
  });
}

/**
 * The definite hazards of `target` when the plan both converts the column's type and alters the
 * identity. The projected pre-state — `before`'s options with the bounds the conversion would
 * leave — decides each hazard's step: a target hazard the projection already carries fails at
 * the `alter-column` type step, before the `alter-identity` step applies its options, and every
 * other target hazard stays on the `alter-identity` step. Emitted values remain the target's.
 */
function conversionDefiniteHazards(
  dataType: SequenceDataType | undefined,
  target: Options,
  before: Options,
  projection: SequenceTypeChange,
  entity: HazardEntity,
  alterStep: number,
  typeStep: number,
): Hazard[] {
  const projected = definiteHazards(
    dataType,
    {
      minValue: projection.minValue,
      maxValue: projection.maxValue,
      start: before.start,
      increment: before.increment,
      cache: before.cache,
    },
    entity,
    typeStep,
  );
  return definiteHazards(dataType, target, entity, alterStep).map((hazard) =>
    projected.some((candidate) => sameDefiniteHazard(candidate, hazard))
      ? { ...hazard, step: typeStep }
      : hazard,
  );
}

/**
 * Whether two definite hazards name the same violation, ignoring their steps: the same kind,
 * and for `bound-out-of-type-range` the same field.
 */
function sameDefiniteHazard(left: Hazard, right: Hazard): boolean {
  if (left.kind !== right.kind) return false;
  if (left.kind === 'bound-out-of-type-range' && right.kind === 'bound-out-of-type-range') {
    return left.field === right.field;
  }
  return true;
}

/** The index of the first step of `kind` whose table and column name match `entry`. */
function findIdentityStep(
  steps: readonly Step[],
  entry: IdentityEntry,
  kind: 'add-identity' | 'alter-identity' | 'alter-column',
): number | undefined {
  return findStepIndex(steps, (candidate) => {
    switch (candidate.kind) {
      case 'add-identity':
      case 'alter-identity':
      case 'alter-column':
        return (
          candidate.kind === kind &&
          sameIdentity(candidate.table, entry.table) &&
          candidate.name === entry.name
        );
      case 'create-schema':
      case 'create-table':
      case 'drop-table':
      case 'add-column':
      case 'drop-column':
      case 'drop-not-null':
      case 'add-not-null':
      case 'alter-storage-parameters':
      case 'alter-persistence':
      case 'attach-partition':
      case 'detach-partition':
      case 'alter-partitioning':
      case 'refuse-unsupported-form':
      case 'drop-identity':
      case 'add-primary-key':
      case 'drop-primary-key':
      case 'add-foreign-key':
      case 'drop-foreign-key':
      case 'add-unique-constraint':
      case 'drop-unique-constraint':
      case 'add-check-constraint':
      case 'drop-check-constraint':
      case 'add-exclusion-constraint':
      case 'drop-exclusion-constraint':
      case 'create-index':
      case 'drop-index':
      case 'create-index-concurrently':
      case 'drop-index-concurrently':
      case 'create-policy':
      case 'drop-policy':
      case 'alter-policy':
      case 'alter-row-level-security':
      case 'create-sequence':
      case 'drop-sequence':
      case 'alter-sequence':
      case 'create-extension':
      case 'alter-extension':
      case 'drop-extension':
      case 'create-routine':
      case 'drop-routine':
      case 'create-trigger':
      case 'drop-trigger':
      case 'create-rule':
      case 'drop-rule':
      case 'create-view':
      case 'drop-view':
      case 'replace-view':
      case 'alter-owner':
      case 'grant':
      case 'revoke':
      case 'alter-default-privileges':
      case 'comment':
      default:
        return false;
    }
  });
}

/** The index of the first `alter-column` step for `entry` carrying a `type` change. */
function findIdentityTypeStep(steps: readonly Step[], entry: IdentityEntry): number | undefined {
  return findStepIndex(
    steps,
    (candidate) =>
      candidate.kind === 'alter-column' &&
      sameIdentity(candidate.table, entry.table) &&
      candidate.name === entry.name &&
      candidate.fields.some((field) => field.field === 'type'),
  );
}

/** The index of the first step satisfying `predicate`, or `undefined` when none does. */
function findStepIndex(
  steps: readonly Step[],
  predicate: (step: Step) => boolean,
): number | undefined {
  for (let index = 0; index < steps.length; index += 1) {
    if (predicate(steps[index]!)) return index;
  }
  return undefined;
}

/**
 * Every definite violation of `options` against `dataType`, in PostgreSQL's check order:
 * `INCREMENT BY 0`, then each bound against both ends of the type's range (`MAXVALUE` before
 * `MINVALUE`), then the inverted bounds, the start, and the cache. An undefined `dataType` — an
 * identity column outside the canonical integer types — skips the type-range pair and no other
 * check.
 */
function definiteHazards(
  dataType: SequenceDataType | undefined,
  options: Options,
  entity: HazardEntity,
  step: number,
): Hazard[] {
  const hazards: Hazard[] = [];
  if (options.increment === '0') {
    hazards.push({ kind: 'increment-zero', step, entity, increment: options.increment });
  }
  if (dataType !== undefined) {
    const bounds = sequenceTypeBounds(dataType);
    if (
      BigInt(options.maxValue) < BigInt(bounds.minValue) ||
      BigInt(options.maxValue) > BigInt(bounds.maxValue)
    ) {
      hazards.push({
        kind: 'bound-out-of-type-range',
        step,
        entity,
        dataType,
        field: 'max',
        value: options.maxValue,
      });
    }
    if (
      BigInt(options.minValue) < BigInt(bounds.minValue) ||
      BigInt(options.minValue) > BigInt(bounds.maxValue)
    ) {
      hazards.push({
        kind: 'bound-out-of-type-range',
        step,
        entity,
        dataType,
        field: 'min',
        value: options.minValue,
      });
    }
  }
  if (BigInt(options.minValue) >= BigInt(options.maxValue)) {
    hazards.push({
      kind: 'bounds-inverted',
      step,
      entity,
      minValue: options.minValue,
      maxValue: options.maxValue,
    });
  }
  if (
    BigInt(options.start) < BigInt(options.minValue) ||
    BigInt(options.start) > BigInt(options.maxValue)
  ) {
    hazards.push({
      kind: 'start-out-of-bounds',
      step,
      entity,
      start: options.start,
      minValue: options.minValue,
      maxValue: options.maxValue,
    });
  }
  if (BigInt(options.cache) <= 0n) {
    hazards.push({ kind: 'cache-nonpositive', step, entity, cache: options.cache });
  }
  return hazards;
}

/**
 * The bounds `after` tightens below `before`, `min` before `max`, with both actual values; each
 * bound attaches to the step `stepFor` names for its field.
 */
function tightenedHazards(
  before: Options,
  after: Options,
  entity: HazardEntity,
  stepFor: (field: 'min' | 'max') => number,
): Hazard[] {
  const hazards: Hazard[] = [];
  if (BigInt(after.minValue) > BigInt(before.minValue)) {
    hazards.push({
      kind: 'bound-tightened',
      step: stepFor('min'),
      entity,
      field: 'min',
      before: before.minValue,
      after: after.minValue,
    });
  }
  if (BigInt(after.maxValue) < BigInt(before.maxValue)) {
    hazards.push({
      kind: 'bound-tightened',
      step: stepFor('max'),
      entity,
      field: 'max',
      before: before.maxValue,
      after: after.maxValue,
    });
  }
  return hazards;
}

/** `hazards` ordered by step index ascending, ties keeping their collection order. */
function inPlanOrder(hazards: readonly Hazard[]): readonly Hazard[] {
  return hazards
    .map((hazard, order) => ({ hazard, order }))
    .sort((left, right) => left.hazard.step - right.hazard.step || left.order - right.order)
    .map((entry) => entry.hazard);
}

/** A sequence's identity without its options. */
function sequenceIdentityOf(sequence: Sequence): SequenceIdentity {
  return { schema: sequence.schema, name: sequence.name };
}

/** The map key of a sequence identity; JSON keeps any characters unambiguous. */
function sequenceKey(identity: SequenceIdentity): string {
  return JSON.stringify([identity.schema, identity.name]);
}

/** The map key of a table and column pair; JSON keeps any characters unambiguous. */
function identityKey(table: TableIdentity, column: string): string {
  return JSON.stringify([table.schema, table.name, column]);
}

/** Whether both identities name the same table. */
function sameIdentity(left: TableIdentity, right: TableIdentity): boolean {
  return left.schema === right.schema && left.name === right.name;
}

function compareSequenceIdentities(left: SequenceIdentity, right: SequenceIdentity): number {
  return compareStrings(left.schema, right.schema) || compareStrings(left.name, right.name);
}

function compareStrings(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}
