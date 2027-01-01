import type {
  BoundValue,
  Change,
  CheckConstraint,
  Column,
  ColumnFieldChange,
  CommentTarget,
  DefaultPrivilege,
  ExclusionConstraint,
  Extension,
  ExtensionFieldChange,
  ExtensionIdentity,
  ForeignKey,
  GeneratedColumn,
  Grant,
  ObjectPrivilegeTarget,
  Hazard,
  HazardEntity,
  IdentityChange,
  IdentityFieldChange,
  IdentityGeneration,
  Index,
  IndexElement,
  Plan,
  Policy,
  PrimaryKey,
  ProgrammableObjectIdentity,
  Routine,
  RoutineArgument,
  RoutineFieldChange,
  RoutinePrivilege,
  RoutineReference,
  Rule,
  RuleFieldChange,
  Sequence,
  SequenceFieldChange,
  SequenceOwner,
  Step,
  Table,
  TableChange,
  TablePersistence,
  Trigger,
  TriggerFieldChange,
  UnsupportedDeclarationForm,
  UnsupportedFormTarget,
  UniqueConstraint,
  View,
  ViewFieldChange,
  ViewIdentity,
  ViewOutputColumn,
} from '@schemamill/core';
import { assertNever, serializeIndexElement } from '@schemamill/core';

/**
 * Human-readable rendering of a diff and a migration plan for the terminal.
 *
 * The functions here are pure and deterministic: the same payload always renders the same
 * text, with no I/O, no dates, and no environment reads. Model values are emitted exactly as
 * stored — names unquoted, `type` and `default` text untouched, sequence option values as
 * their exact decimal strings, no colour and no TTY detection — and `(none)` stands in for a
 * field a payload omits; an empty string is never read as absence and prints as `""`, so
 * `(none)` and a missing token stand only for an omitted field. A bound the engine's type
 * conversion produced prints as its exact
 * decimal string with a `(converted)` mark, because the diff reports the value in effect
 * after the conversion, not the as-written baseline value.
 *
 * A diff renders as one block per change, blank-line separated: `+`, `-`, or `~` then
 * `table <schema>.<name>`, followed by four-space-indented member lines; a changed column
 * carries its scalar fields on the `~ column` line and one `identity:` sub-line per identity
 * change after it; a changed primary key, unique constraint, check constraint, or foreign key
 * appends the attribute fields that differ — `enforcement`, `deferrable`, `initially deferred`,
 * in that order — as raw model values (`true`/`false`, with `(none)` for an absent side),
 * comma-joined after `: ` on the same line and omitted when none differ, so no sub-lines are
 * added; sequences render the same way after the table changes, as
 * `sequence <schema>.<name>` with one option per line, views follow the sequences as
 * `view <schema>.<name>`, a changed view listing its differing `materialized`, `definition`,
 * and `checkOption` fields, extensions follow the views as `extension <name>` (a name is never
 * schema-qualified, and a changed extension lists its `schema` change after `: `), and a
 * comment change closes the diff as
 * `comment on <target>: <text> → <text>` — signed `+` when the target gains a comment and `-`
 * when it loses one, both sides `JSON.stringify`-quoted with `(none)` for an absent side. A table
 * lists its policies after its indexes and its row-level-security state after them, each policy
 * spelling out command, permissive flag, roles (`PUBLIC` for the empty list), and both opaque
 * expressions with `(none)` for a missing one; a policy change keeps its name and shows the whole
 * before/after payload, and a row-level-security change shows both bits. A table's storage
 * parameters, when present, print as one sorted `key = value` line. A plan
 * renders as a numbered header
 * and one line per step: a plan that is a single transactional group covering every step
 * reads `N steps in one transaction:` (singular `1 step in one transaction:`); a plan whose
 * only group is non-transactional reads `N steps outside a transaction:`; a multi-group plan
 * reads `N steps in M groups:` with a `group k of M:` or `group k of M (standalone):` section
 * per group, its steps indented four spaces and numbered continuously; and an empty plan
 * reads `No changes.`. A step's kind label is padded to the longest label in the plan so
 * the details align; the details print the member spellings, and the rendered SQL carries a
 * constraint's attributes. A hazards
 * block renders as a `Hazards:` header and one two-space-indented
 * `step <n> <kind> <entity>: <clause>` line per hazard, numbered by the step it belongs to, in
 * the payload's order; the entity names the sequence (`schema.name`), the identity or generated
 * column (`schema.table.column`), or the table (`schema.table`) the hazard belongs to, and each
 * clause states the failure PostgreSQL would hit at apply, the failure it may hit, or the
 * certain cost it pays. SQL is not rendered here: the `plan` command prints the plan, then the
 * hazards block when the analysis finds any, then `renderSql`'s output, blank-line separated.
 */

/** The whole diff as `compare` prints it: `No changes.` or one block per change, in order. */
export function formatChanges(changes: readonly Change[]): string {
  if (changes.length === 0) return 'No changes.\n';
  return `${changes.map(formatChange).join('\n\n')}\n`;
}

/**
 * The whole plan as `plan` prints it, before the migration SQL: the numbered header, then one
 * line per step. A plan that is a single group names the group's transaction scope in the
 * header — `in one transaction` for a transactional group, `outside a transaction` otherwise;
 * a multi-group plan names the group count and opens one section per group.
 */
export function formatPlan(plan: Plan): string {
  if (plan.steps.length === 0) return 'No changes.\n';

  const count = plan.steps.length;
  const numberWidth = String(count).length;
  const kindWidth = plan.steps.reduce((width, step) => Math.max(width, step.kind.length), 0);
  const noun = `${count} ${count === 1 ? 'step' : 'steps'}`;
  const groupCount = plan.groups.length;
  const [group] = plan.groups;

  if (groupCount === 0) {
    // A step list with no groups is malformed; the plain header invents no transaction.
    const lines = [`${noun}:`];
    plan.steps.forEach((step, index) => {
      lines.push(formatStepLine(step, index + 1, numberWidth, kindWidth, ' '));
    });
    return `${lines.join('\n')}\n`;
  }

  if (group !== undefined && groupCount === 1) {
    const scope = group.transactional ? 'in one transaction' : 'outside a transaction';
    const lines = [`${noun} ${scope}:`];
    plan.steps.forEach((step, index) => {
      lines.push(formatStepLine(step, index + 1, numberWidth, kindWidth, ' '));
    });
    return `${lines.join('\n')}\n`;
  }

  const lines = [`${noun} in ${groupCount} groups:`];
  plan.groups.forEach((group, index) => {
    const standalone = group.transactional ? '' : ' (standalone)';
    lines.push(`  group ${index + 1} of ${groupCount}${standalone}:`);
    for (let stepIndex = group.start; stepIndex < group.end; stepIndex += 1) {
      lines.push(
        formatStepLine(plan.steps[stepIndex]!, stepIndex + 1, numberWidth, kindWidth, '    '),
      );
    }
  });
  return `${lines.join('\n')}\n`;
}

/** One numbered step line, indented for its context; kinds align across the whole plan. */
function formatStepLine(
  step: Step,
  number: number,
  numberWidth: number,
  kindWidth: number,
  indent: string,
): string {
  const label = String(number).padStart(numberWidth);
  return `${indent}${label}. ${step.kind.padEnd(kindWidth)}  ${formatStep(step)}`;
}

/**
 * The whole hazards block as `plan` prints it, when the analysis finds any: the `Hazards:`
 * header and one two-space-indented `step <n> <kind> <entity>: <clause>` line per hazard,
 * numbered by the hazard's step and naming the entity it belongs to, in the payload's order.
 * An empty array renders the header alone; `plan` skips the block instead.
 */
export function formatHazards(hazards: readonly Hazard[]): string {
  const lines = ['Hazards:'];
  for (const hazard of hazards) {
    lines.push(
      `  step ${hazard.step + 1} ${hazard.kind} ${formatEntity(hazard.entity)}: ${formatHazard(hazard)}`,
    );
  }
  return `${lines.join('\n')}\n`;
}

/**
 * The hazard entity's label: `schema.name` for a sequence or table, `schema.table.column` for
 * a column, the schema alone for a schema-wide index collision, `schema.table` for a
 * table-scoped constraint collision, and the declaring table for an unsupported declaration.
 */
