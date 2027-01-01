import type { SourcePosition } from './diagnostic.ts';
import type {
  ProgrammableObjectIdentity,
  RoutineIdentity,
  SequenceDataType,
  SequenceIdentity,
  TableIdentity,
  TablePersistence,
} from './model.ts';

/**
 * Plan hazards — what could hurt when a migration plan is applied.
 *
 * A hazard is a fact about the plan, not an instruction: analysis never changes steps. The hazard
 * union carries nine kinds: seven inside the three named families — the five definite kinds
 * (self-inconsistent targets PostgreSQL rejects at apply regardless of stored state), the
 * state-dependent `bound-tightened` (a tightened bound cross-checked against unmodeled sequence
 * state at apply, so it may fail), and the certain-cost `table-rewrite` (`SET LOGGED` /
 * `SET UNLOGGED` rewrites the table under an ACCESS EXCLUSIVE lock — neither a rejection nor a
 * may-fail) — plus two family-independent kinds with no family assignment,
 * `generated-column-rewrite` (a destructive rewrite that loses stored rows) and `render-refusal`.
 * `render-refusal` is a render-guard refusal surfaced as a hazard kind, not a fourth family: it
 * covers a `name-collision` (two claims occupy one index or constraint name), an
 * `unsupported-declaration` (a declaration form newer than the declared target's PostgreSQL
 * floor), a `refused-form` (a source DDL form the importer refused by name on a table, routine,
 * trigger, or rule), and a `partition-detach` whose `CONCURRENTLY` or `FINALIZE` mode makes it
 * non-transactional; the renderer refuses a refused form before emitting SQL and runs a
 * non-transactional detach outside a wrapper. The canonical enumeration is in
 * [docs/plans/hazards.md](../../../docs/plans/hazards.md).
 *
 * Every hazard carries `step`: the index into `Plan.steps` of the step that carries it, and
 * `entity`: the sequence, identity column, generated column, table, name collision, unsupported
 * declaration, refused form, or non-transactional detach the hazard belongs to.
 */
export type Hazard =
  /** The target's `INCREMENT BY 0` — PostgreSQL rejects it at apply (`INCREMENT must not be zero`). */
  | {
      readonly kind: 'increment-zero';
      readonly step: number;
      readonly entity: HazardEntity;
      readonly increment: string;
    }
  /** The target's `CACHE` is zero or negative — PostgreSQL rejects it at apply. */
  | {
      readonly kind: 'cache-nonpositive';
      readonly step: number;
      readonly entity: HazardEntity;
      readonly cache: string;
    }
  /** The target's `MINVALUE >= MAXVALUE` — PostgreSQL rejects it at apply. */
  | {
      readonly kind: 'bounds-inverted';
      readonly step: number;
      readonly entity: HazardEntity;
      readonly minValue: string;
      readonly maxValue: string;
    }
  /** The target's `START` falls outside `[MINVALUE, MAXVALUE]` — PostgreSQL rejects it at apply. */
  | {
      readonly kind: 'start-out-of-bounds';
      readonly step: number;
      readonly entity: HazardEntity;
      readonly start: string;
      readonly minValue: string;
      readonly maxValue: string;
    }
  /** A target bound falls outside the sequence's data type range — PostgreSQL rejects it at apply. */
  | {
      readonly kind: 'bound-out-of-type-range';
      readonly step: number;
      readonly entity: HazardEntity;
      readonly dataType: SequenceDataType;
      readonly field: 'min' | 'max';
      readonly value: string;
    }
  /**
   * The target tightens a bound below the baseline's — the stored value is cross-checked at
   * apply and is not modeled, so the migration may fail.
   */
  | {
      readonly kind: 'bound-tightened';
      readonly step: number;
      readonly entity: HazardEntity;
      readonly field: 'min' | 'max';
      readonly before: string;
      readonly after: string;
    }
  /**
   * The target's persistence flip: `SET LOGGED` / `SET UNLOGGED` rewrites the table and takes
   * an ACCESS EXCLUSIVE lock at apply. A certain cost — neither a rejection nor state-dependent.
   */
  | {
      readonly kind: 'table-rewrite';
      readonly step: number;
      readonly entity: HazardEntity;
      readonly persistence?: TablePersistence;
    }
  /**
   * A column's generation expression differs between the models, so the plan drops and re-adds
   * the column — a destructive rewrite that loses its stored rows. The hazard attaches to the
   * `drop-column` step; the render guard may additionally refuse when modeled dependents would
   * be dropped with it and are not re-created by the same plan.
   */
  | {
      readonly kind: 'generated-column-rewrite';
      readonly step: number;
      readonly entity: Extract<HazardEntity, { readonly kind: 'generated-column' }>;
    }
  /**
   * The plan's name claims collide in a render guard namespace, one of its step-backed
   * declarations needs a newer PostgreSQL than the declared target, a source form was refused by
   * name, or a detach must run outside a transaction. A name collision carries the later
   * colliding step and both claimants' names; an unsupported declaration carries the step that
   * declares it, the declaration form, and the target and floor majors; a refused form carries
   * the marker verbatim; a non-transactional detach carries its mode. `compare` can report any of
   * these facts without rendering.
   */
  | {
      readonly kind: 'render-refusal';
      readonly step: number;
      readonly entity: Extract<
        HazardEntity,
        {
          readonly kind:
            'name-collision' | 'unsupported-declaration' | 'refused-form' | 'partition-detach';
        }
      >;
    };

