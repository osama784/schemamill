import type {
  ForeignKey,
  Index,
  Model,
  Plan,
  Table,
  TableIdentity,
  ViewIdentity,
} from '@schemamill/core';

import {
  synthesizedCheckConstraintName,
  synthesizedForeignKeyName,
  synthesizedIndexName,
  synthesizedPrimaryKeyName,
  synthesizedUniqueConstraintName,
} from './names.ts';

/**
 * The shared, pure facts behind both the generated-rewrite hazard and the render refusal.
 *
 * A column whose generation expression changes cannot be altered in place: the plan drops it in
 * table phase 7 and re-adds the target column in phase 9. That rewrite takes the column's stored
 * rows with it, and it silently loses anything modeled on the column that the plan does not
 * re-create. This collector reads only the two models and the plan, renders no SQL, and consults
 * no catalog. It reports one fact per rewrite, in plan order, with the drop step's index and the
 * dependents that **survive at phase 7** — present in the baseline, still present in the target
 * under the same identity, and not dropped or replaced by the same plan. A dependent the plan
 * removes or re-creates is not blocked.
 *
 * Dependents are reported in a fixed order — indexes, primary key, unique constraints, check
 * constraints, the column comment, the not-null comment, views, foreign keys filtered by the
 * column they reference (self-keys included), then other generated columns whose opaque
 * expressions name the column — with names resolved the way the renderer resolves them and ties
 * broken by identity order. The strings are the pinned refusal wording's tokens; unmodeled
 * dependents, such as rules, triggers, statistics objects and expression bodies core does not
 * carry, remain a named residual.
 */

/** One generated rewrite and the modeled dependents that would be silently lost. */
export interface GeneratedRewriteFact {
  /** The index of the `drop-column` step that performs the rewrite. */
  readonly step: number;
  /** The table whose column is rewritten. */
  readonly table: TableIdentity;
  /** The rewritten column's name. */
  readonly column: string;
  /** Pinned descriptions of every surviving dependent, in fixed order. */
  readonly dependents: readonly string[];
}

/** Collect one fact per generated rewrite in `plan`, in plan order. */
export function collectGeneratedRewriteFacts(
  baseline: Model,
  target: Model,
  plan: Plan,
): readonly GeneratedRewriteFact[] {
  const baselineTables = tableMap(baseline);
  const targetTables = tableMap(target);
  const addedColumns = new Set<string>();
  for (const step of plan.steps) {
    if (step.kind === 'add-column') addedColumns.add(columnKey(step.table, step.column.name));
  }
  const facts: GeneratedRewriteFact[] = [];
  for (const [step, planStep] of plan.steps.entries()) {
    if (planStep.kind !== 'drop-column') continue;
    const key = columnKey(planStep.table, planStep.column.name);
    if (!addedColumns.has(key)) continue;
    const beforeColumn = baselineTables
      .get(tableKey(planStep.table))
      ?.columns.find((candidate) => candidate.name === planStep.column.name);
    const afterColumn = targetTables
      .get(tableKey(planStep.table))
      ?.columns.find((candidate) => candidate.name === planStep.column.name);
    // A rewrite is any drop+add of a column generated on at least one side; expression, stored
    // flag and presence changes all take this path.
    if (beforeColumn?.generated === undefined && afterColumn?.generated === undefined) continue;
    facts.push({
      step,
      table: planStep.table,
      column: planStep.column.name,
      dependents: survivingDependents(baseline, target, plan, planStep.table, planStep.column.name),
    });
  }
  return facts;
}