function formatEntity(entity: HazardEntity): string {
  switch (entity.kind) {
    case 'sequence':
      return formatIdentity(entity.sequence);
    case 'identity-column':
    case 'generated-column':
      return `${formatIdentity(entity.table)}.${entity.column}`;
    case 'table':
      return formatIdentity(entity.table);
    case 'name-collision':
    case 'unsupported-declaration':
      return entity.table === undefined ? entity.schema : `${entity.schema}.${entity.table}`;
    case 'refused-form':
      return formatRefusedFormIdentity(entity);
    case 'partition-detach':
      return formatIdentity(entity.table);
    default:
      return assertNever(entity, 'HazardEntity');
  }
}

/**
 * A refused form's target in the raw CLI spelling: no SQL quoting, exactly as stored.
 * `schema.name` for a table or routine, `table.name` for a trigger or rule.
 */
function formatRefusedFormIdentity(
  entity: Extract<HazardEntity, { kind: 'refused-form' }>,
): string {
  if ('table' in entity) return formatIdentity(entity.table);
  if ('routine' in entity) return formatIdentity(entity.routine);
  if ('trigger' in entity) return `${formatIdentity(entity.trigger.table)}.${entity.trigger.name}`;
  if ('rule' in entity) return `${formatIdentity(entity.rule.table)}.${entity.rule.name}`;
  return assertNever(entity, 'RefusedFormIdentity');
}

/** A partitioning descriptor as `strategy (key, …)` or `none`. */
function formatPartition(partition: NonNullable<Table['partition']> | undefined): string {
  return partition === undefined ? 'none' : `${partition.strategy} (${partition.key.join(', ')})`;
}

/** A partition membership as `parent bound` or `none`. */
function formatMembership(membership: NonNullable<Table['partitionOf']> | undefined): string {
  return membership === undefined
    ? 'none'
    : `${formatIdentity(membership.parent)} ${formatBound(membership.bound)}`;
}

/** A bound in compact prose, with the bound markers in SQL spelling. */
function formatBound(bound: NonNullable<Table['partitionOf']>['bound']): string {
  const value = (entry: BoundValue): string =>
    entry.kind === 'literal' ? entry.text : entry.kind.toUpperCase();
  switch (bound.kind) {
    case 'default':
      return 'DEFAULT';
    case 'range':
      return `FROM (${bound.lower.map(value).join(', ')}) TO (${bound.upper.map(value).join(', ')})`;
    case 'list':
      return `IN (${bound.values.map(value).join(', ')})`;
    case 'hash':
      return `WITH (MODULUS ${bound.modulus}, REMAINDER ${bound.remainder})`;
  }
}

/** A refused form's compact name; a form with no special spelling prints as stored. */
function formatRefusedForm(form: string): string {
  switch (form) {
    case 'like':
      return 'LIKE';
    case 'inherits':
      return 'INHERITS';
    case 'alter-partition-by':
      return 'ALTER TABLE … PARTITION BY';
    default:
      return form;
  }
}

/** The declaration form's phrase in the refusal clause. */
function formatDeclaration(form: UnsupportedDeclarationForm): string {
  switch (form) {
    case 'named-not-null':
      return 'named NOT NULL';
    case 'named-not-null-drop':
      return 'named NOT NULL drop';
    case 'not-null-comment':
      return 'NOT NULL comment';
    case 'not-enforced':
      return 'NOT ENFORCED';
    case 'explicit-compression':
      return 'COMPRESSION';
    default:
      return assertNever(form, 'UnsupportedDeclarationForm');
  }
}

/**
 * One hazard's clause: the definite failure PostgreSQL hits at apply, the conditional one it
 * may hit, the certain cost of a table rewrite, the names a render guard would refuse, or the
 * declaration form and floor a target cannot express.
 */
function formatHazard(hazard: Hazard): string {
  switch (hazard.kind) {
    case 'increment-zero':
      return `INCREMENT ${hazard.increment} — PostgreSQL rejects this at apply (INCREMENT must not be zero).`;
    case 'cache-nonpositive':
      return `CACHE ${hazard.cache} — PostgreSQL rejects this at apply (CACHE (${hazard.cache}) must be greater than zero).`;
    case 'bounds-inverted':
      return `MINVALUE ${hazard.minValue} must be less than MAXVALUE ${hazard.maxValue} — PostgreSQL rejects this at apply.`;
    case 'start-out-of-bounds':
      return BigInt(hazard.start) < BigInt(hazard.minValue)
        ? `START ${hazard.start} is less than MINVALUE ${hazard.minValue} — PostgreSQL rejects this at apply.`
        : `START ${hazard.start} is greater than MAXVALUE ${hazard.maxValue} — PostgreSQL rejects this at apply.`;
    case 'bound-out-of-type-range':
      return `${formatBoundField(hazard.field)} ${hazard.value} is out of range for sequence data type ${hazard.dataType} — PostgreSQL rejects this at apply.`;
    case 'bound-tightened':
      return `${formatBoundField(hazard.field, true)} ${hazard.before} → ${hazard.after} — may fail at apply; PostgreSQL cross-checks the sequence's current value against the tightened bound, and sequence state is not modeled.`;
    case 'table-rewrite':
      return `${hazard.persistence === undefined ? 'SET LOGGED' : 'SET UNLOGGED'} rewrites the table under an ACCESS EXCLUSIVE lock.`;
    case 'generated-column-rewrite':
      return `generated column ${formatEntity(hazard.entity)} is dropped and re-added — the rewrite loses its stored rows.`;
    case 'render-refusal': {
      const entity = hazard.entity;
      if (entity.kind === 'unsupported-declaration') {
        return `${formatDeclaration(entity.declaration)} needs PostgreSQL ${entity.floor} or newer (target ${entity.targetVersion}) — rendering refuses this plan.`;
      }
      if (entity.kind === 'refused-form') {
        return `refused ${formatRefusedForm(entity.form)}: ${entity.detail} — rendering refuses this plan.`;
      }
      if (entity.kind === 'partition-detach') {
        return `DETACH PARTITION ${entity.mode} cannot run inside a transaction — this step stands alone.`;
      }
      const [first, second] = entity.names;
      return `${entity.scope === 'index' ? 'index' : 'constraint'} names ${JSON.stringify(first)} and ${JSON.stringify(second)} would share a ${entity.scope === 'index' ? 'schema-wide' : 'table-scoped'} name — PostgreSQL rejects this at apply; rendering refuses this plan.`;
    }
    default:
      return assertNever(hazard, 'Hazard');
  }
}

/** A bound's keyword: `MINVALUE`/`MAXVALUE` in SQL's spelling, or the diff's prose spelling. */
function formatBoundField(field: 'min' | 'max', prose = false): string {
  if (prose) return field === 'min' ? 'min value' : 'max value';
  return field === 'min' ? 'MINVALUE' : 'MAXVALUE';
}

function formatChange(change: Change): string {
  switch (change.kind) {
    case 'table-added':
      return formatTable('+', change.table);
    case 'table-removed':
      return formatTable('-', change.table);
    case 'table-changed': {
      const lines = [`~ table ${formatIdentity(change.table)}`];
      for (const tableChange of change.changes) {
        lines.push(`    ${formatTableChange(tableChange)}`);
      }
      return lines.join('\n');
    }
    case 'sequence-added':
      return formatSequence('+', change.sequence);
    case 'sequence-removed':
      return formatSequence('-', change.sequence);
    case 'sequence-changed': {
      const lines = [`~ sequence ${formatIdentity(change.sequence)}`];
      for (const field of change.changes) {
        lines.push(`    ${formatSequenceField(field)}`);
      }
      return lines.join('\n');
    }
    case 'view-added':
      return formatView('+', change.view);
    case 'view-removed':
      return formatView('-', change.view);
    case 'view-changed':
      return formatViewChange(change.view, change.changes);
    case 'view-index-added': {
      const owner = change.owner.kind === 'table' ? change.owner.table : change.owner.view;
      return `+ index ${formatIdentity(owner)}: ${formatIndex(change.index)}`;
    }
    case 'view-index-removed': {
      const owner = change.owner.kind === 'table' ? change.owner.table : change.owner.view;
      return `- index ${formatIdentity(owner)}: ${formatIndex(change.index)}`;
    }
    case 'view-index-changed': {
      const owner = change.owner.kind === 'table' ? change.owner.table : change.owner.view;
      return `~ index ${formatIdentity(owner)} ${formatOptional(change.before.name)}: ${formatIndexChanges(
        change.before,
        change.after,
      )}`;
    }
    case 'extension-added':
      return formatExtension('+', change.extension);
    case 'extension-removed':
      return formatExtension('-', change.extension);
    case 'extension-changed':
      return formatExtensionChange(change.extension, change.changes);
    case 'routine-added':
      return formatRoutine('+', change.routine);
    case 'routine-removed':
      return formatRoutine('-', change.routine);
    case 'routine-changed':
      return formatRoutineChange(change.routine, change.changes);
    case 'trigger-added':
      return formatTrigger('+', change.trigger);
    case 'trigger-removed':
      return formatTrigger('-', change.trigger);
    case 'trigger-changed':
      return formatTriggerChange(change.trigger, change.changes);
    case 'rule-added':
      return formatRule('+', change.rule);
    case 'rule-removed':
      return formatRule('-', change.rule);
    case 'rule-changed':
      return formatRuleChange(change.rule, change.changes);
    case 'default-privileges-changed': {
      const afterScopes = new Set(change.after.map(defaultPrivilegeScopeKey));
      return [
        '~ default privileges',
        ...change.before
          .filter((privilege) => !afterScopes.has(defaultPrivilegeScopeKey(privilege)))
          .map((privilege) => `    - ${formatDefaultPrivilege(privilege)}`),
        ...change.after.map((privilege) => `    ${formatDefaultPrivilege(privilege)}`),
      ].join('\n');
    }
    case 'comment-changed':
      return formatCommentChange(change.target, change.before, change.after);
  }
}