/**
 * A declaration form whose PostgreSQL floor the declared target does not reach. The same five
 * forms the postgres collector reports; kept here as a plain string union so core stays
 * framework-free ([ADR 0005](../../../docs/adr/0005-framework-free-core.md)).
 */
export type UnsupportedDeclarationForm =
  | 'named-not-null'
  | 'named-not-null-drop'
  | 'not-null-comment'
  | 'not-enforced'
  | 'explicit-compression';

/**
 * The identity key a refused form's hazard entity carries: exactly one of `table`, `routine`,
 * `trigger`, or `rule`. The table key keeps its original top-level spelling, so existing
 * table-refusal hazard JSON is byte-identical; the programmable families nest their identity
 * under their own key.
 */
export type RefusedFormIdentity =
  | { readonly table: TableIdentity }
  | { readonly routine: RoutineIdentity }
  | { readonly trigger: ProgrammableObjectIdentity }
  | { readonly rule: ProgrammableObjectIdentity };

/**
 * The model entity a hazard belongs to: a sequence, identified by schema and name; an identity
 * column, identified by its table and column name; a table, identified by schema and name; a name
 * collision, identified by its guard scope (schema-wide index or table-scoped constraint), the
 * schema, an optional table, and the two clashing claims' names in earlier-then-later order; an
 * unsupported declaration, identified by its schema, optional table, form, declared target major,
 * and the major its form first needs; a refused form, identified by exactly one target identity
 * (table, routine, trigger, or rule), its form, exact detail, and source position; or a
 * non-transactional detach, identified by its table and mode. Structured rather than a display
 * label so identities carrying dots or other punctuation stay unambiguous.
 */
export type HazardEntity =
  | { readonly kind: 'sequence'; readonly sequence: SequenceIdentity }
  | { readonly kind: 'identity-column'; readonly table: TableIdentity; readonly column: string }
  | { readonly kind: 'generated-column'; readonly table: TableIdentity; readonly column: string }
  | { readonly kind: 'table'; readonly table: TableIdentity }
  | {
      readonly kind: 'name-collision';
      readonly scope: 'index' | 'constraint';
      readonly schema: string;
      readonly table?: string;
      readonly names: readonly [string, string];
    }
  | {
      readonly kind: 'unsupported-declaration';
      readonly schema: string;
      readonly table?: string;
      readonly declaration: UnsupportedDeclarationForm;
      readonly targetVersion: number;
      readonly floor: number;
    }
  | ({
      readonly kind: 'refused-form';
      readonly form: string;
      readonly detail: string;
      readonly position: SourcePosition;
    } & RefusedFormIdentity)
  | {
      readonly kind: 'partition-detach';
      readonly table: TableIdentity;
      readonly mode: 'concurrently' | 'finalize';
    };