/** Every dependent on `column` of `table` that survives at table phase 7. */
function survivingDependents(
  baseline: Model,
  target: Model,
  plan: Plan,
  table: TableIdentity,
  column: string,
): readonly string[] {
  const before = tableIn(baseline, table);
  const after = tableIn(target, table);
  const dependents: string[] = [];

  const droppedIndexes = new Set<string>();
  const droppedConstraints = new Set<string>();
  const droppedForeignKeys = new Set<string>();
  const touchedComments = new Set<string>();
  const droppedViews = new Set<string>();
  const droppedColumns = new Set<string>();
  for (const step of plan.steps) {
    switch (step.kind) {
      case 'drop-index':
      case 'drop-index-concurrently':
        if (step.owner.kind === 'table' && sameTable(step.owner.table, table)) {
          droppedIndexes.add(indexIdentity(step.index));
        }
        break;
      case 'drop-primary-key':
        if (sameTable(step.table, table)) {
          droppedConstraints.add(step.primaryKey.name ?? synthesizedPrimaryKeyName(table));
        }
        break;
      case 'drop-unique-constraint':
        if (sameTable(step.table, table)) {
          droppedConstraints.add(
            step.uniqueConstraint.name ??
              synthesizedUniqueConstraintName(table, step.uniqueConstraint),
          );
        }
        break;
      case 'drop-check-constraint':
        if (sameTable(step.table, table)) {
          droppedConstraints.add(
            step.checkConstraint.name ??
              synthesizedCheckConstraintName(table, step.checkConstraint),
          );
        }
        break;
      case 'drop-foreign-key':
        droppedForeignKeys.add(foreignKeyIdentity(step.table, step.foreignKey));
        break;
      case 'comment':
        if (step.target.kind === 'column' && sameTable(step.target.table, table)) {
          touchedComments.add(`column:${step.target.column}`);
        }
        if (step.target.kind === 'not-null' && sameTable(step.target.table, table)) {
          touchedComments.add(`not-null:${step.target.column.name}`);
        }
        break;
      case 'drop-view':
      case 'replace-view':
        droppedViews.add(viewKey(step.view));
        break;
      case 'drop-column':
        droppedColumns.add(columnKey(step.table, step.column.name));
        break;
      // Every other step kind is irrelevant to a phase-7 dependent: creates attach objects after
      // the rewrite, and alters touch survivors rather than removing them. Listed so a future
      // kind must be classified here instead of silently escaping the check.
      case 'create-schema':
      case 'create-table':
      case 'drop-table':
      case 'add-column':
      case 'alter-column':
      case 'drop-not-null':
      case 'add-not-null':
      case 'alter-storage-parameters':
      case 'alter-persistence':
      case 'attach-partition':
      case 'detach-partition':
      case 'alter-partitioning':
      case 'refuse-unsupported-form':
      case 'add-identity':
      case 'drop-identity':
      case 'alter-identity':
      case 'add-primary-key':
      case 'add-foreign-key':
      case 'add-unique-constraint':
      case 'add-check-constraint':
      case 'add-exclusion-constraint':
      case 'drop-exclusion-constraint':
      case 'create-index':
      case 'create-index-concurrently':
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
      case 'alter-owner':
      case 'grant':
      case 'revoke':
      case 'alter-default-privileges':
        break;
    }
  }

  // Standalone, in-table indexes. A constraint-backed index is not a model entity here; those
  // constraints are checked by name below.
  const beforeIndexes = new Map<string, string>();
  for (const index of before?.indexes ?? []) {
    beforeIndexes.set(indexIdentity(index), index.name ?? synthesizedIndexName(table, index));
  }
  const afterIndexes = new Set((after?.indexes ?? []).map(indexIdentity));
  for (const [id, name] of sorted(beforeIndexes)) {
    if (afterIndexes.has(id) && !droppedIndexes.has(id))
      dependents.push(`index ${quote(id, name)}`);
  }

  if (
    before?.primaryKey !== undefined &&
    after?.primaryKey !== undefined &&
    primaryKeyMatches(before.primaryKey, after.primaryKey, table, droppedConstraints)
  ) {
    const name = before.primaryKey.name ?? synthesizedPrimaryKeyName(table);
    dependents.push(`primary key ${quote(idOfPrimaryKey(before.primaryKey, table), name)}`);
  }
  const afterUnique = new Set(
    (after?.uniqueConstraints ?? []).map((constraint) => uniqueIdentity(constraint, table)),
  );
  for (const constraint of before?.uniqueConstraints ?? []) {
    const id = uniqueIdentity(constraint, table);
    if (afterUnique.has(id) && !droppedConstraints.has(id)) {
      dependents.push(`unique constraint ${quote(id, constraint.name ?? id)}`);
    }
  }
  const afterChecks = new Set(
    (after?.checkConstraints ?? []).map((check) => checkIdentity(check, table)),
  );
  for (const check of before?.checkConstraints ?? []) {
    const id = checkIdentity(check, table);
    if (afterChecks.has(id) && !droppedConstraints.has(id)) {
      dependents.push(`check constraint ${quote(id, check.name ?? id)}`);
    }
  }

  const beforeColumn = before?.columns.find((candidate) => candidate.name === column);
  const afterColumn = after?.columns.find((candidate) => candidate.name === column);
  if (
    beforeColumn?.comment !== undefined &&
    beforeColumn.comment === afterColumn?.comment &&
    !touchedComments.has(`column:${column}`)
  ) {
    dependents.push(`column comment on ${JSON.stringify(column)}`);
  }
  if (
    beforeColumn?.notNullComment !== undefined &&
    beforeColumn.notNullComment === afterColumn?.notNullComment &&
    !touchedComments.has(`not-null:${column}`)
  ) {
    dependents.push(`not-null comment on ${JSON.stringify(column)}`);
  }

  const beforeViews = new Map<string, string>();
  for (const view of baseline.views) beforeViews.set(viewKey(view), `${view.schema}.${view.name}`);
  const afterViews = new Set(target.views.map(viewKey));
  for (const [id, name] of sorted(beforeViews)) {
    if (afterViews.has(id) && !droppedViews.has(id))
      dependents.push(`view ${JSON.stringify(name)}`);
  }

  const beforeForeignKeys = new Map<string, string>();
  for (const candidate of baseline.tables) {
    for (const foreignKey of candidate.foreignKeys) {
      if (!sameTable(foreignKey.referencedTable, table)) continue;
      if (!foreignKey.referencedColumns.includes(column)) continue;
      const id = foreignKeyIdentity(candidate, foreignKey);
      beforeForeignKeys.set(
        id,
        foreignKey.name ?? synthesizedForeignKeyName(candidate, foreignKey),
      );
    }
  }
  const afterForeignKeys = new Set<string>();
  for (const candidate of target.tables) {
    for (const foreignKey of candidate.foreignKeys) {
      if (!sameTable(foreignKey.referencedTable, table)) continue;
      if (!foreignKey.referencedColumns.includes(column)) continue;
      afterForeignKeys.add(foreignKeyIdentity(candidate, foreignKey));
    }
  }
  for (const [id, name] of sorted(beforeForeignKeys)) {
    if (!afterForeignKeys.has(id) || droppedForeignKeys.has(id)) continue;
    dependents.push(
      `foreign key ${quote(id, name)} referencing ${JSON.stringify(table.schema)}.${JSON.stringify(
        table.name,
      )}.${JSON.stringify(column)}`,
    );
  }

  // Another generated column whose opaque expression names this one. PostgreSQL forbids one
  // generated column from referencing another on supported servers, but the expression is opaque
  // and a plan must not assume it is well-formed; check both sides and refuse conservatively.
  for (const candidate of baseline.tables) {
    for (const beforeColumn of candidate.columns) {
      if (beforeColumn.generated === undefined) continue;
      const key = columnKey(candidate, beforeColumn.name);
      if (key === columnKey(table, column)) continue;
      if (droppedColumns.has(key)) continue;
      const targetColumn = tableIn(target, candidate)?.columns.find(
        (other) => other.name === beforeColumn.name,
      );
      if (targetColumn?.generated === undefined) continue;
      if (
        !expressionNamesColumn(beforeColumn.generated.expression, column) &&
        !expressionNamesColumn(targetColumn.generated.expression, column)
      ) {
        continue;
      }
      dependents.push(`generated column ${JSON.stringify(beforeColumn.name)}`);
    }
  }
  return dependents;
}