/**
 * A table line and its members: columns in stored order, then primary key, foreign keys,
 * unique constraints, check constraints, and indexes, each in the model's order.
 */
function formatTable(sign: string, table: Table): string {
  const lines = [`${sign} table ${formatIdentity(table)}`];
  for (const column of table.columns) lines.push(`    ${formatColumn(column)}`);
  if (table.primaryKey !== undefined) lines.push(`    ${formatPrimaryKey(table.primaryKey)}`);
  for (const foreignKey of table.foreignKeys) lines.push(`    ${formatForeignKey(foreignKey)}`);
  for (const uniqueConstraint of table.uniqueConstraints) {
    lines.push(`    ${formatUniqueConstraint(uniqueConstraint)}`);
  }
  for (const checkConstraint of table.checkConstraints) {
    lines.push(`    ${formatCheckConstraint(checkConstraint)}`);
  }
  for (const exclusionConstraint of table.exclusionConstraints ?? []) {
    lines.push(`    ${formatExclusionConstraint(exclusionConstraint)}`);
  }
  for (const index of table.indexes) lines.push(`    ${formatIndex(index)}`);
  for (const policy of table.policies) lines.push(`    ${formatPolicy(policy)}`);
  if (table.rowLevelSecurity !== undefined) {
    const { enabled, forced } = table.rowLevelSecurity;
    lines.push(`    row-level security enabled ${enabled}, forced ${forced}`);
  }
  if (table.storageParameters !== undefined) {
    lines.push(`    storage parameters ${formatStorageParameters(table.storageParameters)}`);
  }
  if (table.partition !== undefined)
    lines.push(`    partition ${formatPartition(table.partition)}`);
  if (table.partitionOf !== undefined) {
    lines.push(`    partition of ${formatMembership(table.partitionOf)}`);
  }
  if (table.partitionDetach !== undefined) {
    lines.push(
      `    detach from ${formatIdentity(table.partitionDetach.parent)} (${table.partitionDetach.mode})`,
    );
  }
  for (const form of table.unsupportedForms ?? []) {
    lines.push(
      `    refused ${formatRefusedForm(form.form)} at line ${form.position.line}: ${form.detail}`,
    );
  }
  if (table.owner !== undefined) lines.push(`    owner ${formatPresent(table.owner)}`);
  for (const grant of table.privileges ?? []) lines.push(`    grant ${formatGrant(grant)}`);
  return lines.join('\n');
}

/** One member change inside a changed table, in the diff's change vocabulary. */
function formatTableChange(change: TableChange): string {
  switch (change.kind) {
    case 'column-added':
      return `+ column ${formatColumn(change.column)}`;
    case 'column-removed':
      return `- column ${formatColumn(change.column)}`;
    case 'column-changed':
      return formatColumnChange(change.name, change.fields, change.identity);
    case 'primary-key-added':
      return `+ ${formatPrimaryKey(change.primaryKey)}`;
    case 'primary-key-removed':
      return `- ${formatPrimaryKey(change.primaryKey)}`;
    case 'primary-key-changed': {
      const fields: string[] = [];
      if (change.before.deferrable !== change.after.deferrable) {
        fields.push(
          `deferrable ${formatBooleanOptional(change.before.deferrable)} → ${formatBooleanOptional(
            change.after.deferrable,
          )}`,
        );
      }
      if (change.before.initiallyDeferred !== change.after.initiallyDeferred) {
        fields.push(
          `initially deferred ${formatBooleanOptional(
            change.before.initiallyDeferred,
          )} → ${formatBooleanOptional(change.after.initiallyDeferred)}`,
        );
      }
      const sides = `~ primary key ${formatPrimaryKeySide(change.before)} → ${formatPrimaryKeySide(
        change.after,
      )}`;
      return fields.length === 0 ? sides : `${sides}: ${fields.join(', ')}`;
    }
    case 'foreign-key-added':
      return `+ ${formatForeignKey(change.foreignKey)}`;
    case 'foreign-key-removed':
      return `- ${formatForeignKey(change.foreignKey)}`;
    case 'foreign-key-changed': {
      const fields = formatForeignKeyChanges(change.before, change.after);
      if (change.before.enforcement !== change.after.enforcement) {
        fields.push(
          `enforcement ${formatOptional(change.before.enforcement)} → ${formatOptional(
            change.after.enforcement,
          )}`,
        );
      }
      if (change.before.deferrable !== change.after.deferrable) {
        fields.push(
          `deferrable ${formatBooleanOptional(change.before.deferrable)} → ${formatBooleanOptional(
            change.after.deferrable,
          )}`,
        );
      }
      if (change.before.initiallyDeferred !== change.after.initiallyDeferred) {
        fields.push(
          `initially deferred ${formatBooleanOptional(
            change.before.initiallyDeferred,
          )} → ${formatBooleanOptional(change.after.initiallyDeferred)}`,
        );
      }
      const base = `~ foreign key (${change.before.columns.join(', ')}) → ${formatIdentity(
        change.before.referencedTable,
      )}`;
      return fields.length === 0 ? base : `${base}: ${fields.join(', ')}`;
    }
    case 'unique-constraint-added':
      return `+ ${formatUniqueConstraint(change.uniqueConstraint)}`;
    case 'unique-constraint-removed':
      return `- ${formatUniqueConstraint(change.uniqueConstraint)}`;
    case 'unique-constraint-changed': {
      const fields = [
        `name ${formatOptional(change.before.name)} → ${formatOptional(change.after.name)}`,
      ];
      if (change.before.deferrable !== change.after.deferrable) {
        fields.push(
          `deferrable ${formatBooleanOptional(change.before.deferrable)} → ${formatBooleanOptional(
            change.after.deferrable,
          )}`,
        );
      }
      if (change.before.initiallyDeferred !== change.after.initiallyDeferred) {
        fields.push(
          `initially deferred ${formatBooleanOptional(
            change.before.initiallyDeferred,
          )} → ${formatBooleanOptional(change.after.initiallyDeferred)}`,
        );
      }
      return `~ unique constraint (${change.before.columns.join(', ')}): ${fields.join(', ')}`;
    }
    case 'check-constraint-added':
      return `+ ${formatCheckConstraint(change.checkConstraint)}`;
    case 'check-constraint-removed':
      return `- ${formatCheckConstraint(change.checkConstraint)}`;
    case 'check-constraint-changed': {
      const fields = [
        `name ${formatOptional(change.before.name)} → ${formatOptional(change.after.name)}`,
      ];
      if (change.before.enforcement !== change.after.enforcement) {
        fields.push(
          `enforcement ${formatOptional(change.before.enforcement)} → ${formatOptional(
            change.after.enforcement,
          )}`,
        );
      }
      return `~ check constraint (${change.before.expression}): ${fields.join(', ')}`;
    }
    case 'exclusion-constraint-added':
      return `+ ${formatExclusionConstraint(change.exclusionConstraint)}`;
    case 'exclusion-constraint-removed':
      return `- ${formatExclusionConstraint(change.exclusionConstraint)}`;
    case 'exclusion-constraint-changed': {
      const fields = [
        `name ${formatOptional(change.before.name)} → ${formatOptional(change.after.name)}`,
      ];
      if (change.before.accessMethod !== change.after.accessMethod) {
        fields.push(
          `access method ${formatOptional(change.before.accessMethod)} → ${formatOptional(
            change.after.accessMethod,
          )}`,
        );
      }
      if (change.before.where !== change.after.where) {
        fields.push(
          `where ${formatOptional(change.before.where)} → ${formatOptional(change.after.where)}`,
        );
      }
      if (change.before.deferrable !== change.after.deferrable) {
        fields.push(
          `deferrable ${formatBooleanOptional(change.before.deferrable)} → ${formatBooleanOptional(
            change.after.deferrable,
          )}`,
        );
      }
      if (change.before.initiallyDeferred !== change.after.initiallyDeferred) {
        fields.push(
          `initially deferred ${formatBooleanOptional(
            change.before.initiallyDeferred,
          )} → ${formatBooleanOptional(change.after.initiallyDeferred)}`,
        );
      }
      return `~ exclusion constraint (${change.before.elements}): ${fields.join(', ')}`;
    }
    case 'index-added':
      return `+ ${formatIndex(change.index)}`;
    case 'index-removed':
      return `- ${formatIndex(change.index)}`;
    case 'index-changed':
      return `~ index ${formatOptional(change.before.name)}: ${formatIndexChanges(
        change.before,
        change.after,
      )}`;
    case 'policy-added':
      return `+ ${formatPolicy(change.policy)}`;
    case 'policy-removed':
      return `- ${formatPolicy(change.policy)}`;
    case 'policy-changed':
      return `~ policy ${formatPresent(change.before.name)}: ${formatPolicyFields(
        change.before,
      )} → ${formatPolicyFields(change.after)}`;
    case 'row-level-security-changed':
      return (
        `~ row-level security enabled ${formatBooleanOptional(change.before?.enabled)} → ` +
        `${formatBooleanOptional(change.after?.enabled)}, forced ` +
        `${formatBooleanOptional(change.before?.forced)} → ${formatBooleanOptional(
          change.after?.forced,
        )}`
      );
    case 'storage-parameters-changed':
      return `storage parameters ${formatStorageParameters(change.before)} → ${formatStorageParameters(change.after)}`;
    case 'persistence-changed':
      return `persistence ${formatPersistence(change.before)} → ${formatPersistence(change.after)}`;
    case 'partition-changed':
      return `partitioning ${formatPartition(change.before)} → ${formatPartition(change.after)}`;
    case 'partition-membership-changed':
      return `partition of ${formatMembership(change.before)} → ${formatMembership(change.after)}`;
    case 'partition-detach':
      return `detach from ${formatIdentity(change.parent)}${change.mode === undefined ? '' : ` (${change.mode})`}`;
    case 'unsupported-form':
      return `refused ${formatRefusedForm(change.form)} at line ${change.position.line}: ${change.detail}`;
    case 'owner-changed':
      return `owner ${formatOptional(change.before)} → ${formatOptional(change.after)}`;
    case 'privileges-changed':
      return (
        `privileges [${(change.before ?? []).map(formatGrant).join(', ')}] → ` +
        `[${(change.after ?? []).map(formatGrant).join(', ')}]`
      );
  }
}

/**
 * One step's details: the identity and member spellings, plus an `alter-*` step's changed
 * values and a comment step's quoted text; constraint attributes and create-time bodies are
 * carried by the rendered SQL.
 */
function formatStep(step: Step): string {
  switch (step.kind) {
    case 'create-schema':
      return step.schema;
    case 'create-table':
    case 'drop-table':
      return formatIdentity(step.table);
    case 'add-column':
    case 'drop-column':
      return `${formatIdentity(step.table)}.${formatColumn(step.column)}`;
    case 'alter-column':
      return `${formatIdentity(step.table)}.${step.name}: ${formatColumnFields(step.fields)}`;
    case 'drop-not-null':
    case 'add-not-null':
      return step.name === undefined
        ? `${formatIdentity(step.table)}.${step.column}`
        : `${formatIdentity(step.table)}.${step.column} (${step.name})`;
    case 'alter-storage-parameters':
      return `${formatIdentity(step.table)}: storage parameters set [${Object.keys(step.set)
        .sort()
        .map((key) => `${key} = ${step.set[key]}`)
        .join(', ')}] reset [${[...step.reset].sort().join(', ')}]`;
    case 'alter-persistence':
      return `${formatIdentity(step.table)}: persistence ${formatPersistence(step.persistence)}`;
    case 'attach-partition':
      return `${formatIdentity(step.table)}: attach to ${formatIdentity(step.parent)} ${formatBound(step.bound)}`;
    case 'detach-partition':
      return `${formatIdentity(step.table)}: detach from ${formatIdentity(step.parent)} (${step.mode})`;
    case 'alter-partitioning':
      return `${formatIdentity(step.table)}: partitioning ${formatPartition(step.partition)}`;
    case 'refuse-unsupported-form':
      return `${formatUnsupportedFormTarget(step.identity)}: refused ${formatRefusedForm(step.form)} at line ${step.position.line}: ${step.detail}`;
    case 'add-identity':
    case 'drop-identity':
      return `${formatIdentity(step.table)}.${step.name}`;
    case 'alter-identity':
      return `${formatIdentity(step.table)}.${step.name}: ${step.fields
        .map(formatIdentityField)
        .join(', ')}`;
    case 'add-primary-key':
    case 'drop-primary-key':
      return `${formatIdentity(step.table)}: ${formatPrimaryKey(step.primaryKey)}`;
    case 'add-foreign-key':
    case 'drop-foreign-key':
      return `${formatIdentity(step.table)}: ${formatForeignKey(step.foreignKey)}`;
    case 'add-unique-constraint':
    case 'drop-unique-constraint':
      return `${formatIdentity(step.table)}: ${formatUniqueConstraint(step.uniqueConstraint)}`;
    case 'add-check-constraint':
    case 'drop-check-constraint':
      return `${formatIdentity(step.table)}: ${formatCheckConstraint(step.checkConstraint)}`;
    case 'add-exclusion-constraint':
    case 'drop-exclusion-constraint':
      return `${formatIdentity(step.table)}: ${formatExclusionConstraint(step.exclusionConstraint)}`;
    case 'create-index':
    case 'drop-index':
    case 'create-index-concurrently':
    case 'drop-index-concurrently': {
      const owner = step.owner.kind === 'table' ? step.owner.table : step.owner.view;
      return `${formatIdentity(owner)}: ${formatIndex(step.index)}`;
    }
    case 'create-policy':
      return `${formatIdentity(step.table)}: ${formatPolicy(step.policy)}`;
    case 'drop-policy':
      return `${formatIdentity(step.table)}: ${formatPolicy(step.policy)}`;
    case 'alter-policy':
      return `${formatIdentity(step.table)}: ${formatPolicy(step.after)}`;
    case 'alter-row-level-security':
      return `${formatIdentity(step.table)}: row-level security ${step.field} ${formatBooleanOptional(
        step.value,
      )}`;
    case 'create-sequence':
    case 'drop-sequence':
      return formatIdentity(step.sequence);
    case 'alter-sequence':
      return `${formatIdentity(step.sequence)}: ${step.fields.map(formatSequenceField).join(', ')}`;
    case 'create-extension':
    case 'drop-extension':
      return step.extension.name;
    case 'alter-extension':
      return `${step.extension.name}: ${step.fields.map(formatExtensionField).join(', ')}`;
    case 'create-routine':
      return `${formatRoutineSignature(step.routine)}${step.replace === true ? ' (replace)' : ''}`;
    case 'drop-routine':
      return formatRoutineSignature(step.routine);
    case 'create-trigger':
      return `${formatProgrammableIdentity(step.trigger)}: ${step.trigger.timing} ${step.trigger.events.join(' or ')} on ${formatIdentity(step.trigger.table)} execute function ${formatIdentity(step.trigger.function)}()`;
    case 'drop-trigger':
      return formatProgrammableIdentity(step.trigger);
    case 'create-rule':
      return `${formatProgrammableIdentity(step.rule)}: on ${step.rule.event} do ${step.rule.also === true ? 'also' : 'instead'} nothing${step.replace === true ? ' (replace)' : ''}`;
    case 'drop-rule':
      return formatProgrammableIdentity(step.rule);
    case 'create-view':
    case 'replace-view':
    case 'drop-view':
      return formatIdentity(step.view);
    case 'alter-owner':
      return `${formatPrivilegeObject(step.object)}: owner ${formatPresent(step.owner)}`;
    case 'grant':
      return `${formatPrivilegeObject(step.object)}: grant ${formatGrant(step.grant)}`;
    case 'revoke':
      return `${formatPrivilegeObject(step.object)}: revoke ${formatGrant(step.grant)}`;
    case 'alter-default-privileges':
      return `default privileges: ${formatDefaultPrivilege(step.privilege)}`;
    case 'comment':
      return `${formatCommentTarget(step.target)}: ${formatCommentText(step.text)}`;
    default:
      return assertNever(step, 'format step');
  }
}