/** A table by identity, or `undefined` when the model does not carry it. */
function tableIn(model: Model, identity: TableIdentity): Table | undefined {
  return model.tables.find((candidate) => sameTable(candidate, identity));
}

/** All tables keyed by schema and name. */
function tableMap(model: Model): Map<string, Table> {
  return new Map(model.tables.map((candidate) => [tableKey(candidate), candidate]));
}

const tableKey = (table: TableIdentity): string => `${table.schema}.${table.name}`;
const columnKey = (table: TableIdentity, column: string): string => `${tableKey(table)}.${column}`;
const viewKey = (view: ViewIdentity): string => `${view.schema}.${view.name}`;
const sameTable = (left: TableIdentity, right: TableIdentity): boolean =>
  left.schema === right.schema && left.name === right.name;

/** A stable structural identity for a named or unnamed index. */
function indexIdentity(index: Index): string {
  return (
    index.name ??
    JSON.stringify([index.unique, index.columns, index.include ?? [], index.where ?? null])
  );
}

/** A primary key's guard name, which is also its identity for this check. */
function idOfPrimaryKey(
  primaryKey: NonNullable<Table['primaryKey']>,
  table: TableIdentity,
): string {
  return primaryKey.name ?? synthesizedPrimaryKeyName(table);
}