/** One grant in compact prose: grantee and optional columns, then the declared privileges. */
function formatGrant(grant: Grant): string {
  const privileges = grant.privileges === 'ALL' ? 'ALL' : grant.privileges.join(', ');
  const columns = grant.columns === undefined ? '' : `(${grant.columns.join(', ')})`;
  const option = grant.grantOption === true ? ' with grant option' : '';
  return `${grant.grantee}${columns}: ${privileges}${option}`;
}

/** One routine privilege with its explicit action: `grant` or `revoke`, then the grant. */
function formatRoutinePrivilege(privilege: RoutinePrivilege): string {
  return `${privilege.action} ${formatGrant(privilege)}`;
}

/** The table, sequence, or routine a privilege step addresses. */
function formatPrivilegeObject(object: ObjectPrivilegeTarget): string {
  switch (object.kind) {
    case 'table':
      return `table ${formatIdentity(object.table)}`;
    case 'sequence':
      return `sequence ${formatIdentity(object.sequence)}`;
    case 'routine':
      return `${object.routine.kind} ${formatRoutineSignature(object.routine)}`;
  }
}

/** A default-privilege scope identity, for pairing before and after scopes in the text report. */
function defaultPrivilegeScopeKey(privilege: DefaultPrivilege): string {
  return JSON.stringify([
    privilege.roles ?? null,
    privilege.schemas ?? null,
    privilege.objectType,
    privilege.kind,
  ]);
}

/** One default-privilege scope, with its roles, schemas, action, object type, and grants. */
function formatDefaultPrivilege(privilege: DefaultPrivilege): string {
  const roles = privilege.roles === undefined ? '' : ` for ${privilege.roles.join(', ')}`;
  const schemas = privilege.schemas === undefined ? '' : ` in ${privilege.schemas.join(', ')}`;
  return (
    `${privilege.kind}${roles}${schemas} on ${privilege.objectType}s: ` +
    privilege.grants.map(formatGrant).join('; ')
  );
}

/** `schema.name`, exactly as stored; no SQL quoting. */
function formatIdentity(identity: { readonly schema: string; readonly name: string }): string {
  return `${formatPresent(identity.schema)}.${formatPresent(identity.name)}`;
}

/**
 * A refusal target in the raw CLI spelling: no SQL quoting, exactly as stored. The table variant
 * is `schema.name`; a routine is `schema.name`, and a trigger or rule is `table.name`.
 */
function formatUnsupportedFormTarget(target: UnsupportedFormTarget): string {
  if (!('kind' in target)) return formatIdentity(target);
  switch (target.kind) {
    case 'routine':
      return formatIdentity(target.routine);
    case 'trigger':
      return `${formatIdentity(target.trigger.table)}.${target.trigger.name}`;
    case 'rule':
      return `${formatIdentity(target.rule.table)}.${target.rule.name}`;
    default:
      return assertNever(target, 'UnsupportedFormTarget');
  }
}

/**
 * A column as `<name> <type>` plus, when present, `collation <c>`, `storage <word>`, and
 * `compression <word>`, then ` NOT NULL`, ` DEFAULT <default>`, a compact
 * `generated AS (<expression>) STORED|VIRTUAL` clause for a generated column, and, when it
 * carries one, a compact `identity: GENERATED …` clause naming the generation mode. The
 * identity descriptor's sequence name and options are not spelled out here; a changed
 * column's identity options get their own `identity:` sub-lines.
 */
function formatColumn(column: Column): string {
  const nameAndType = [column.name, formatPresent(column.type)]
    .filter((part) => part !== '')
    .join(' ');
  const clauses: string[] = [];
  if (column.collation !== undefined) clauses.push(`collation ${column.collation}`);
  if (column.storage !== undefined) clauses.push(`storage ${column.storage}`);
  if (column.compression !== undefined) clauses.push(`compression ${column.compression}`);
  if (column.notNull) clauses.push('NOT NULL');
  if (column.default !== undefined) {
    clauses.push(`DEFAULT ${formatPresent(column.default)}`);
  }
  if (column.generated !== undefined) {
    clauses.push(`generated ${formatGenerated(column.generated)}`);
  }
  if (column.identity !== undefined) {
    clauses.push(`identity: GENERATED ${formatGeneration(column.identity.generated)}`);
  }
  return [nameAndType, ...clauses].join(' ');
}

/** `<name> (<cols>)` when named, `(<cols>)` otherwise; how a changed pair prints one side. */
function formatPrimaryKeySide(primaryKey: PrimaryKey): string {
  const name = primaryKey.name === undefined ? '' : `${formatPresent(primaryKey.name)} `;
  return `${name}(${primaryKey.columns.join(', ')})`;
}

/** A primary-key constraint line, named when the payload names it. */
function formatPrimaryKey(primaryKey: PrimaryKey): string {
  return `primary key ${formatPrimaryKeySide(primaryKey)}`;
}

/** A foreign-key constraint line: name, referencing columns, target, referenced columns, actions. */
function formatForeignKey(foreignKey: ForeignKey): string {
  const name = foreignKey.name === undefined ? '' : `${formatPresent(foreignKey.name)} `;
  const columns = foreignKey.columns.join(', ');
  const referencedColumns =
    foreignKey.referencedColumns.length === 0
      ? ''
      : ` (${foreignKey.referencedColumns.join(', ')})`;
  let text = `foreign key ${name}(${columns}) → ${formatIdentity(
    foreignKey.referencedTable,
  )}${referencedColumns}`;
  if (foreignKey.onUpdate !== undefined) text += ` on update ${foreignKey.onUpdate}`;
  if (foreignKey.onDelete !== undefined) text += ` on delete ${foreignKey.onDelete}`;
  return text;
}

/** A unique-constraint line: its name when the payload names it, then its ordered columns. */
function formatUniqueConstraint(uniqueConstraint: UniqueConstraint): string {
  const name =
    uniqueConstraint.name === undefined ? '' : `${formatPresent(uniqueConstraint.name)} `;
  return `unique constraint ${name}(${uniqueConstraint.columns.join(', ')})`;
}

/** A check-constraint line: its name when the payload names it, then its opaque expression. */
function formatCheckConstraint(checkConstraint: CheckConstraint): string {
  const name = checkConstraint.name === undefined ? '' : `${formatPresent(checkConstraint.name)} `;
  return `check constraint ${name}CHECK (${checkConstraint.expression})`;
}

/** An exclusion-constraint line: its name, access method, opaque elements, and clauses. */
function formatExclusionConstraint(exclusionConstraint: ExclusionConstraint): string {
  const name =
    exclusionConstraint.name === undefined ? '' : `${formatPresent(exclusionConstraint.name)} `;
  const accessMethod = exclusionConstraint.accessMethod ?? 'gist';
  const where =
    exclusionConstraint.where === undefined ? '' : ` WHERE ${exclusionConstraint.where}`;
  const deferrable = exclusionConstraint.deferrable === true ? ' DEFERRABLE' : '';
  const deferred = exclusionConstraint.initiallyDeferred === true ? ' INITIALLY DEFERRED' : '';
  return `exclusion constraint ${name}EXCLUDE USING ${accessMethod} (${exclusionConstraint.elements})${where}${deferrable}${deferred}`;
}

/** An index line: `unique` when it is, its name, its ordered elements, then its clauses. */
function formatIndex(index: Index): string {
  const unique = index.unique ? 'unique ' : '';
  const name = index.name === undefined ? '' : `${formatPresent(index.name)} `;
  const include = index.include === undefined ? '' : ` INCLUDE (${index.include.join(', ')})`;
  const where = index.where === undefined ? '' : ` WHERE ${index.where}`;
  return `${unique}index ${name}(${formatIndexElements(index.columns)})${include}${where}`;
}

/** A policy's canonical fields after its name, in declaration order; `PUBLIC` means empty roles. */
function formatPolicyFields(policy: Policy): string {
  const roles = policy.roles.length === 0 ? 'PUBLIC' : policy.roles.join(', ');
  return (
    `${policy.command}, ${policy.permissive ? 'permissive' : 'restrictive'}, roles [${roles}], ` +
    `using ${formatOptional(policy.using)}, with check ${formatOptional(policy.withCheck)}`
  );
}

/** One policy line: its name and every canonical field, with `(none)` for an absent expression. */
function formatPolicy(policy: Policy): string {
  return `policy ${formatPresent(policy.name)}: ${formatPolicyFields(policy)}`;
}

/** The display text of an ordered element list: plain column names and raw expression text. */
function formatIndexElements(elements: readonly IndexElement[]): string {
  return elements
    .map((element) => (typeof element === 'string' ? element : element.expression))
    .join(', ');
}

/** A sequence line and its options: the signed identity, then every option one per line. */
function formatSequence(sign: string, sequence: Sequence): string {
  const lines = [`${sign} sequence ${formatIdentity(sequence)}`];
  lines.push(`    data type ${sequence.dataType}`);
  lines.push(`    increment ${sequence.increment}`);
  lines.push(`    min value ${sequence.minValue}`);
  lines.push(`    max value ${sequence.maxValue}`);
  lines.push(`    start ${sequence.start}`);
  lines.push(`    cache ${sequence.cache}`);
  lines.push(`    cycle ${String(sequence.cycle)}`);
  if (sequence.ownedBy !== undefined) lines.push(`    owned by ${formatOwner(sequence.ownedBy)}`);
  if (sequence.owner !== undefined) lines.push(`    owner ${formatPresent(sequence.owner)}`);
  for (const grant of sequence.privileges ?? []) lines.push(`    grant ${formatGrant(grant)}`);
  return lines.join('\n');
}

/** One changed sequence option, in the diff's fixed order; an absent owner prints `(none)`. */
function formatSequenceField(field: SequenceFieldChange): string {
  switch (field.field) {
    case 'dataType':
      return `data type ${field.before} → ${field.after}`;
    case 'increment':
      return `increment ${field.before} → ${field.after}`;
    case 'minValue':
      return `min value ${formatBoundChange(field.before, field.after, field.converted)}`;
    case 'maxValue':
      return `max value ${formatBoundChange(field.before, field.after, field.converted)}`;
    case 'start':
      return `start ${field.before} → ${field.after}`;
    case 'cache':
      return `cache ${field.before} → ${field.after}`;
    case 'cycle':
      return `cycle ${String(field.before)} → ${String(field.after)}`;
    case 'ownedBy':
      return `owned by ${formatOptionalOwner(field.before)} → ${formatOptionalOwner(field.after)}`;
    case 'owner':
      return `owner ${formatOptional(field.before)} → ${formatOptional(field.after)}`;
    case 'privileges':
      return (
        `privileges [${(field.before ?? []).map(formatGrant).join(', ')}] → ` +
        `[${(field.after ?? []).map(formatGrant).join(', ')}]`
      );
  }
}

/**
 * A view's line: `view <schema>.<name>`; an addition or removal prefixes the change sign, and
 * a changed view's differing fields follow it on their own indented lines.
 */
function formatView(sign: string, view: View): string {
  return `${sign} view ${formatIdentity(view)}`;
}

/** A changed view: the identity line, then one line per differing field in the diff's order. */
function formatViewChange(view: ViewIdentity, changes: readonly ViewFieldChange[]): string {
  const lines = [`~ view ${formatIdentity(view)}`];
  for (const change of changes) lines.push(`    ${formatViewField(change)}`);
  return lines.join('\n');
}

/** A view's output columns as `name type` pairs; an unknown type prints just its name. */
function formatViewColumnList(columns: readonly ViewOutputColumn[] | undefined): string {
  if (columns === undefined || columns.length === 0) return '(none)';
  return columns
    .map((column) => (column.type === '' ? column.name : `${column.name} ${column.type}`))
    .join(', ');
}

/** One changed view field; an absent check option prints `(none)`. */
function formatViewField(field: ViewFieldChange): string {
  switch (field.field) {
    case 'materialized':
      return `materialized ${String(field.before)} → ${String(field.after)}`;
    case 'definition':
      return `definition ${field.before} → ${field.after}`;
    case 'checkOption':
      return `checkOption ${formatOptional(field.before)} → ${formatOptional(field.after)}`;
    case 'columns': {
      const pair = `columns ${formatViewColumnList(field.before)} → ${formatViewColumnList(field.after)}`;
      return field.column === undefined || field.reason === undefined
        ? pair
        : `${pair} (incompatible: ${field.column} ${field.reason})`;
    }
  }
}

/** An extension's line: `extension <name>`; a name is never schema-qualified. */
function formatExtension(sign: string, extension: Extension): string {
  return `${sign} extension ${extension.name}`;
}

/** A changed extension: the identity, then each differing field after `: `. */
function formatExtensionChange(
  extension: ExtensionIdentity,
  changes: readonly ExtensionFieldChange[],
): string {
  return `~ extension ${extension.name}: ${changes.map(formatExtensionField).join(', ')}`;
}

/** One changed extension field; `schema` is the union's only member today. */
function formatExtensionField(field: ExtensionFieldChange): string {
  switch (field.field) {
    case 'schema':
      return `schema ${field.before} → ${field.after}`;
  }
}

/** A routine's signature as the CLI prints it: `schema.name(arg, …)`. */
function formatRoutineSignature(routine: RoutineReference): string {
  return `${formatIdentity(routine)}(${routine.args.join(', ')})`;
}

/** One routine parameter as `mode name type [DEFAULT …]`. */
function formatRoutineArgument(argument: RoutineArgument): string {
  const name = argument.name === undefined ? '' : ` ${argument.name}`;
  const defaultValue = argument.default === undefined ? '' : ` DEFAULT ${argument.default}`;
  return `${argument.mode}${name} ${argument.type}${defaultValue}`;
}

/** A parameter list, `(none)` when absent. */
function formatRoutineArgumentList(parameters: readonly RoutineArgument[] | undefined): string {
  return parameters === undefined || parameters.length === 0
    ? '(none)'
    : parameters.map(formatRoutineArgument).join(', ');
}

/** A routine's line and its modeled fields, one per line. */
function formatRoutine(sign: string, routine: Routine): string {
  const lines = [
    `${sign} ${routine.kind} ${formatRoutineSignature(routine)}`,
    `    returns ${formatOptional(routine.returnType)}`,
    `    parameters ${formatRoutineArgumentList(routine.parameters)}`,
    `    language ${formatOptional(routine.language)}, volatility ${routine.volatility}, strict ${String(
      routine.strict,
    )}, security ${routine.security}, parallel ${routine.parallel}`,
    `    body ${formatPresent(routine.body)}`,
  ];
  for (const key of Object.keys(routine.set ?? {}).sort()) {
    lines.push(`    set ${key} = ${routine.set![key]!}`);
  }
  if (routine.owner !== undefined) lines.push(`    owner ${formatPresent(routine.owner)}`);
  for (const privilege of routine.privileges ?? []) {
    lines.push(`    ${formatRoutinePrivilege(privilege)}`);
  }
  for (const form of routine.unsupportedForms ?? []) {
    lines.push(
      `    refused ${formatRefusedForm(form.form)} at line ${form.position.line}: ${form.detail}`,
    );
  }
  return lines.join('\n');
}

/** A changed routine: the signature line, then one line per differing field. */
function formatRoutineChange(
  routine: RoutineReference,
  changes: readonly RoutineFieldChange[],
): string {
  const lines = [`~ ${routine.kind} ${formatRoutineSignature(routine)}`];
  for (const field of changes) lines.push(`    ${formatRoutineField(field)}`);
  return lines.join('\n');
}

/** One changed routine field; an absent side prints `(none)`. */
function formatRoutineField(field: RoutineFieldChange): string {
  switch (field.field) {
    case 'kind':
      return `kind ${field.before} → ${field.after}`;
    case 'parameters':
      return `parameters ${formatRoutineArgumentList(field.before)} → ${formatRoutineArgumentList(
        field.after,
      )}`;
    case 'body':
      return `body ${formatPresent(field.before)} → ${formatPresent(field.after)}`;
    case 'bodyKind':
      return `body kind ${field.before} → ${field.after}`;
    case 'language':
      return `language ${formatOptional(field.before)} → ${formatOptional(field.after)}`;
    case 'volatility':
      return `volatility ${field.before} → ${field.after}`;
    case 'strict':
      return `strict ${String(field.before)} → ${String(field.after)}`;
    case 'security':
      return `security ${field.before} → ${field.after}`;
    case 'parallel':
      return `parallel ${field.before} → ${field.after}`;
    case 'cost':
      return `cost ${formatOptional(String(field.before))} → ${formatOptional(String(field.after))}`;
    case 'rows':
      return `rows ${formatOptional(String(field.before))} → ${formatOptional(String(field.after))}`;
    case 'support':
      return `support ${formatOptional(field.before)} → ${formatOptional(field.after)}`;
    case 'set':
      return `set ${formatStorageParameters(field.before ?? {})} → ${formatStorageParameters(
        field.after ?? {},
      )}`;
    case 'window':
      return `window ${formatBooleanOptional(field.before)} → ${formatBooleanOptional(field.after)}`;
    case 'leakproof':
      return `leakproof ${formatBooleanOptional(field.before)} → ${formatBooleanOptional(
        field.after,
      )}`;
    case 'returnType':
      return `returns ${formatOptional(field.before)} → ${formatOptional(field.after)}`;
    case 'owner':
      return `owner ${formatOptional(field.before)} → ${formatOptional(field.after)}`;
    case 'privileges':
      return (
        `privileges [${(field.before ?? []).map(formatRoutinePrivilege).join(', ')}] → ` +
        `[${(field.after ?? []).map(formatRoutinePrivilege).join(', ')}]`
      );
  }
}