function primaryKeyMatches(
  before: NonNullable<Table['primaryKey']>,
  after: NonNullable<Table['primaryKey']>,
  table: TableIdentity,
  dropped: ReadonlySet<string>,
): boolean {
  const id = idOfPrimaryKey(before, table);
  return (
    id === idOfPrimaryKey(after, table) &&
    JSON.stringify(before.columns) === JSON.stringify(after.columns) &&
    !dropped.has(id)
  );
}

const uniqueIdentity = (
  constraint: NonNullable<Table['uniqueConstraints']>[number],
  table: TableIdentity,
): string => constraint.name ?? synthesizedUniqueConstraintName(table, constraint);
const checkIdentity = (
  check: NonNullable<Table['checkConstraints']>[number],
  table: TableIdentity,
): string => check.name ?? synthesizedCheckConstraintName(table, check);

/** A foreign key's identity: its name when stated, else its full structure including ownership. */
function foreignKeyIdentity(owner: TableIdentity, foreignKey: ForeignKey): string {
  return JSON.stringify({
    name: foreignKey.name,
    owner: tableKey(owner),
    columns: foreignKey.columns,
    referencedTable: tableKey(foreignKey.referencedTable),
    referencedColumns: foreignKey.referencedColumns,
  });
}

/** Entries in key order, so model array order can never leak into the refusal. */
function sorted(map: ReadonlyMap<string, string>): readonly (readonly [string, string])[] {
  return [...map.entries()].sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0));
}

/** The display name of a dependent: always quoted so punctuation in names stays unambiguous. */
function quote(id: string, name: string): string {
  return JSON.stringify(name === '' ? id : name);
}

/**
 * Whether an opaque expression names `column` as a whole word. Strings, line comments, block
 * comments (nested, as PostgreSQL permits) and dollar-quoted strings are skipped. Bare tokens
 * fold to lower case and can only name a lowercase-folded sibling; a quoted `"A"`-style token
 * keeps its exact case and matches only an exactly-cased sibling (doubled `""` quotes decode to
 * one `"`). This is deliberately conservative and never parses the expression: an alias or a
 * schema-qualified spelling still names the column's bare token.
 */
export function expressionNamesColumn(expression: string, column: string): boolean {
  const target = column.toLowerCase();
  const foldedTarget = column === target;
  const length = expression.length;
  let index = 0;
  while (index < length) {
    const char = expression[index]!;
    if (/\s/.test(char)) {
      index += 1;
      continue;
    }
    if (char === '-' && expression[index + 1] === '-') {
      index += 2;
      while (index < length && expression[index] !== '\n') index += 1;
      continue;
    }
    if (char === '/' && expression[index + 1] === '*') {
      let depth = 1;
      index += 2;
      while (index < length && depth > 0) {
        if (expression[index] === '/' && expression[index + 1] === '*') {
          depth += 1;
          index += 2;
        } else if (expression[index] === '*' && expression[index + 1] === '/') {
          depth -= 1;
          index += 2;
        } else {
          index += 1;
        }
      }
      continue;
    }
    if (char === "'" || char === '"') {
      const terminator = char;
      let decoded = '';
      index += 1;
      while (index < length) {
        if (expression[index] === terminator) {
          if (expression[index + 1] === terminator) {
            if (terminator === '"') decoded += '"';
            index += 2;
            continue;
          }
          index += 1;
          break;
        }
        if (terminator === '"') decoded += expression[index];
        index += 1;
      }
      // A quoted identifier preserves case; a single-quoted string is never a name.
      if (terminator === '"' && decoded === column) return true;
      continue;
    }
    if (char === '$') {
      const tag = /^\$[A-Za-z_][A-Za-z0-9_]*\$|^\$\$/.exec(expression.slice(index));
      if (tag !== null) {
        const closing = expression.indexOf(tag[0], index + tag[0].length);
        index = closing === -1 ? length : closing + tag[0].length;
        continue;
      }
    }
    if (/[A-Za-z_\u0080-\uffff]/.test(char)) {
      const start = index;
      index += 1;
      while (index < length && /[A-Za-z0-9_$\u0080-\uffff]/.test(expression[index]!)) index += 1;
      // An unquoted token folds to lower case, so it can only name a sibling whose stored
      // name is itself lowercase; `A` never reads a case-sensitive `"A"`.
      if (foldedTarget && expression.slice(start, index).toLowerCase() === target) return true;
      continue;
    }
    index += 1;
  }
  return false;
}