/** A trigger or rule identity as the CLI prints it: `table.name`. */
function formatProgrammableIdentity(identity: ProgrammableObjectIdentity): string {
  return `${formatIdentity(identity.table)}.${identity.name}`;
}

/** A trigger's line and its definition fields. */
function formatTrigger(sign: string, trigger: Trigger): string {
  const lines = [
    `${sign} trigger ${formatProgrammableIdentity(trigger)}`,
    `    ${trigger.timing} ${trigger.events.join(' or ')} for each ${
      trigger.level === 'row' ? 'row' : 'statement'
    }`,
    `    execute function ${formatIdentity(trigger.function)}()`,
  ];
  if (trigger.columns !== undefined) lines.push(`    update of ${trigger.columns.join(', ')}`);
  if (trigger.when !== undefined) lines.push(`    when (${trigger.when})`);
  if (trigger.constraint === true) lines.push('    constraint');
  if (trigger.comment !== undefined) lines.push(`    comment ${JSON.stringify(trigger.comment)}`);
  for (const form of trigger.unsupportedForms ?? []) {
    lines.push(
      `    refused ${formatRefusedForm(form.form)} at line ${form.position.line}: ${form.detail}`,
    );
  }
  return lines.join('\n');
}

/** A changed trigger: the identity line, then one line per differing field. */
function formatTriggerChange(
  trigger: ProgrammableObjectIdentity,
  changes: readonly TriggerFieldChange[],
): string {
  const lines = [`~ trigger ${formatProgrammableIdentity(trigger)}`];
  for (const field of changes) {
    switch (field.field) {
      case 'timing':
        lines.push(`    timing ${field.before} → ${field.after}`);
        break;
      case 'events':
        lines.push(`    events ${field.before.join(' or ')} → ${field.after.join(' or ')}`);
        break;
      case 'level':
        lines.push(`    level ${formatOptional(field.before)} → ${formatOptional(field.after)}`);
        break;
      case 'function':
        lines.push(`    function ${formatIdentity(field.before)} → ${formatIdentity(field.after)}`);
        break;
      case 'columns':
        lines.push(
          `    columns ${field.before?.join(', ') ?? '(none)'} → ${field.after?.join(', ') ?? '(none)'}`,
        );
        break;
      case 'when':
        lines.push(`    when ${formatOptional(field.before)} → ${formatOptional(field.after)}`);
        break;
      case 'constraint':
        lines.push(
          `    constraint ${formatBooleanOptional(field.before)} → ${formatBooleanOptional(
            field.after,
          )}`,
        );
        break;
    }
  }
  return lines.join('\n');
}

/** A rule's line and its definition fields. */
function formatRule(sign: string, rule: Rule): string {
  const lines = [
    `${sign} rule ${formatProgrammableIdentity(rule)}`,
    `    on ${rule.event} do ${rule.also === true ? 'also' : 'instead'} nothing`,
  ];
  if (rule.where !== undefined) lines.push(`    where ${rule.where}`);
  if (rule.comment !== undefined) lines.push(`    comment ${JSON.stringify(rule.comment)}`);
  for (const form of rule.unsupportedForms ?? []) {
    lines.push(
      `    refused ${formatRefusedForm(form.form)} at line ${form.position.line}: ${form.detail}`,
    );
  }
  return lines.join('\n');
}

/** A changed rule: the identity line, then one line per differing field. */
function formatRuleChange(
  rule: ProgrammableObjectIdentity,
  changes: readonly RuleFieldChange[],
): string {
  const lines = [`~ rule ${formatProgrammableIdentity(rule)}`];
  for (const field of changes) {
    switch (field.field) {
      case 'event':
        lines.push(`    event ${field.before} → ${field.after}`);
        break;
      case 'also':
        lines.push(
          `    also ${formatBooleanOptional(field.before)} → ${formatBooleanOptional(field.after)}`,
        );
        break;
      case 'where':
        lines.push(`    where ${formatOptional(field.before)} → ${formatOptional(field.after)}`);
        break;
    }
  }
  return lines.join('\n');
}

/**
 * A comment change: `+` when the target gains a comment, `-` when it loses one, `~` when the
 * text changes. Each side is `JSON.stringify`-quoted so whitespace and escapes stay visible,
 * and an absent side prints `(none)`.
 */
function formatCommentChange(
  target: CommentTarget,
  before: string | undefined,
  after: string | undefined,
): string {
  const sign = before === undefined ? '+' : after === undefined ? '-' : '~';
  return `${sign} comment on ${formatCommentTarget(target)}: ${formatCommentText(
    before,
  )} → ${formatCommentText(after)}`;
}

/**
 * A comment target's spelling: the `COMMENT ON` object form, then the identity the model
 * carries. A named index's stored name is its identity and is printed when present; an
 * unnamed index is keyed by its structure and its server name is synthesized only at render
 * time. A constraint's stored name is not identity and is not printed.
 */
function formatCommentTarget(target: CommentTarget): string {
  switch (target.kind) {
    case 'table':
      return `table ${formatIdentity(target.table)}`;
    case 'column':
      return `column ${formatIdentity(target.table)}.${target.column}`;
    case 'identity-sequence':
      return target.sequenceName === undefined
        ? `identity column ${formatIdentity(target.table)}.${target.column}`
        : `sequence ${formatIdentity(target.sequenceName)}`;
    case 'not-null':
      return `not-null constraint ${formatIdentity(target.table)}.${target.column.name}`;
    case 'sequence':
      return `sequence ${formatIdentity(target.sequence)}`;
    case 'view':
      return `${target.materialized ? 'materialized view' : 'view'} ${formatIdentity(target.view)}`;
    case 'view-column':
      return `column ${formatIdentity(target.view)}.${target.column}`;
    case 'extension':
      return `extension ${target.extension.name}`;
    case 'index': {
      const unique = target.index.unique ? 'unique ' : '';
      const name = target.index.name === undefined ? '' : ` — ${formatPresent(target.index.name)}`;
      const include =
        target.index.include === undefined ? '' : ` INCLUDE (${target.index.include.join(', ')})`;
      const where = target.index.where === undefined ? '' : ` WHERE ${target.index.where}`;
      return `${unique}index ${formatIdentity(target.table)} (${formatIndexElements(
        target.index.columns,
      )})${include}${where}${name}`;
    }
    case 'primary-key':
      return `primary key ${formatIdentity(target.table)} (${target.primaryKey.columns.join(
        ', ',
      )})`;
    case 'unique-constraint':
      return `unique constraint ${formatIdentity(target.table)} (${target.uniqueConstraint.columns.join(
        ', ',
      )})`;
    case 'check-constraint':
      return `check constraint ${formatIdentity(target.table)} (${
        target.checkConstraint.expression
      })`;
    case 'foreign-key':
      return `foreign key ${formatIdentity(target.table)} (${target.foreignKey.columns.join(
        ', ',
      )}) → ${formatIdentity(target.foreignKey.referencedTable)}`;
    case 'exclusion-constraint':
      return `exclusion constraint ${formatIdentity(target.table)} (${target.exclusionConstraint.elements})`;
    case 'routine':
      return `${target.routine.kind} ${formatRoutineSignature(target.routine)}`;
    case 'trigger':
      return `trigger ${formatProgrammableIdentity(target.trigger)}`;
    case 'rule':
      return `rule ${formatProgrammableIdentity(target.rule)}`;
  }
}

/** A comment's text as a plan line prints it: `JSON.stringify`-quoted, `(none)` when absent. */
function formatCommentText(text: string | undefined): string {
  return text === undefined ? '(none)' : JSON.stringify(text);
}

/**
 * A `minValue`/`maxValue` change; `(converted)` marks a `before` value the engine's type
 * conversion produced rather than one the baseline stated, so the line never presents a
 * converted value as the as-written baseline.
 */
function formatBoundChange(before: string, after: string, converted?: boolean): string {
  return `${before}${converted === true ? ' (converted)' : ''} → ${after}`;
}

/** A sequence owner as `<schema>.<table>.<column>`, names unquoted. */
function formatOwner(owner: SequenceOwner): string {
  return `${formatIdentity(owner.table)}.${owner.column}`;
}

/** An optional sequence owner: the owner, or `(none)`. */
function formatOptionalOwner(owner: SequenceOwner | undefined): string {
  return owner === undefined ? '(none)' : formatOwner(owner);
}

/** A changed column's differing fields, in the diff's order, joined `, `. */
function formatColumnFields(fields: readonly ColumnFieldChange[]): string {
  return fields.map(formatColumnField).join(', ');
}

/** A storage-parameter map as sorted `key = value` prose. */
function formatStorageParameters(parameters: Readonly<Record<string, string>>): string {
  const entries = Object.keys(parameters)
    .sort()
    .map((key) => `${key} = ${parameters[key]}`);
  return entries.length === 0 ? '(none)' : `[${entries.join(', ')}]`;
}

/** One generation descriptor as compact prose. */
function formatGenerated(generated: GeneratedColumn): string {
  return `AS (${generated.expression}) ${generated.stored ? 'STORED' : 'VIRTUAL'}`;
}

/**
 * One column field change; `default`, `notNullName`, `collation`, `storage`, `compression`, and
 * `statisticsTarget` name the absent side `(none)`.
 */
function formatColumnField(field: ColumnFieldChange): string {
  switch (field.field) {
    case 'type':
      return `type ${formatPresent(field.before)} → ${formatPresent(field.after)}`;
    case 'notNull':
      return `not null ${String(field.before)} → ${String(field.after)}`;
    case 'notNullName':
      return `not null name ${formatOptional(field.before)} → ${formatOptional(field.after)}`;
    case 'default':
      return `default ${formatOptional(field.before)} → ${formatOptional(field.after)}`;
    case 'generated':
      return `generated ${formatOptional(
        field.before === undefined ? undefined : formatGenerated(field.before),
      )} → ${formatOptional(field.after === undefined ? undefined : formatGenerated(field.after))}`;
    case 'collation':
      return `collation ${formatOptional(field.before)} → ${formatOptional(field.after)}`;
    case 'storage':
      return `storage ${formatOptional(field.before)} → ${formatOptional(field.after)}`;
    case 'compression':
      return `compression ${formatOptional(field.before)} → ${formatOptional(field.after)}`;
    case 'statisticsTarget': {
      const before = field.before === undefined ? undefined : String(field.before);
      const after = field.after === undefined ? undefined : String(field.after);
      return `statistics target ${formatOptional(before)} → ${formatOptional(after)}`;
    }
  }
}

/**
 * A changed column: the scalar fields on the `~ column` line, then one `identity:` sub-line
 * per identity change. A column whose only change is its identity carries the first identity
 * line on the column line instead, so no line dangles after a colon.
 */
function formatColumnChange(
  name: string,
  fields: readonly ColumnFieldChange[],
  identity: IdentityChange | undefined,
): string {
  const identityLines = identity === undefined ? [] : formatIdentityChange(identity);
  if (fields.length > 0) {
    return [
      `~ column ${name}: ${formatColumnFields(fields)}`,
      ...identityLines.map(indentSubLine),
    ].join('\n');
  }
  const [first, ...rest] = identityLines;
  return [`~ column ${name}: ${first ?? ''}`, ...rest.map(indentSubLine)].join('\n');
}

/** Indents an identity sub-line to sit under the column line it belongs to. */
function indentSubLine(line: string): string {
  return `        ${line}`;
}

/**
 * One identity difference as its `identity:`-prefixed lines: a marker for an addition,
 * removal, or recreation, and one line per differing option in the diff's fixed order.
 */
function formatIdentityChange(change: IdentityChange): string[] {
  switch (change.kind) {
    case 'added':
    case 'removed':
    case 'recreated':
      return [`identity: ${change.kind}`];
    case 'changed':
      return change.fields.map((field) => `identity: ${formatIdentityField(field)}`);
  }
}

/** One changed identity option; `generated` prints SQL's spelling of the mode. */
function formatIdentityField(field: IdentityFieldChange): string {
  switch (field.field) {
    case 'generated':
      return `GENERATED ${formatGeneration(field.before)} → ${formatGeneration(field.after)}`;
    case 'increment':
      return `increment ${field.before} → ${field.after}`;
    case 'minValue':
      return `min value ${formatBoundChange(field.before, field.after, field.converted)}`;
    case 'maxValue':
      return `max value ${formatBoundChange(field.before, field.after, field.converted)}`;
    case 'start':
      return `start ${field.before} → ${field.after}`;
    case 'cache':
      return `cache ${field.before} → ${field.after}`;
    case 'cycle':
      return `cycle ${String(field.before)} → ${String(field.after)}`;
  }
}

/** The SQL spelling of a generation mode, which the model stores in words. */
function formatGeneration(generation: IdentityGeneration): string {
  return generation === 'always' ? 'ALWAYS' : 'BY DEFAULT';
}

/**
 * A changed foreign-key pair's differing fields — name, referenced columns, `ON UPDATE`,
 * `ON DELETE`, in that order. The pairing identity (referencing columns → referenced table)
 * anchors the line and is never repeated here.
 */
function formatForeignKeyChanges(before: ForeignKey, after: ForeignKey): string[] {
  const fields: string[] = [];
  if (before.name !== after.name) {
    fields.push(`name ${formatOptional(before.name)} → ${formatOptional(after.name)}`);
  }
  if (!sameStrings(before.referencedColumns, after.referencedColumns)) {
    fields.push(
      `referenced columns (${before.referencedColumns.join(
        ', ',
      )}) → (${after.referencedColumns.join(', ')})`,
    );
  }
  if (before.onUpdate !== after.onUpdate) {
    fields.push(`on update ${formatOptional(before.onUpdate)} → ${formatOptional(after.onUpdate)}`);
  }
  if (before.onDelete !== after.onDelete) {
    fields.push(`on delete ${formatOptional(before.onDelete)} → ${formatOptional(after.onDelete)}`);
  }
  return fields;
}

/**
 * A changed index pair's differing fields — `unique`, `columns`, `include`, then `where`, in
 * that order, joined `, `. The pairing identity (the name) anchors the line and is never
 * repeated here; `concurrently` is apply metadata and never a difference.
 */
function formatIndexChanges(before: Index, after: Index): string {
  const fields: string[] = [];
  if (before.unique !== after.unique) {
    fields.push(`unique ${String(before.unique)} → ${String(after.unique)}`);
  }
  if (
    before.columns.length !== after.columns.length ||
    before.columns.some(
      (element, position) =>
        serializeIndexElement(element) !== serializeIndexElement(after.columns[position]!),
    )
  ) {
    fields.push(
      `columns (${formatIndexElements(before.columns)}) → (${formatIndexElements(after.columns)})`,
    );
  }
  if (
    before.include?.join('\u0000') !== after.include?.join('\u0000') ||
    before.include?.length !== after.include?.length
  ) {
    fields.push(
      `include (${before.include?.join(', ') ?? 'none'}) → (${after.include?.join(', ') ?? 'none'})`,
    );
  }
  if (before.where !== after.where) {
    fields.push(`where ${before.where ?? '(none)'} → ${after.where ?? '(none)'}`);
  }
  return fields.join(', ');
}

/** The effective persistence word: absent means `LOGGED`, PostgreSQL's default. */
function formatPersistence(persistence: TablePersistence | undefined): string {
  return persistence ?? 'logged';
}

/** An empty string prints as `""`; any other value passes through. Absence is a call-site concern. */
function formatPresent(value: string): string {
  return value === '' ? '""' : value;
}

/** The value when present, `(none)` when the payload omits it. */
function formatOptional(value: string | undefined): string {
  return value === undefined ? '(none)' : formatPresent(value);
}

/** A boolean as stored, `(none)` when the payload omits it. */
function formatBooleanOptional(value: boolean | undefined): string {
  return value === undefined ? '(none)' : String(value);
}

/** Whether two column-name arrays hold exactly the same names in the same order. */
function sameStrings(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((value, index) => value === right[index]);
}
