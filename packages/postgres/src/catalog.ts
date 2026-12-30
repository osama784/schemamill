/**
 * Live catalog reads: the `CatalogReader` seam binding for a live PostgreSQL server.
 *
 * The transport is the `psql` binary — the live harness's choice, so no client-library
 * dependency is added. One `-c` batch carries one `SELECT` returning one `json` document with
 * the `tables`, `columns`, `primaryKeys`, `indexes`, `constraints`, `notNullConstraints`,
 * `sequences`, `views`, `extensions`, `routines`, `triggers`, `rules`, and `policies` sections
 * plus a `detected_major` envelope key; `psql`
 * runs a single `-c` batch as one implicit transaction, so the sections share one snapshot. The child
 * environment's `PGOPTIONS` sets `search_path=''` — the congruence with `pg_dump`, which
 * reads the catalog under the same empty path, so `format_type`'s spelling matches the dumped
 * DDL — and `default_transaction_read_only=on` as read-only posture. The read itself is the
 * single `SELECT`, so nothing about it writes; PostgreSQL 13 or newer is assumed (the
 * harness's own floor: `pg_attrdef`, `pg_collation`, and `format` all exist there).
 * `attcompression` exists only from PostgreSQL 14, so it is read through the row's `jsonb`
 * form: on 13 the key is absent and the column reports no explicit compression. A column's
 * default expression reads through `pg_attrdef` and `pg_get_expr`, and its explicit
 * collation's qualified name is assembled in SQL from `pg_collation` and the collation's
 * namespace with `format('%I.%I', …)` — `quote_ident`'s quoting, the spelling `pg_dump`
 * writes — with NULL standing for the model's absent state in both reads.
 *
 * Failure handling is a split. Transport failures (spawn error, non-zero exit, unparseable
 * JSON output) and any violation of the `SELECT`'s own payload contract — a missing or
 * wrong-typed field, an unknown or duplicate relation, orphan column, primary-key, index,
 * constraint, not-null, sequence, or policy rows, a duplicate `(schema, table, conname)`
 * constraint row, a duplicate not-null row for one column, a duplicate policy name per table,
 * a duplicate extension row, a NUL in an
 * extension comment, a row-shape violation against its constraint
 * kind, a primary key whose rows disagree, a not-null row whose column is not read or not
 * `NOT NULL`, an unknown storage or compression letter behind an explicit setting, an index
 * definition that does not parse to one `CREATE INDEX`, an owner column missing from an
 * otherwise-read table, or an identity attachment that is missing, duplicated, or on a
 * non-identity or non-integer column — throw an `Error` carrying the reason.
 * Diagnostics are only for sane-but-deferred catalog state: a partitioned relation is skipped
 * and named, temporary persistence is flagged on an imported table, generation — the column
 * feature the model does not carry — is flagged and named, a sequence owned by an unread
 * relation is skipped and named, ordinary sequence persistence is flagged and named while the
 * sequence still maps, identity sequence persistence differing from its table's is flagged and
 * named while the identity still attaches, the constraint attributes the model does not carry
 * are flagged and named, an exclusion constraint is
 * skipped whole, and an index outside the importer's envelope or not valid and ready is
 * skipped and named while one on a non-default tablespace is kept and flagged. The programmable
 * sections name and skip aggregates, window functions, SQL-standard bodies, and triggers or
 * rules on partitioned, partition, or foreign targets; a trigger or rule on a view keeps the
 * importer's refusal on its draft, and an action-bearing rule or one refused option is flagged
 * with the importer's own wording. The one soft
 * envelope field is `detected_major`: a missing or non-integer value flags that version-sensitive
 * guidance cannot be determined, and a major below the supported floor reports an error, neither
 * failing the one-snapshot read. Every diagnostic keeps the import module's grammar: `object` is `<schema>.<table>` — for an index
 * or sequence finding, `<schema>.<indexName>` or `<schema>.<sequenceName>`, for an
 * identity-persistence flag `<schema>.<table>`, and for an exclusion skip
 * `<schema>.<table>` (the owning table) — and the column or object, when relevant, is named in `message`;
 * `position` is never set.
 *
 * The live read, `introspectLive`, adds the connected server's detected major to the model and
 * diagnostics; it and its result type `LiveCatalogRead` are re-exported from `index.ts` alongside
 * the seam binding. The pure half, `mapCatalog`, and the recorded-output seam,
 * `introspectLiveWith`, are exported for the unit suite but deliberately absent from the barrel.
 */

import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

import type {
  CatalogReader,
  CheckConstraint,
  Column,
  ColumnCompression,
  ColumnStorage,
  ConstraintEnforcement,
  Diagnostic,
  ExclusionConstraint,
  Extension,
  ForeignKey,
  Identity,
  IdentityGeneration,
  Index,
  Model,
  Policy,
  PolicyCommand,
  PrimaryKey,
  ProgrammableUnsupportedForm,
  ReadResult,
  Routine,
  RoutinePrivilege,
  Rule,
  Sequence,
  SequenceDataType,
  SequenceOwner,
  SourcePosition,
  Table,
  TableIdentity,
  TablePersistence,
  Trigger,
  UniqueConstraint,
  View,
  ViewCheckOption,
  ViewDependency,
  ViewIdentity,
  ViewOutputColumn,
} from '@schemamill/core';
import {
  canonicalIntType,
  canonicalPolicies,
  canonicalRoutinePrivileges,
  canonicalRowLevelSecurity,
  effectiveIdentity,
  effectiveSequence,
} from '@schemamill/core';
import { parse, type IndexStmt } from 'libpg-query';

import {
  checkConstraintStructureKey,
  classifyIndexEnvelope,
  type ExclusionDefinition,
  importDump,
  parseExclusionDefinition,
  foreignKeyStructureKey,
  indexStructureKey,
  normalizeSourceText,
  referentialAction,
  uniqueConstraintStructureKey,
} from './import.ts';
import {
  synthesizedCheckConstraintName,
  synthesizedExclusionConstraintName,
  synthesizedForeignKeyName,
  synthesizedIndexName,
  synthesizedNotNullName,
  synthesizedPrimaryKeyName,
  synthesizedUniqueConstraintName,
} from './names.ts';
import { prepareConnection } from './transport.ts';

const execFileAsync = promisify(execFile);

/** A local, writable view of a readonly payload, used while canonicalizing. */
type Mutable<Payload> = { -readonly [Key in keyof Payload]: Payload[Key] };

/** The cap on `psql` output; large-catalog streaming is deferred. */
const MAX_OUTPUT_BYTES = 64 * 1024 * 1024;

/** The child environment's startup options: empty `search_path` congruence, read-only posture. */
const CHILD_PGOPTIONS = '-c search_path= -c default_transaction_read_only=on';

/**
 * The one read: a single `json` document with the tables, columns, primary keys, indexes,
 * constraints, sequences, and views sections of every user schema, system schemas excluded,
 * and the `extensions` section of the whole database.
 * Tables carry what the deferred-states pass needs (`relkind`, `relispartition`,
 * `relpersistence`) and the row-level-security flags (`relrowsecurity`, `relforcerowsecurity`);
 * the `policies` section reads ordinary non-partitioned relations' `pg_policy` rows with
 * `pg_get_expr` clause text and `polroles` role names in array order (`PUBLIC` for OID 0),
 * excluding extension-member relations and extension-member policy rows; columns are read
 * for ordinary tables only, in attribute order, with the type spelling `format_type` gives,
 * the `pg_attrdef` default expression `pg_get_expr` renders (null when there is none), the
 * explicit collation's `pg_dump` spelling (`format('%I.%I', …)` over `pg_collation` and its
 * namespace, null when the collation is the type's), and the `attstorage`/`typstorage`/
 * `attcompression` letters the explicit-only gates compare; primary-key rows carry the
 * constraint name, the key position, the column name, the constraint's deferrability and
 * temporal flags, its `pg_constraint` object description, and the backing index relation's
 * name and `pg_class` object description; index rows are read for ordinary
 * tables only, one row per index, carrying the table identification, the stored name, the
 * `pg_get_indexdef` definition, the valid and ready flags, the tablespace name (null for the
 * default), and the index relation's `pg_class` object description; `constraints` rows are
 * uniform over the unique, check, foreign-key, and exclusion kinds — every key is emitted and
 * the keys a kind does not use are null — with the constraint's `pg_constraint` object
 * description and, for a unique constraint, the backing index relation's name and its
 * `pg_class` object description; and `notNullConstraints` rows carry PostgreSQL 18's named
 * not-null constraints (empty before 18). Constraint-backed indexes are excluded from the
 * `indexes` section in SQL: a primary-key, unique, or exclusion constraint consumes the index
 * its `conindid` names, mirroring the dump importer's `USING INDEX` rule, and the model has no
 * index slot for it, so its description is read through the constraint row and flagged
 * instead of modeled. The `contype` filter is what keeps a
 * foreign key's `conindid` — the referenced table's index, possibly a standalone unique index
 * on the same table — from matching; the `conrelid` comparison beside it is a planner aid, not
 * the guard, and the `constraints` row's CASE guard keeps a non-unique row's join from naming
 * that index. The section predicates (`conrelid <> 0`, `conislocal`, `conparentid = 0`,
 * `relkind = 'r'`, `NOT relispartition`, the tables block's namespace exclusions) keep domain
 * constraints, constraint triggers, inherited copies, and partitioned relations out. Catalog
 * columns newer than the 13 floor are read through the row's `jsonb` form with coalesced
 * defaults — `conenforced` (18; `true`), `conperiod` (18; `false`), `confdelsetcols` (15;
 * empty), and `indnullsnotdistinct` (15; `false`) — so the query parses and runs on PostgreSQL
 * 13. Every section orders deterministically for the payload, but the mapper does not depend on
 * row order.
 *
 * The `sequences` section reads every sequence relation in the same schema scope. Each row
 * carries `pg_sequence`'s declared options as exact decimal text (never a JSON number, so a
 * bigint bound survives the trip), the relation's persistence, the optional owning column
 * that `pg_depend` names: `deptype 'a'` is `OWNED BY`, `'i'` is an identity column's internal
 * sequence. Every owner-side join is a left join, so a standalone sequence carries nulls there
 * and does not multiply; the inner `pg_sequence` join follows `relkind = 'S'`.
 *
 * The `views` section reads every view and materialized view in the same schema scope, with
 * `pg_get_viewdef`'s definition text, the `check_option` reloption decoded to the model's
 * `local`/`cascaded` spelling (null when absent), the relation's object description, and its
 * output columns from `pg_attribute` in `attnum` order with `format_type`'s type text. A
 * materialized view cannot carry a check option; the mapper refuses one defensively.
 *
 * The `extensions` section reads every installed extension, built-ins included — the mapper
 * owns that policy: like `pg_dump`'s `g_last_builtin_oid = FirstNormalObjectId - 1`, it keeps
 * only rows above OID 16383. Each row carries `extension.oid::text` as canonical decimal text,
 * the extension name, its install schema, and the extension's `pg_extension` object
 * description. Extensions are not schema objects in the `pg_catalog`/`pg_%` sense, so the read
 * applies no namespace exclusion; the mapper returns the rows in name-only order.
 *
 * The `routines`, `triggers`, and `rules` sections read the programmable families the model
 * carries (ADR 0061). A routine row is a `pg_proc` entry in the same schema scope carrying its
 * kind, the canonical DDL `pg_get_functiondef` deparses, its owner, its ACL exploded one
 * privilege per row plus whether the ACL is the default (NULL), whether it has a SQL-standard
 * body (read through the row's `jsonb` form, since `prosqlbody` exists only from PostgreSQL 14),
 * and its comment. The read covers all four `pg_proc` kinds so aggregates and window functions
 * can be named and skipped, never modeled: only functions and procedures enter the model.
 * Trigger rows carry `pg_get_triggerdef`'s DDL and the target relation's kind; rule rows carry
 * `pg_get_ruledef`'s. Both exclude internal triggers (`tgisinternal`) and view `_RETURN` rules
 * (the `views` section already models them). Every member-object section — `tables`, `columns`,
 * `primaryKeys`, `constraints`, `notNullConstraints`, `indexes`, `sequences`, `views`,
 * `routines`, `policies`, `triggers`, and `rules` — excludes extension members and their
 * member-owned child rows, which the dump importer never sees either: a `pg_depend` row with
 * `deptype = 'e'` on the object itself or on its owning relation (PostgreSQL tags the relation,
 * not the columns, constraints, indexes, policies, triggers, or rules that hang off it; a
 * policy is also excluded when its own `pg_policy` row is an extension member). The `extensions`
 * section is not
 * filtered: it reads installed extensions, not their members. Decompiled DDL is canonical, not
 * byte-identical to author input: the mapper runs each definition through the same dump importer,
 * so the model keeps the
 * importer's normalized meaning, and then attaches the owner, ACL, and comment the catalog
 * read supplies.
 *
 * One envelope key is not a section: `detected_major` is computed inside the same `SELECT` from
 * `current_setting('server_version_num')::int / 10000`, so detection needs no second `psql` batch
 * and no separate connection. It is guidance only — it never overrides the declared target.
 *
 * The comment columns are the PostgreSQL catalog's own: `obj_description` for a table,
 * sequence, view, or index (`pg_class`), for a primary key's or unique constraint's backing
 * index (`pg_class`, read through the constraint row), for a primary key or constraint
 * (`pg_constraint`), for an extension (`pg_extension`), for a routine (`pg_proc`), a trigger
 * (`pg_trigger`), or a rule (`pg_rewrite`), and `col_description` for a column.
 * Null means the object carries no comment; a server comment is never empty (PostgreSQL
 * deletes on empty). A primary key's description and its backing index's name and description
 * repeat on every key row, and the mapper requires the rows to agree.
 */
/**
 * The one catalog `SELECT` the live read runs. Exported for the unit test suite only; the barrel
 * does not expose it (same precedent as `introspectLiveWith`).
 */
export const CATALOG_SQL = `
SELECT json_build_object(
  'tables', COALESCE((
    SELECT json_agg(row_to_json(table_row))
    FROM (
      SELECT
        namespace.nspname AS schema,
        relation.relname AS name,
        relation.relkind AS relkind,
        relation.relispartition AS relispartition,
        relation.relpersistence AS relpersistence,
        relation.relrowsecurity AS "relrowsecurity",
        relation.relforcerowsecurity AS "relforcerowsecurity",
        pg_catalog.obj_description(relation.oid, 'pg_class') AS comment
      FROM pg_catalog.pg_class AS relation
      JOIN pg_catalog.pg_namespace AS namespace ON namespace.oid = relation.relnamespace
      WHERE relation.relkind IN ('r', 'p')
        AND namespace.nspname NOT IN ('pg_catalog', 'information_schema')
        AND namespace.nspname NOT LIKE 'pg\\_%'
        AND NOT EXISTS (
          SELECT 1 FROM pg_catalog.pg_depend AS dependency
          WHERE dependency.classid = 'pg_class'::regclass
            AND dependency.objid = relation.oid
            AND dependency.deptype = 'e'
        )
      ORDER BY namespace.nspname, relation.relname
    ) AS table_row
  ), '[]'::json),
  -- Policies on ordinary, non-partitioned relations; extension members are excluded on both
  -- the owning relation and the policy row itself.
  'policies', COALESCE((
    SELECT json_agg(row_to_json(policy_row))
    FROM (
      SELECT
        namespace.nspname AS schema,
        relation.relname AS "tableName",
        policy.polname AS "policyName",
        policy.polcmd::text AS command,
        policy.polpermissive AS permissive,
        COALESCE((
          SELECT json_agg(
            CASE WHEN r = 0::oid THEN 'PUBLIC'
                 ELSE pg_catalog.pg_get_userbyid(r) END
            ORDER BY ord
          )
          FROM unnest(policy.polroles) WITH ORDINALITY AS t(r, ord)
        ), '[]'::json) AS roles,
        pg_catalog.pg_get_expr(policy.polqual, policy.polrelid) AS "using",
        pg_catalog.pg_get_expr(policy.polwithcheck, policy.polrelid) AS "withCheck"
      FROM pg_catalog.pg_policy AS policy
      JOIN pg_catalog.pg_class AS relation ON relation.oid = policy.polrelid
      JOIN pg_catalog.pg_namespace AS namespace ON namespace.oid = relation.relnamespace
      WHERE relation.relkind = 'r'
        AND NOT relation.relispartition
        AND namespace.nspname NOT IN ('pg_catalog', 'information_schema')
        AND namespace.nspname NOT LIKE 'pg\\_%'
        AND NOT EXISTS (
          SELECT 1 FROM pg_catalog.pg_depend AS dependency
          WHERE dependency.classid = 'pg_class'::regclass
            AND dependency.objid = relation.oid
            AND dependency.deptype = 'e'
        )
        AND NOT EXISTS (
          SELECT 1 FROM pg_catalog.pg_depend AS dependency
          WHERE dependency.classid = 'pg_catalog.pg_policy'::regclass
            AND dependency.objid = policy.oid
            AND dependency.deptype = 'e'
        )
      ORDER BY namespace.nspname, relation.relname, policy.polname
    ) AS policy_row
  ), '[]'::json),
  'columns', COALESCE((
    SELECT json_agg(row_to_json(column_row))
    FROM (
      SELECT
        namespace.nspname AS schema,
        relation.relname AS "tableName",
        attribute.attnum AS attnum,
        attribute.attname AS name,
        pg_catalog.format_type(attribute.atttypid, attribute.atttypmod) AS type,
        attribute.attnotnull AS attnotnull,
        attribute.attidentity AS attidentity,
        attribute.attgenerated AS attgenerated,
        attribute.atthasdef AS atthasdef,
        pg_catalog.pg_get_expr(attrdef.adbin, attrdef.adrelid) AS "default",
        attribute.attcollation::bigint AS attcollation,
        attribute_type.typcollation::bigint AS typcollation,
        CASE
          WHEN attribute.attcollation <> 0
            AND attribute.attcollation <> attribute_type.typcollation
          THEN pg_catalog.format('%I.%I', collation_namespace.nspname, collation_row.collname)
        END AS collation,
        attribute.attstorage AS attstorage,
        attribute_type.typstorage AS typstorage,
        COALESCE(to_jsonb(attribute) ->> 'attcompression', '') AS attcompression,
        attribute.attstattarget AS attstattarget,
        pg_catalog.col_description(attribute.attrelid, attribute.attnum) AS comment
      FROM pg_catalog.pg_class AS relation
      JOIN pg_catalog.pg_namespace AS namespace ON namespace.oid = relation.relnamespace
      JOIN pg_catalog.pg_attribute AS attribute ON attribute.attrelid = relation.oid
      LEFT JOIN pg_catalog.pg_type AS attribute_type ON attribute_type.oid = attribute.atttypid
      LEFT JOIN pg_catalog.pg_attrdef AS attrdef
        ON attrdef.adrelid = attribute.attrelid
       AND attrdef.adnum = attribute.attnum
      LEFT JOIN pg_catalog.pg_collation AS collation_row
        ON collation_row.oid = attribute.attcollation
      LEFT JOIN pg_catalog.pg_namespace AS collation_namespace
        ON collation_namespace.oid = collation_row.collnamespace
      WHERE relation.relkind = 'r'
        AND NOT relation.relispartition
        AND namespace.nspname NOT IN ('pg_catalog', 'information_schema')
        AND namespace.nspname NOT LIKE 'pg\\_%'
        AND attribute.attnum > 0
        AND NOT attribute.attisdropped
        AND NOT EXISTS (
          SELECT 1 FROM pg_catalog.pg_depend AS dependency
          WHERE dependency.classid = 'pg_class'::regclass
            AND dependency.objid = relation.oid
            AND dependency.deptype = 'e'
        )
      ORDER BY namespace.nspname, relation.relname, attribute.attnum
    ) AS column_row
  ), '[]'::json),
  'primaryKeys', COALESCE((
    SELECT json_agg(row_to_json(key_row))
    FROM (
      SELECT
        namespace.nspname AS schema,
        relation.relname AS "tableName",
        key_constraint.conname AS conname,
        key_column.ordinality AS ordinal,
        key_attribute.attname AS attname,
        key_constraint.condeferrable AS deferrable,
        key_constraint.condeferred AS deferred,
        COALESCE((to_jsonb(key_constraint) ->> 'conperiod')::boolean, false) AS period,
        pg_catalog.obj_description(key_constraint.oid, 'pg_constraint') AS comment,
        backing_relation.relname AS "backingIndexName",
        pg_catalog.obj_description(backing_relation.oid, 'pg_class') AS "backingIndexComment"
      FROM pg_catalog.pg_constraint AS key_constraint
      CROSS JOIN LATERAL unnest(key_constraint.conkey) WITH ORDINALITY
        AS key_column(attnum, ordinality)
      JOIN pg_catalog.pg_class AS relation ON relation.oid = key_constraint.conrelid
      JOIN pg_catalog.pg_namespace AS namespace ON namespace.oid = relation.relnamespace
      JOIN pg_catalog.pg_attribute AS key_attribute
        ON key_attribute.attrelid = relation.oid
       AND key_attribute.attnum = key_column.attnum
      LEFT JOIN pg_catalog.pg_class AS backing_relation
        ON backing_relation.oid = key_constraint.conindid
      WHERE key_constraint.contype = 'p'
        AND key_constraint.conparentid = 0
        AND relation.relkind = 'r'
        AND NOT relation.relispartition
        AND namespace.nspname NOT IN ('pg_catalog', 'information_schema')
        AND namespace.nspname NOT LIKE 'pg\\_%'
        AND NOT EXISTS (
          SELECT 1 FROM pg_catalog.pg_depend AS dependency
          WHERE dependency.classid = 'pg_class'::regclass
            AND dependency.objid = relation.oid
            AND dependency.deptype = 'e'
        )
      ORDER BY namespace.nspname, relation.relname, key_column.ordinality
    ) AS key_row
  ), '[]'::json),
  'constraints', COALESCE((
    SELECT json_agg(row_to_json(constraint_row))
    FROM (
      SELECT
        namespace.nspname AS schema,
        relation.relname AS "tableName",
        c.conname AS conname,
        CASE c.contype
          WHEN 'u' THEN 'unique'
          WHEN 'c' THEN 'check'
          WHEN 'f' THEN 'foreign-key'
          WHEN 'x' THEN 'exclusion'
        END AS kind,
        CASE
          WHEN c.contype IN ('u', 'f') THEN (
            SELECT json_agg(key_attribute.attname ORDER BY key_column.ordinality)
            FROM unnest(c.conkey) WITH ORDINALITY
              AS key_column(attnum, ordinality)
            JOIN pg_catalog.pg_attribute AS key_attribute
              ON key_attribute.attrelid = c.conrelid
             AND key_attribute.attnum = key_column.attnum
          )
        END AS columns,
        CASE
          WHEN c.contype = 'c'
          THEN pg_catalog.pg_get_expr(c.conbin, c.conrelid)
        END AS expression,
        CASE
          WHEN c.contype = 'f' THEN referenced_namespace.nspname
        END AS "referencedSchema",
        CASE
          WHEN c.contype = 'f' THEN referenced_relation.relname
        END AS "referencedTable",
        CASE
          WHEN c.contype = 'f' THEN (
            SELECT json_agg(referenced_attribute.attname ORDER BY referenced_column.ordinality)
            FROM unnest(c.confkey) WITH ORDINALITY
              AS referenced_column(attnum, ordinality)
            JOIN pg_catalog.pg_attribute AS referenced_attribute
              ON referenced_attribute.attrelid = c.confrelid
             AND referenced_attribute.attnum = referenced_column.attnum
          )
        END AS "referencedColumns",
        CASE
          WHEN c.contype = 'f' THEN c.confupdtype::text
        END AS "onUpdate",
        CASE
          WHEN c.contype = 'f' THEN c.confdeltype::text
        END AS "onDelete",
        CASE
          WHEN c.contype = 'f' THEN c.confmatchtype::text
        END AS "matchType",
        CASE
          WHEN c.contype = 'f'
          THEN COALESCE(
            jsonb_array_length(NULLIF(to_jsonb(c) -> 'confdelsetcols', 'null'::jsonb)),
            0
          ) > 0
        END AS "deleteSetColumnList",
        CASE
          WHEN c.contype IN ('u', 'c', 'f', 'x')
          THEN c.condeferrable
        END AS deferrable,
        CASE
          WHEN c.contype IN ('u', 'c', 'f', 'x')
          THEN c.condeferred
        END AS deferred,
        CASE
          WHEN c.contype = 'x' THEN pg_catalog.pg_get_constraintdef(c.oid)
        END AS definition,
        CASE
          WHEN c.contype IN ('u', 'c', 'f')
          THEN c.convalidated
        END AS validated,
        CASE
          WHEN c.contype IN ('c', 'f')
          THEN COALESCE((to_jsonb(c) ->> 'conenforced')::boolean, true)
        END AS enforced,
        CASE
          WHEN c.contype = 'c' THEN c.connoinherit
        END AS "noInherit",
        CASE
          WHEN c.contype = 'u'
          THEN COALESCE(
            (to_jsonb(backing_index) ->> 'indnullsnotdistinct')::boolean,
            false
          )
        END AS "nullsNotDistinct",
        CASE
          WHEN c.contype = 'u'
          THEN backing_index.indnatts > backing_index.indnkeyatts
        END AS including,
        CASE
          WHEN c.contype IN ('u', 'f')
          THEN COALESCE((to_jsonb(c) ->> 'conperiod')::boolean, false)
        END AS period,
        pg_catalog.obj_description(c.oid, 'pg_constraint') AS comment,
        CASE
          WHEN c.contype IN ('u', 'x') THEN backing_relation.relname
        END AS "backingIndexName",
        CASE
          WHEN c.contype IN ('u', 'x')
          THEN pg_catalog.obj_description(backing_relation.oid, 'pg_class')
        END AS "backingIndexComment"
      FROM pg_catalog.pg_constraint AS c
      JOIN pg_catalog.pg_class AS relation ON relation.oid = c.conrelid
      JOIN pg_catalog.pg_namespace AS namespace ON namespace.oid = relation.relnamespace
      LEFT JOIN pg_catalog.pg_class AS referenced_relation
        ON referenced_relation.oid = c.confrelid
      LEFT JOIN pg_catalog.pg_namespace AS referenced_namespace
        ON referenced_namespace.oid = referenced_relation.relnamespace
      LEFT JOIN pg_catalog.pg_index AS backing_index
        ON backing_index.indexrelid = c.conindid
      LEFT JOIN pg_catalog.pg_class AS backing_relation
        ON backing_relation.oid = backing_index.indexrelid
      WHERE c.conrelid <> 0
        AND c.contype IN ('u', 'c', 'f', 'x')
        AND c.conislocal
        AND c.conparentid = 0
        AND relation.relkind = 'r'
        AND NOT relation.relispartition
        AND namespace.nspname NOT IN ('pg_catalog', 'information_schema')
        AND namespace.nspname NOT LIKE 'pg\\_%'
        AND NOT EXISTS (
          SELECT 1 FROM pg_catalog.pg_depend AS dependency
          WHERE dependency.classid = 'pg_class'::regclass
            AND dependency.objid = relation.oid
            AND dependency.deptype = 'e'
        )
      ORDER BY namespace.nspname, relation.relname, c.conname
    ) AS constraint_row
  ), '[]'::json),
  'notNullConstraints', COALESCE((
    SELECT json_agg(row_to_json(not_null_row))
    FROM (
      SELECT
        namespace.nspname AS schema,
        relation.relname AS "tableName",
        attribute.attname AS "columnName",
        not_null_constraint.conname AS conname,
        not_null_constraint.convalidated AS validated,
        not_null_constraint.connoinherit AS "noInherit",
        pg_catalog.obj_description(not_null_constraint.oid, 'pg_constraint') AS comment
      FROM pg_catalog.pg_constraint AS not_null_constraint
      JOIN pg_catalog.pg_class AS relation ON relation.oid = not_null_constraint.conrelid
      JOIN pg_catalog.pg_namespace AS namespace ON namespace.oid = relation.relnamespace
      JOIN pg_catalog.pg_attribute AS attribute
        ON attribute.attrelid = relation.oid
       AND attribute.attnum = not_null_constraint.conkey[1]
      WHERE not_null_constraint.contype = 'n'
        AND not_null_constraint.conrelid <> 0
        AND not_null_constraint.conislocal
        AND not_null_constraint.conparentid = 0
        AND relation.relkind = 'r'
        AND NOT relation.relispartition
        AND namespace.nspname NOT IN ('pg_catalog', 'information_schema')
        AND namespace.nspname NOT LIKE 'pg\\_%'
        AND NOT attribute.attisdropped
        AND NOT EXISTS (
          SELECT 1 FROM pg_catalog.pg_depend AS dependency
          WHERE dependency.classid = 'pg_class'::regclass
            AND dependency.objid = relation.oid
            AND dependency.deptype = 'e'
        )
      ORDER BY namespace.nspname, relation.relname, attribute.attnum
    ) AS not_null_row
  ), '[]'::json),
  'indexes', COALESCE((
    SELECT json_agg(row_to_json(index_row))
    FROM (
      SELECT
        namespace.nspname AS schema,
        relation.relname AS "tableName",
        index_relation.relname AS "indexName",
        relation.relkind = 'm' AS materialized,
        pg_catalog.pg_get_indexdef(index_relation.oid) AS definition,
        index.indisvalid AS valid,
        index.indisready AS ready,
        tablespace.spcname AS tablespace,
        pg_catalog.obj_description(index_relation.oid, 'pg_class') AS comment
      FROM pg_catalog.pg_index AS index
      JOIN pg_catalog.pg_class AS index_relation ON index_relation.oid = index.indexrelid
      JOIN pg_catalog.pg_class AS relation ON relation.oid = index.indrelid
      JOIN pg_catalog.pg_namespace AS namespace ON namespace.oid = relation.relnamespace
      LEFT JOIN pg_catalog.pg_constraint AS c ON (
        index.indrelid = c.conrelid
        AND index.indexrelid = c.conindid
        AND c.contype IN ('p', 'u', 'x')
      )
      LEFT JOIN pg_catalog.pg_tablespace AS tablespace
        ON tablespace.oid = index_relation.reltablespace
      WHERE relation.relkind IN ('r', 'm')
        AND NOT relation.relispartition
        AND namespace.nspname NOT IN ('pg_catalog', 'information_schema')
        AND namespace.nspname NOT LIKE 'pg\\_%'
        AND c.oid IS NULL
        AND NOT EXISTS (
          SELECT 1 FROM pg_catalog.pg_depend AS dependency
          WHERE dependency.classid = 'pg_class'::regclass
            AND dependency.objid = relation.oid
            AND dependency.deptype = 'e'
        )
      ORDER BY namespace.nspname, relation.relname, index_relation.relname
    ) AS index_row
  ), '[]'::json),
  'sequences', COALESCE((
    SELECT json_agg(row_to_json(sequence_row))
    FROM (
      SELECT
        sequence_namespace.nspname AS schema,
        sequence_relation.relname AS name,
        pg_catalog.format_type(sequence_data.seqtypid, NULL) AS "dataType",
        sequence_data.seqstart::text AS start,
        sequence_data.seqincrement::text AS increment,
        sequence_data.seqmin::text AS "minValue",
        sequence_data.seqmax::text AS "maxValue",
        sequence_data.seqcache::text AS cache,
        sequence_data.seqcycle AS cycle,
        sequence_relation.relpersistence AS persistence,
        CASE dependency.deptype
          WHEN 'a' THEN 'owned'
          WHEN 'i' THEN 'identity'
        END AS "ownerKind",
        owner_namespace.nspname AS "ownerSchema",
        owner_relation.relname AS "ownerTable",
        owner_attribute.attname AS "ownerColumn",
        pg_catalog.obj_description(sequence_relation.oid, 'pg_class') AS comment
      FROM pg_catalog.pg_class AS sequence_relation
      JOIN pg_catalog.pg_namespace AS sequence_namespace
        ON sequence_namespace.oid = sequence_relation.relnamespace
      JOIN pg_catalog.pg_sequence AS sequence_data
        ON sequence_data.seqrelid = sequence_relation.oid
      LEFT JOIN pg_catalog.pg_depend AS dependency
        ON dependency.classid = 'pg_class'::regclass
       AND dependency.objid = sequence_relation.oid
       AND dependency.objsubid = 0
       AND dependency.refclassid = 'pg_class'::regclass
       AND dependency.deptype IN ('a', 'i')
      LEFT JOIN pg_catalog.pg_class AS owner_relation
        ON owner_relation.oid = dependency.refobjid
      LEFT JOIN pg_catalog.pg_namespace AS owner_namespace
        ON owner_namespace.oid = owner_relation.relnamespace
      LEFT JOIN pg_catalog.pg_attribute AS owner_attribute
        ON owner_attribute.attrelid = owner_relation.oid
       AND owner_attribute.attnum = dependency.refobjsubid
       AND NOT owner_attribute.attisdropped
      WHERE sequence_relation.relkind = 'S'
        AND sequence_namespace.nspname NOT IN ('pg_catalog', 'information_schema')
        AND sequence_namespace.nspname NOT LIKE 'pg\\_%'
        AND NOT EXISTS (
          SELECT 1 FROM pg_catalog.pg_depend AS dependency
          WHERE dependency.classid = 'pg_class'::regclass
            AND dependency.objid = sequence_relation.oid
            AND dependency.deptype = 'e'
        )
      ORDER BY sequence_namespace.nspname, sequence_relation.relname
    ) AS sequence_row
  ), '[]'::json),
  'views', COALESCE((
    SELECT json_agg(row_to_json(view_row))
    FROM (
      SELECT
        namespace.nspname AS schema,
        relation.relname AS name,
        relation.relkind = 'm' AS materialized,
        pg_catalog.pg_get_viewdef(relation.oid) AS definition,
        CASE
          WHEN 'check_option=local' = ANY(relation.reloptions) THEN 'local'
          WHEN 'check_option=cascaded' = ANY(relation.reloptions) THEN 'cascaded'
        END AS "checkOption",
        pg_catalog.obj_description(relation.oid, 'pg_class') AS comment,
        COALESCE((
          SELECT json_agg(row_to_json(view_column_row))
          FROM (
            SELECT
              attribute.attnum AS attnum,
              attribute.attname AS name,
              pg_catalog.format_type(attribute.atttypid, attribute.atttypmod) AS type,
              pg_catalog.col_description(relation.oid, attribute.attnum) AS comment
            FROM pg_catalog.pg_attribute AS attribute
            WHERE attribute.attrelid = relation.oid
              AND attribute.attnum > 0
              AND NOT attribute.attisdropped
            ORDER BY attribute.attnum
          ) AS view_column_row
        ), '[]'::json) AS columns,
        COALESCE((
          SELECT json_agg(row_to_json(view_dependency_row))
          FROM (
            SELECT DISTINCT
              CASE referenced.relkind
                WHEN 'v' THEN 'view'
                WHEN 'm' THEN 'view'
                ELSE 'relation'
              END AS kind,
              referenced_namespace.nspname AS schema,
              referenced.relname AS name
            FROM pg_catalog.pg_rewrite AS rewrite
            JOIN pg_catalog.pg_class AS owning_view ON owning_view.oid = rewrite.ev_class
            JOIN pg_catalog.pg_namespace AS owning_namespace
              ON owning_namespace.oid = owning_view.relnamespace
            JOIN pg_catalog.pg_depend AS dependency
              ON dependency.objid = rewrite.oid
             AND dependency.classid = 'pg_rewrite'::regclass
             AND dependency.refclassid = 'pg_class'::regclass
            JOIN pg_catalog.pg_class AS referenced ON referenced.oid = dependency.refobjid
            JOIN pg_catalog.pg_namespace AS referenced_namespace
              ON referenced_namespace.oid = referenced.relnamespace
            WHERE owning_view.oid = relation.oid
              AND owning_view.relkind IN ('v', 'm')
              AND dependency.deptype IN ('n', 'a')
              AND dependency.refobjsubid = 0
            ORDER BY referenced_namespace.nspname, referenced.relname
          ) AS view_dependency_row
        ), '[]'::json) AS "dependsOn"
      FROM pg_catalog.pg_class AS relation
      JOIN pg_catalog.pg_namespace AS namespace ON namespace.oid = relation.relnamespace
      WHERE relation.relkind IN ('v', 'm')
        AND namespace.nspname NOT IN ('pg_catalog', 'information_schema')
        AND namespace.nspname NOT LIKE 'pg\\_%'
        AND NOT EXISTS (
          SELECT 1 FROM pg_catalog.pg_depend AS dependency
          WHERE dependency.classid = 'pg_class'::regclass
            AND dependency.objid = relation.oid
            AND dependency.deptype = 'e'
        )
      ORDER BY namespace.nspname, relation.relname
    ) AS view_row
  ), '[]'::json),
  -- Every installed extension, built-ins included: the mapper owns the built-in OID policy.
  'extensions', COALESCE((
    SELECT json_agg(row_to_json(extension_row))
    FROM (
      SELECT
        extension.oid::text AS oid,
        extension.extname AS name,
        namespace.nspname AS schema,
        pg_catalog.obj_description(extension.oid, 'pg_extension') AS comment
      FROM pg_catalog.pg_extension AS extension
      JOIN pg_catalog.pg_namespace AS namespace ON namespace.oid = extension.extnamespace
      ORDER BY extension.extname
    ) AS extension_row
  ), '[]'::json),
  -- Functions and procedures are modeled; aggregates and window functions are read only to be
  -- named and skipped. Extension members are excluded: the dump importer never sees them.
  'routines', COALESCE((
    SELECT json_agg(row_to_json(routine_row))
    FROM (
      SELECT
        namespace.nspname AS schema,
        proc.proname AS name,
        proc.prokind AS prokind,
        CASE WHEN proc.prokind IN ('f', 'p')
          THEN pg_catalog.pg_get_functiondef(proc.oid)
        END AS definition,
        CASE WHEN proc.prokind IN ('f', 'p')
          THEN pg_catalog.pg_get_userbyid(proc.proowner)
        END AS owner,
        CASE WHEN proc.prokind IN ('f', 'p') THEN proc.proacl IS NULL END AS "aclIsNull",
        CASE WHEN proc.prokind IN ('f', 'p') THEN COALESCE((
          SELECT json_agg(json_build_object(
            'grantee', CASE WHEN acl.grantee = 0 THEN 'PUBLIC'
                            ELSE pg_catalog.pg_get_userbyid(acl.grantee) END,
            'privilege', acl.privilege_type,
            'grantOption', acl.is_grantable
          ) ORDER BY acl.grantee, acl.privilege_type, acl.is_grantable)
          FROM pg_catalog.aclexplode(proc.proacl) AS acl
        ), '[]'::json) END AS privileges,
        -- prosqlbody exists only from PostgreSQL 14: the jsonb form parses on 13 too.
        CASE WHEN proc.prokind IN ('f', 'p')
          THEN COALESCE(to_jsonb(proc) ->> 'prosqlbody', '') <> ''
        END AS "hasSqlBody",
        CASE WHEN proc.prokind IN ('f', 'p')
          THEN pg_catalog.obj_description(proc.oid, 'pg_proc')
        END AS comment
      FROM pg_catalog.pg_proc AS proc
      JOIN pg_catalog.pg_namespace AS namespace ON namespace.oid = proc.pronamespace
      WHERE namespace.nspname NOT IN ('pg_catalog', 'information_schema')
        AND namespace.nspname NOT LIKE 'pg\\_%'
        AND NOT EXISTS (
          SELECT 1 FROM pg_catalog.pg_depend AS dependency
          WHERE dependency.classid = 'pg_proc'::regclass
            AND dependency.objid = proc.oid
            AND dependency.deptype = 'e'
        )
      ORDER BY namespace.nspname, proc.proname, proc.oid
    ) AS routine_row
  ), '[]'::json),
  -- Internal triggers are the system's own; extension members are not the importer's either.
  'triggers', COALESCE((
    SELECT json_agg(row_to_json(trigger_row))
    FROM (
      SELECT
        namespace.nspname AS schema,
        relation.relname AS "tableName",
        trigger.tgname AS name,
        relation.relkind AS "targetKind",
        relation.relispartition AS "targetIsPartition",
        pg_catalog.pg_get_triggerdef(trigger.oid, false) AS definition,
        pg_catalog.obj_description(trigger.oid, 'pg_trigger') AS comment
      FROM pg_catalog.pg_trigger AS trigger
      JOIN pg_catalog.pg_class AS relation ON relation.oid = trigger.tgrelid
      JOIN pg_catalog.pg_namespace AS namespace ON namespace.oid = relation.relnamespace
      WHERE NOT trigger.tgisinternal
        AND namespace.nspname NOT IN ('pg_catalog', 'information_schema')
        AND namespace.nspname NOT LIKE 'pg\\_%'
        AND NOT EXISTS (
          SELECT 1 FROM pg_catalog.pg_depend AS dependency
          WHERE dependency.classid = 'pg_trigger'::regclass
            AND dependency.objid = trigger.oid
            AND dependency.deptype = 'e'
        )
        AND NOT EXISTS (
          SELECT 1 FROM pg_catalog.pg_depend AS dependency
          WHERE dependency.classid = 'pg_class'::regclass
            AND dependency.objid = relation.oid
            AND dependency.deptype = 'e'
        )
      ORDER BY namespace.nspname, relation.relname, trigger.tgname
    ) AS trigger_row
  ), '[]'::json),
  -- A view's _RETURN rule is the view definition the views section already models.
  'rules', COALESCE((
    SELECT json_agg(row_to_json(rule_row))
    FROM (
      SELECT
        namespace.nspname AS schema,
        relation.relname AS "tableName",
        rewrite.rulename AS name,
        relation.relkind AS "targetKind",
        relation.relispartition AS "targetIsPartition",
        pg_catalog.pg_get_ruledef(rewrite.oid, false) AS definition,
        pg_catalog.obj_description(rewrite.oid, 'pg_rewrite') AS comment
      FROM pg_catalog.pg_rewrite AS rewrite
      JOIN pg_catalog.pg_class AS relation ON relation.oid = rewrite.ev_class
      JOIN pg_catalog.pg_namespace AS namespace ON namespace.oid = relation.relnamespace
      WHERE NOT (relation.relkind IN ('v', 'm') AND rewrite.rulename = '_RETURN')
        AND namespace.nspname NOT IN ('pg_catalog', 'information_schema')
        AND namespace.nspname NOT LIKE 'pg\\_%'
        AND NOT EXISTS (
          SELECT 1 FROM pg_catalog.pg_depend AS dependency
          WHERE dependency.classid = 'pg_rewrite'::regclass
            AND dependency.objid = rewrite.oid
            AND dependency.deptype = 'e'
        )
        AND NOT EXISTS (
          SELECT 1 FROM pg_catalog.pg_depend AS dependency
          WHERE dependency.classid = 'pg_class'::regclass
            AND dependency.objid = relation.oid
            AND dependency.deptype = 'e'
        )
      ORDER BY namespace.nspname, relation.relname, rewrite.rulename
    ) AS rule_row
  ), '[]'::json),
  -- The connected server's major, derived in this one snapshot; guidance only, never an override.
  'detected_major', current_setting('server_version_num')::int / 10000
) AS document
`.trim();

/** A live read that also carries the connected server's major when the catalog reported one. */
export interface LiveCatalogRead extends ReadResult<Model, Diagnostic> {
  readonly detectedMajor?: number;
}

/**
 * Reads `connection` — a libpq connection string (URI or keyword/value) — into the canonical
 * model, with diagnostics for
 * the catalog state the model does not represent and the connected server's detected major.
 * Throws on transport failure, unparseable output, or a payload-contract violation.
 */
export async function introspectLive(connection: string): Promise<LiveCatalogRead> {
  return introspectLiveWith(connection, runPsql);
}

/**
 * The recorded-output seam: `read` stands in for `psql`, so the unit suite can feed a captured
 * catalog document through the live read. Exported for that suite only; the barrel exposes just
 * `introspectLive` and `LiveCatalogRead`.
 */
export async function introspectLiveWith(
  connection: string,
  read: (connection: string) => Promise<string>,
): Promise<LiveCatalogRead> {
  const stdout = await read(connection);
  let payload: unknown;
  try {
    payload = JSON.parse(stdout);
  } catch (error) {
    throw new Error(`catalog read returned unparseable JSON: ${reason(error)}`, { cause: error });
  }
  return mapCatalog(payload);
}

/** Reads a live catalog without the detected-major carrier, for the unchanged seam shape. */
export async function introspect(connection: string): Promise<ReadResult<Model, Diagnostic>> {
  return introspectLive(connection);
}

/** The seam binding: a structurally checked `CatalogReader` over a libpq connection string. */
export const catalogReader: CatalogReader<string, Model, Diagnostic> = {
  introspect: introspectLive,
};

/** The executor `runPsqlWith` hands the prepared invocation to. */
type PsqlExec = (args: readonly string[], env: NodeJS.ProcessEnv) => Promise<{ stdout: string }>;

/**
 * Runs the one catalog read through an injected executor. Exported for the unit suite only; the
 * barrel does not expose it (same precedent as `introspectLiveWith`).
 *
 * The connection is prepared before the spawn so a parse refusal surfaces as its own redacted
 * `connection string:` error rather than a `psql failed:` wrapper. Credentials are parsed off the
 * connection string and an inline password is delivered through the child's `PGPASSWORD`, never
 * the `psql` argv (ADR 0065).
 */
export async function runPsqlWith(
  connection: string,
  exec: PsqlExec,
  baseEnv: NodeJS.ProcessEnv = process.env,
): Promise<string> {
  const prepared = prepareConnection(connection, baseEnv);
  const childEnv: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(prepared.env)) {
    if (key.toUpperCase() !== 'PGOPTIONS') childEnv[key] = value;
  }
  childEnv.PGOPTIONS = CHILD_PGOPTIONS;
  try {
    const { stdout } = await exec(
      [
        '-X',
        '-q',
        '-w',
        '-tA',
        '-v',
        'ON_ERROR_STOP=1',
        '-d',
        prepared.connection,
        '-c',
        CATALOG_SQL,
      ],
      childEnv,
    );
    return stdout;
  } catch (error) {
    throw new Error(`psql failed: ${describeFailure(error)}`, { cause: error });
  }
}

/** Spawns `psql` for the one read; a failure carries the exit code and the trimmed stderr. */
const execFilePsql: PsqlExec = async (args, env) => {
  const { stdout } = await execFileAsync('psql', [...args], {
    encoding: 'utf8',
    maxBuffer: MAX_OUTPUT_BYTES,
    env,
  });
  return { stdout };
};

/**
 * The production read: parses the connection string, strips any password from argv, and spawns
 * `psql`; a failure carries the exit code and the trimmed stderr (ADR 0065).
 */
async function runPsql(connection: string): Promise<string> {
  return runPsqlWith(connection, execFilePsql, process.env);
}

/** One thrown `execFile` failure as `exit <code>: <trimmed stderr, or the message>`. */
function describeFailure(error: unknown): string {
  const failure = error as { code?: number | string; stderr?: string; message?: string };
  const stderr = failure.stderr?.trim();
  const detail = stderr !== undefined && stderr !== '' ? stderr : (failure.message ?? 'unknown');
  return `exit ${String(failure.code)}: ${detail}`;
}

/** A thrown value's message, stringified when it is not an `Error`. */
function reason(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** One `tables` row of the payload, after validation. */
interface TableRow {
  readonly schema: string;
  readonly name: string;
  readonly relkind: 'r' | 'p';
  readonly relispartition: boolean;
  readonly relpersistence: 'p' | 'u' | 't';
  readonly relrowsecurity: boolean;
  readonly relforcerowsecurity: boolean;
  readonly comment: string | null;
}

/**
 * One `policies` row of the payload, after validation: the table identification, the policy
 * name, the canonical command, permissiveness, the role names in `polroles` array order, and
 * the normalized `USING` and `WITH CHECK` clauses (null when the catalog states none).
 */
interface PolicyRow {
  readonly schema: string;
  readonly tableName: string;
  readonly policyName: string;
  readonly command: PolicyCommand;
  readonly permissive: boolean;
  readonly roles: readonly string[];
  readonly using: string | null;
  readonly withCheck: string | null;
}

/** One `columns` row of the payload, after validation. */
interface ColumnRow {
  readonly schema: string;
  readonly tableName: string;
  readonly attnum: number;
  readonly name: string;
  readonly type: string;
  readonly attnotnull: boolean;
  readonly attidentity: string;
  readonly attgenerated: string;
  readonly atthasdef: boolean;
  readonly default: string | null;
  readonly attcollation: number;
  readonly typcollation: number;
  readonly collation: string | null;
  readonly attstorage: string;
  readonly typstorage: string;
  readonly attcompression: string;
  readonly attstattarget: number | null;
  readonly comment: string | null;
}

/**
 * One `primaryKeys` row of the payload, after validation: the key's identity and position, its
 * deferrability and temporal flags, the constraint's `pg_constraint` description, and the
 * backing index relation's name and `pg_class` description. The model has no index slot for a
 * constraint-backed index, so the mapper flags a non-null backing index description instead of
 * modeling it; every key row of one primary key repeats these values, and the grouping pass
 * requires the rows to agree.
 */
interface PrimaryKeyRow {
  readonly schema: string;
  readonly tableName: string;
  readonly conname: string;
  readonly ordinal: number;
  readonly attname: string;
  readonly deferrable: boolean;
  readonly deferred: boolean;
  readonly period: boolean;
  readonly comment: string | null;
  readonly backingIndexName: string;
  readonly backingIndexComment: string | null;
}

/** The `constraints` row kinds, one per `pg_constraint.contype` letter the read selects. */
type ConstraintKind = 'unique' | 'check' | 'foreign-key' | 'exclusion';

/**
 * One `constraints` row of the payload after validation, uniform over its kind: every key is
 * present, and the keys the row's kind does not use are null. The mapper's per-kind matrix
 * enforces which keys must be non-null and which must be null. A unique row also carries its
 * backing index relation's name and `pg_class` description; the SQL CASE guard keeps the other
 * kinds — a foreign key's `conindid` names the referenced table's index — null there.
 */
interface ConstraintRow {
  readonly schema: string;
  readonly tableName: string;
  readonly conname: string;
  readonly kind: ConstraintKind;
  readonly columns: readonly string[] | null;
  readonly expression: string | null;
  readonly referencedSchema: string | null;
  readonly referencedTable: string | null;
  readonly referencedColumns: readonly string[] | null;
  readonly onUpdate: string | null;
  readonly onDelete: string | null;
  readonly matchType: string | null;
  readonly deleteSetColumnList: boolean | null;
  readonly deferrable: boolean | null;
  readonly deferred: boolean | null;
  readonly validated: boolean | null;
  readonly enforced: boolean | null;
  readonly noInherit: boolean | null;
  /** The server-deparsed `pg_get_constraintdef` text, present only for an exclusion constraint. */
  readonly definition: string | null;
  readonly nullsNotDistinct: boolean | null;
  readonly including: boolean | null;
  readonly period: boolean | null;
  readonly comment: string | null;
  readonly backingIndexName: string | null;
  readonly backingIndexComment: string | null;
  /** The canonicalized exclusion definition, or `null` when the server text could not be read. */
  readonly exclusion?: ExclusionDefinition | null;
}

/** One `notNullConstraints` row of the payload, after validation. */
interface NotNullConstraintRow {
  readonly schema: string;
  readonly tableName: string;
  readonly columnName: string;
  readonly conname: string;
  readonly validated: boolean;
  readonly noInherit: boolean;
  readonly comment: string | null;
}

/**
 * One `indexes` row of the payload after validation: the table identification, the stored
 * index name, the state the mapper filters on, the parsed definition the envelope
 * classification runs on, and the index relation's object description (null when the index
 * carries no comment). The definition parses during row validation, before any grouping, so
 * an unparseable one is a contract throw carrying the row's payload path. The mapper attaches
 * a non-null comment at the initial named-index push and `canonicalizeIndexNames` carries it
 * through both the named and stripped branches, so the conventional-name strip never loses it.
 */
interface IndexRow {
  readonly schema: string;
  readonly tableName: string;
  readonly indexName: string;
  /** The owner discriminator: true for a materialized-view parent, false for an ordinary table. */
  readonly materialized: boolean;
  readonly valid: boolean;
  readonly ready: boolean;
  readonly tablespace: string | null;
  /** The original `pg_get_indexdef` text, the source the classifier slices authored text from. */
  readonly definition: string;
  readonly create: IndexStmt;
  readonly comment: string | null;
}

/**
 * One `sequences` row of the payload after validation: the sequence's declared options as
 * exact decimal strings, its persistence, and the owning column `pg_depend` names — all owner
 * fields null for a standalone sequence, `ownerColumn` null when the owner's attribute is
 * dropped or unread.
 */
interface SequenceRow {
  readonly schema: string;
  readonly name: string;
  readonly dataType: SequenceDataType;
  readonly start: string;
  readonly increment: string;
  readonly minValue: string;
  readonly maxValue: string;
  readonly cache: string;
  readonly cycle: boolean;
  readonly persistence: 'p' | 'u' | 't';
  readonly ownerKind: 'owned' | 'identity' | null;
  readonly ownerSchema: string | null;
  readonly ownerTable: string | null;
  readonly ownerColumn: string | null;
  readonly comment: string | null;
}

/**
 * One `views` row of the payload after validation: the view's identity, whether it is
 * materialized, `pg_get_viewdef`'s definition text, the decoded `check_option` reloption, the
 * relation's object description, and its output columns in `attnum` order. A materialized row
 * never carries a check option. Columns are optional in the payload so older or hand-written
 * documents without the key still read as an unknown output shape.
 */
interface ViewRow {
  readonly schema: string;
  readonly name: string;
  readonly materialized: boolean;
  readonly definition: string;
  readonly checkOption: ViewCheckOption | null;
  readonly comment: string | null;
  readonly columns: readonly ViewOutputColumn[] | undefined;
  readonly dependsOn: readonly ViewDependency[] | undefined;
}

/**
 * pg_dump's built-in extension boundary: `g_last_builtin_oid = FirstNormalObjectId - 1`
 * (`pg_dump.c`), and `FirstNormalObjectId` is 16384 (`transam.h`). An extension at or below
 * this OID was created by initdb and is never dumped.
 */
const LAST_BUILT_IN_EXTENSION_OID = 16383n;

/** The oldest PostgreSQL major this studio supports; a detected major below it is an error. */
const MIN_DETECTED_MAJOR = 13;

/**
 * One `extensions` row of the payload after validation: the extension's OID as canonical
 * decimal text, its database-unique name, its install schema, and the extension's
 * `pg_extension` object description. The OID never reaches the model; it only decides the
 * built-in boundary.
 */
interface ExtensionRow {
  readonly oid: string;
  readonly name: string;
  readonly schema: string;
  readonly comment: string | null;
}

/**
 * One `routines` row after validation: the routine's identity and `pg_proc` kind, and for a
 * function or procedure the canonical DDL `pg_get_functiondef` deparsed, its owner, its ACL
 * entries exploded one privilege per row, whether the ACL is the default (NULL), whether it
 * carries a SQL-standard body, and its comment. Aggregates and window functions carry only
 * the identity and kind: every modeled field is null for them.
 */
interface RoutineRow {
  readonly schema: string;
  readonly name: string;
  readonly prokind: 'f' | 'p' | 'a' | 'w';
  readonly definition: string | null;
  readonly owner: string | null;
  readonly aclIsNull: boolean | null;
  readonly privileges: readonly RoutineAclEntry[] | null;
  readonly hasSqlBody: boolean | null;
  readonly comment: string | null;
}

/** One exploded `proacl` entry: the grantee's name, the privilege, and the grant option. */
interface RoutineAclEntry {
  readonly grantee: string;
  readonly privilege: string;
  readonly grantOption: boolean;
}

/** One `triggers` or `rules` row after validation: identity, target kind, DDL, and comment. */
interface ProgrammableObjectRow {
  readonly schema: string;
  readonly tableName: string;
  readonly name: string;
  readonly targetKind: string;
  readonly targetIsPartition: boolean;
  readonly definition: string;
  readonly comment: string | null;
}

/** The `routines`, `triggers`, and `rules` sections resolved into model arrays and findings. */
interface ProgrammableMapping {
  readonly routines: readonly Routine[];
  readonly triggers: readonly Trigger[];
  readonly rules: readonly Rule[];
  readonly diagnostics: readonly Diagnostic[];
}

/** One identity sequence attached to its mapped table and column. */
interface MappedIdentity {
  readonly row: SequenceRow;
  readonly table: TableRow;
  readonly column: ColumnRow;
}

/** The `sequences` section resolved into the model's sequences, identity map, and findings. */
interface SequenceMapping {
  readonly sequences: readonly Sequence[];
  readonly identities: ReadonlyMap<string, MappedIdentity>;
  readonly diagnostics: readonly Diagnostic[];
}

/**
 * The pure mapper: a validated payload — the `SELECT`'s parsed `json` document — to the
 * canonical model and its diagnostics. Tables come back in canonical order (schema, then name,
 * plain string comparison) and columns in attribute order regardless of payload order, since
 * the model's ordering contract is the mapper's, not SQL's collation's. Sequences come back in
 * the same schema-then-name order as the importer; identity sequences attach to their columns
 * and never enter `Model.sequences`. Views and materialized views come back in the importer's
 * schema-then-name order, definitions normalized with the importer's canonicalizer. Extensions
 * come back in the importer's name-only order: pg_dump's built-in OID boundary drops the
 * initdb-installed rows, and an empty comment reads as none. The envelope's `detected_major` is
 * the one soft field: absent or non-integer it flags the missing guidance, below the supported
 * floor it reports an error, and neither case exposes a detected major. Contract
 * violations throw; only the deferred catalog
 * states become diagnostics, in canonical table order with table-level flags before a table's
 * column flags, columns in attribute order, not-null flags in the same attribute order,
 * constraint findings in stored `conname` order, index findings — standalone-index diagnostics
 * and dropped comments on constraint-backed indexes — after them in stored-name order, and
 * sequence/identity findings last in their own schema-then-name order. Index
 * definitions parse through libpg-query, so the mapper is async; its output does not depend on
 * payload row order: index and constraint rows sort by stored name before the
 * conventional-name strip, extension rows sort by name, and the entries stable-sort
 * by `name ?? ''` exactly as
 * `finalizeTable` sorts the importer's.
 */
export async function mapCatalog(payload: unknown): Promise<LiveCatalogRead> {
  const document = expectObject(payload, 'catalog payload');
  expectFields(document, 'catalog payload', [
    'tables',
    'columns',
    'primaryKeys',
    'indexes',
    'constraints',
    'notNullConstraints',
    'sequences',
    'views',
    'extensions',
    'routines',
    'triggers',
    'rules',
    'policies',
    'detected_major',
  ]);
  const tables = expectArray(document, 'tables', 'catalog payload').map((row, index) =>
    parseTableRow(row, `catalog payload.tables[${index}]`),
  );
  const columns = expectArray(document, 'columns', 'catalog payload').map((row, index) =>
    parseColumnRow(row, `catalog payload.columns[${index}]`),
  );
  const keyRows = expectArray(document, 'primaryKeys', 'catalog payload').map((row, index) =>
    parsePrimaryKeyRow(row, `catalog payload.primaryKeys[${index}]`),
  );
  const constraintRows: ConstraintRow[] = [];
  for (const [index, row] of expectArray(document, 'constraints', 'catalog payload').entries()) {
    constraintRows.push(await parseConstraintRow(row, `catalog payload.constraints[${index}]`));
  }
  const notNullRows = expectArray(document, 'notNullConstraints', 'catalog payload').map(
    (row, index) => parseNotNullConstraintRow(row, `catalog payload.notNullConstraints[${index}]`),
  );
  const indexRows: IndexRow[] = [];
  for (const [index, row] of expectArray(document, 'indexes', 'catalog payload').entries()) {
    indexRows.push(await parseIndexRow(row, `catalog payload.indexes[${index}]`));
  }
  const sequenceRows = expectArray(document, 'sequences', 'catalog payload').map((row, index) =>
    parseSequenceRow(row, `catalog payload.sequences[${index}]`),
  );
  const viewRows = expectArray(document, 'views', 'catalog payload').map((row, index) =>
    parseViewRow(row, `catalog payload.views[${index}]`),
  );
  const extensionRows = expectArray(document, 'extensions', 'catalog payload').map((row, index) =>
    parseExtensionRow(row, `catalog payload.extensions[${index}]`),
  );
  const routineRows = expectArray(document, 'routines', 'catalog payload').map((row, index) =>
    parseRoutineRow(row, `catalog payload.routines[${index}]`),
  );
  const triggerRows = expectArray(document, 'triggers', 'catalog payload').map((row, index) =>
    parseProgrammableObjectRow(row, `catalog payload.triggers[${index}]`),
  );
  const ruleRows = expectArray(document, 'rules', 'catalog payload').map((row, index) =>
    parseProgrammableObjectRow(row, `catalog payload.rules[${index}]`),
  );
  const policyRows = expectArray(document, 'policies', 'catalog payload').map((row, index) =>
    parsePolicyRow(row, `catalog payload.policies[${index}]`),
  );

  const extensionNames = new Set<string>();
  for (const row of extensionRows) {
    if (extensionNames.has(row.name)) {
      throw new Error(`catalog payload: duplicate extension "${row.name}"`);
    }
    extensionNames.add(row.name);
  }

  const tablesByKey = new Map<string, TableRow>();
  for (const table of tables) {
    const key = tableKey(table.schema, table.name);
    if (tablesByKey.has(key)) {
      throw new Error(`catalog payload: duplicate table "${table.schema}.${table.name}"`);
    }
    tablesByKey.set(key, table);
  }

  const columnsByTable = new Map<string, ColumnRow[]>();
  for (const column of columns) {
    const key = tableKey(column.schema, column.tableName);
    const row = requireOrdinaryTable(
      tablesByKey,
      key,
      column.schema,
      column.tableName,
      'column row',
    );
    const tableColumns = columnsByTable.get(key);
    if (tableColumns === undefined) {
      columnsByTable.set(key, [column]);
      continue;
    }
    const place = `${row.schema}.${row.name}.${column.name}`;
    if (tableColumns.some((existing) => existing.name === column.name)) {
      throw new Error(`catalog payload: duplicate column "${place}"`);
    }
    if (tableColumns.some((existing) => existing.attnum === column.attnum)) {
      throw new Error(
        `catalog payload: duplicate column number ${column.attnum} in "${row.schema}.${row.name}"`,
      );
    }
    tableColumns.push(column);
  }

  const keysByTable = new Map<string, PrimaryKeyRow[]>();
  for (const keyRow of keyRows) {
    const key = tableKey(keyRow.schema, keyRow.tableName);
    const row = requireOrdinaryTable(
      tablesByKey,
      key,
      keyRow.schema,
      keyRow.tableName,
      'primary-key row',
    );
    const tableColumns = columnsByTable.get(key) ?? [];
    if (!tableColumns.some((column) => column.name === keyRow.attname)) {
      throw new Error(
        `catalog payload: primary-key column "${row.schema}.${row.name}.${keyRow.attname}" is not a read column of its table`,
      );
    }
    const tableKeys = keysByTable.get(key);
    if (tableKeys === undefined) {
      keysByTable.set(key, [keyRow]);
      continue;
    }
    const place = `${row.schema}.${row.name}.${keyRow.attname}`;
    if (tableKeys.some((existing) => existing.attname === keyRow.attname)) {
      throw new Error(`catalog payload: duplicate primary-key column "${place}"`);
    }
    if (tableKeys.some((existing) => existing.ordinal === keyRow.ordinal)) {
      throw new Error(
        `catalog payload: duplicate primary-key position ${keyRow.ordinal} in "${row.schema}.${row.name}"`,
      );
    }
    if (tableKeys.some((existing) => existing.conname !== keyRow.conname)) {
      throw new Error(
        `catalog payload: table "${row.schema}.${row.name}" carries more than one primary key`,
      );
    }
    if (
      tableKeys.some(
        (existing) =>
          existing.deferrable !== keyRow.deferrable ||
          existing.deferred !== keyRow.deferred ||
          existing.period !== keyRow.period ||
          existing.comment !== keyRow.comment ||
          existing.backingIndexName !== keyRow.backingIndexName ||
          existing.backingIndexComment !== keyRow.backingIndexComment,
      )
    ) {
      throw new Error(
        `catalog payload: primary-key rows of "${row.schema}.${row.name}" disagree on their attributes`,
      );
    }
    tableKeys.push(keyRow);
  }

  const constraintsByTable = new Map<string, ConstraintRow[]>();
  const constraintIdentities = new Set<string>();
  for (const row of constraintRows) {
    const key = tableKey(row.schema, row.tableName);
    requireOrdinaryTable(tablesByKey, key, row.schema, row.tableName, 'constraint row');
    const identityKey = `${key}\u0000${row.conname}`;
    if (constraintIdentities.has(identityKey)) {
      throw new Error(
        `catalog payload: duplicate constraint "${row.schema}.${row.tableName}.${row.conname}"`,
      );
    }
    constraintIdentities.add(identityKey);
    const tableConstraints = constraintsByTable.get(key);
    if (tableConstraints === undefined) {
      constraintsByTable.set(key, [row]);
      continue;
    }
    tableConstraints.push(row);
  }

  const notNullByTable = new Map<string, NotNullConstraintRow[]>();
  const notNullColumns = new Set<string>();
  for (const row of notNullRows) {
    const key = tableKey(row.schema, row.tableName);
    requireOrdinaryTable(tablesByKey, key, row.schema, row.tableName, 'not-null constraint row');
    const columnKey = `${key}\u0000${row.columnName}`;
    if (notNullColumns.has(columnKey)) {
      throw new Error(
        `catalog payload: duplicate not-null constraint for "${row.schema}.${row.tableName}.${row.columnName}"`,
      );
    }
    notNullColumns.add(columnKey);
    const column = (columnsByTable.get(key) ?? []).find(
      (candidate) => candidate.name === row.columnName,
    );
    if (column === undefined) {
      throw new Error(
        `catalog payload: not-null constraint for "${row.schema}.${row.tableName}.${row.columnName}" names a column the table does not carry`,
      );
    }
    if (!column.attnotnull) {
      throw new Error(
        `catalog payload: not-null constraint "${row.schema}.${row.tableName}.${row.columnName}" is on a column that is not NOT NULL`,
      );
    }
    const tableNotNull = notNullByTable.get(key);
    if (tableNotNull === undefined) {
      notNullByTable.set(key, [row]);
      continue;
    }
    tableNotNull.push(row);
  }

  const viewsByKey = new Map<string, ViewRow>();
  for (const row of viewRows) {
    viewsByKey.set(tableKey(row.schema, row.name), row);
  }

  const policiesByTable = new Map<string, PolicyRow[]>();
  const policyIdentities = new Set<string>();
  for (const row of policyRows) {
    const key = tableKey(row.schema, row.tableName);
    requireOrdinaryTable(tablesByKey, key, row.schema, row.tableName, 'policy row');
    const identityKey = `${key}\u0000${row.policyName}`;
    if (policyIdentities.has(identityKey)) {
      throw new Error(
        `catalog payload: duplicate policy "${row.schema}.${row.tableName}.${row.policyName}"`,
      );
    }
    policyIdentities.add(identityKey);
    const tablePolicies = policiesByTable.get(key);
    if (tablePolicies === undefined) {
      policiesByTable.set(key, [row]);
      continue;
    }
    tablePolicies.push(row);
  }

  const indexesByTable = new Map<string, IndexRow[]>();
  const indexesByView = new Map<string, IndexRow[]>();
  const indexIdentities = new Set<string>();
  for (const row of indexRows) {
    const key = tableKey(row.schema, row.tableName);
    const viewRow = viewsByKey.get(key);
    const ownedByView = row.materialized || viewRow?.materialized === true;
    if (ownedByView) {
      if (viewRow === undefined) {
        throw new Error(
          `catalog payload: index row for "${row.schema}.${row.tableName}" references an unknown materialized view`,
        );
      }
      if (!viewRow.materialized) {
        throw new Error(
          `catalog payload: index row for "${row.schema}.${row.tableName}" belongs to a plain view, not a materialized view`,
        );
      }
    } else {
      requireOrdinaryTable(tablesByKey, key, row.schema, row.tableName, 'index row');
    }
    const identityKey = tableKey(row.schema, row.indexName);
    if (indexIdentities.has(identityKey)) {
      throw new Error(`catalog payload: duplicate index "${row.schema}.${row.indexName}"`);
    }
    indexIdentities.add(identityKey);
    const ownerIndexes = ownedByView ? indexesByView : indexesByTable;
    const indexes = ownerIndexes.get(key);
    if (indexes === undefined) {
      ownerIndexes.set(key, [row]);
      continue;
    }
    indexes.push(row);
  }

  const sequenceMapping = mapSequences(sequenceRows, tablesByKey, columnsByTable);
  const viewKeys = new Set<string>();
  for (const row of viewRows) {
    const key = tableKey(row.schema, row.name);
    if (viewKeys.has(key)) {
      throw new Error(`catalog payload: duplicate view "${row.schema}.${row.name}"`);
    }
    viewKeys.add(key);
  }
  const viewIndexFindings: IndexFinding[] = [];
  const modelViews = [...viewRows].sort(compareViewRows).map((row) => {
    const identity: ViewIdentity = { schema: row.schema, name: row.name };
    const indexRowsForView = indexesByView.get(tableKey(row.schema, row.name));
    let indexes: Index[] | undefined;
    if (indexRowsForView !== undefined) {
      const mapped = mapIndexRows(indexRowsForView, 'view');
      viewIndexFindings.push(...mapped.findings);
      const named = canonicalizeIndexNames(identity, mapped.namedIndexes).sort(compareIndexes);
      // An index-less view keeps the importer's shape: the field is absent, not an empty array.
      if (named.length > 0) indexes = named;
    }
    return viewFromRow(row, indexes);
  });
  const modelExtensions = extensionRows
    .filter((row) => BigInt(row.oid) > LAST_BUILT_IN_EXTENSION_OID)
    .sort(compareExtensionRows)
    .map(extensionFromRow);

  const detected = parseDetectedMajor(document);
  const diagnostics: Diagnostic[] = detected.diagnostic === undefined ? [] : [detected.diagnostic];
  const modelTables: Table[] = [];
  for (const row of [...tablesByKey.values()].sort(compareTableRows)) {
    const identity: TableIdentity = { schema: row.schema, name: row.name };
    const object = `${row.schema}.${row.name}`;
    if (row.relkind === 'p' || row.relispartition) {
      diagnostics.push({
        kind: 'skip',
        code: 'unsupported-statement',
        object,
        message: `table ${object} is partitioned; partitioning is not represented yet`,
      });
      continue;
    }
    if (row.relpersistence === 't') {
      diagnostics.push({
        kind: 'flag',
        code: 'unsupported-attribute',
        object,
        message: `table ${object} is temporary; persistence is not represented yet`,
      });
    }
    const persistence: TablePersistence | undefined =
      row.relpersistence === 'u' ? 'unlogged' : undefined;

    const tableColumns = (columnsByTable.get(tableKey(row.schema, row.name)) ?? []).sort(
      (left, right) => left.attnum - right.attnum,
    );
    for (const column of tableColumns) {
      diagnostics.push(...columnDiagnostics(object, column));
    }

    const notNullByColumn = new Map(
      (notNullByTable.get(tableKey(row.schema, row.name)) ?? []).map((notNullRow) => [
        notNullRow.columnName,
        notNullRow,
      ]),
    );
    const notNullDiagnostics: Diagnostic[] = [];
    for (const column of tableColumns) {
      const notNullRow = notNullByColumn.get(column.name);
      if (notNullRow === undefined) continue;
      if (!notNullRow.validated) {
        notNullDiagnostics.push(
          flagDiagnostic(
            object,
            `dropped NOT VALID on not-null constraint ${notNullRow.conname} from ${object}`,
          ),
        );
      }
      if (notNullRow.noInherit) {
        notNullDiagnostics.push(
          flagDiagnostic(
            object,
            `dropped NO INHERIT on not-null constraint ${notNullRow.conname} from ${object}`,
          ),
        );
      }
    }
    diagnostics.push(...notNullDiagnostics);

    const keys = keysByTable.get(tableKey(row.schema, row.name));
    const primaryKeyMapping = primaryKeyFor(keys);
    const findings: ConstraintFinding[] = [];
    const consumedIndexComments: IndexFinding[] = [];
    if (primaryKeyMapping !== undefined && primaryKeyMapping.backingIndexComment !== null) {
      consumedIndexComments.push(
        droppedIndexCommentFinding(row.schema, primaryKeyMapping.backingIndexName),
      );
    }

    const uniqueConstraints: UniqueConstraint[] = [];
    const checkConstraints: CheckConstraint[] = [];
    const exclusionConstraints: ExclusionConstraint[] = [];
    const foreignKeys: ForeignKey[] = [];
    const tableConstraintRows = [
      ...(constraintsByTable.get(tableKey(row.schema, row.name)) ?? []),
    ].sort(compareConstraintRowNames);
    for (const constraintRow of tableConstraintRows) {
      validateConstraintRow(constraintRow);
      switch (constraintRow.kind) {
        case 'unique':
          uniqueConstraints.push(uniqueConstraintFromRow(constraintRow));
          findings.push(...uniqueConstraintFindings(constraintRow, object));
          if (constraintRow.backingIndexComment !== null) {
            consumedIndexComments.push(
              droppedIndexCommentFinding(constraintRow.schema, constraintRow.backingIndexName!),
            );
          }
          break;
        case 'check':
          checkConstraints.push(checkConstraintFromRow(constraintRow));
          findings.push(...checkConstraintFindings(constraintRow, object));
          break;
        case 'foreign-key':
          foreignKeys.push(foreignKeyFromRow(constraintRow));
          findings.push(...foreignKeyFindings(constraintRow, object));
          break;
        case 'exclusion': {
          const exclusion = exclusionConstraintFromRow(constraintRow, identity);
          if (exclusion === undefined) {
            findings.push({
              conname: constraintRow.conname,
              diagnostic: {
                kind: 'skip',
                code: 'unsupported-statement',
                object,
                message: `skipped exclusion constraint ${constraintRow.conname}`,
              },
            });
          } else {
            exclusionConstraints.push(exclusion);
          }
          if (constraintRow.backingIndexComment !== null) {
            consumedIndexComments.push(
              droppedIndexCommentFinding(constraintRow.schema, constraintRow.backingIndexName!),
            );
          }
          break;
        }
      }
    }
    if (primaryKeyMapping?.period === true) {
      findings.push({
        conname: primaryKeyMapping.conname,
        diagnostic: flagDiagnostic(
          object,
          `dropped WITHOUT OVERLAPS on primary key ${primaryKeyMapping.conname} from ${object}`,
        ),
      });
    }
    findings.sort((left, right) => compareStrings(left.conname, right.conname));
    diagnostics.push(...findings.map((finding) => finding.diagnostic));

    const constraints = canonicalizeConstraintNames(identity, {
      ...(primaryKeyMapping === undefined ? {} : { primaryKey: primaryKeyMapping.primaryKey }),
      uniqueConstraints,
      checkConstraints,
      foreignKeys,
      ...(exclusionConstraints.length === 0 ? {} : { exclusionConstraints }),
    });

    const { namedIndexes, findings: indexFindings } = mapIndexRows(
      indexesByTable.get(tableKey(row.schema, row.name)) ?? [],
      'table',
    );
    indexFindings.push(...consumedIndexComments);
    indexFindings.sort(compareIndexRowNames);
    diagnostics.push(...indexFindings.map((finding) => finding.diagnostic));

    const tablePolicies = canonicalPolicies(
      (policiesByTable.get(tableKey(row.schema, row.name)) ?? []).map(policyFromRow),
    );
    const rowLevelSecurity = canonicalRowLevelSecurity({
      enabled: row.relrowsecurity,
      forced: row.relforcerowsecurity,
    });

    modelTables.push({
      schema: row.schema,
      name: row.name,
      columns: tableColumns.map((column): Column => {
        const notNullRow = notNullByColumn.get(column.name);
        const notNullName =
          notNullRow === undefined ||
          notNullRow.conname === synthesizedNotNullName(row.name, column.name)
            ? undefined
            : notNullRow.conname;
        const notNullComment = notNullRow?.comment ?? undefined;
        const identity = identityFor(row, column, sequenceMapping.identities);
        return {
          name: column.name,
          type: column.type,
          notNull: column.attnotnull,
          ...(notNullName === undefined ? {} : { notNullName }),
          ...(notNullComment === undefined ? {} : { notNullComment }),
          ...(identity === undefined ? {} : { identity }),
          ...columnAttributes(column),
          ...(column.comment === null ? {} : { comment: column.comment }),
        };
      }),
      ...(constraints.primaryKey === undefined ? {} : { primaryKey: constraints.primaryKey }),
      foreignKeys: [...constraints.foreignKeys].sort(compareForeignKeys),
      uniqueConstraints: [...constraints.uniqueConstraints].sort(compareUniqueConstraints),
      checkConstraints: [...constraints.checkConstraints].sort(compareCheckConstraints),
      ...(constraints.exclusionConstraints === undefined
        ? {}
        : {
            exclusionConstraints: [...constraints.exclusionConstraints].sort(
              compareExclusionConstraints,
            ),
          }),
      indexes: canonicalizeIndexNames(identity, namedIndexes).sort(compareIndexes),
      policies: tablePolicies,
      ...(rowLevelSecurity === undefined ? {} : { rowLevelSecurity }),
      ...(persistence === undefined ? {} : { persistence }),
      ...(row.comment === null ? {} : { comment: row.comment }),
    });
  }

  diagnostics.push(...sequenceMapping.diagnostics);
  diagnostics.push(...viewIndexFindings.map((finding) => finding.diagnostic));
  const programmableMapping = await mapProgrammableObjects(routineRows, triggerRows, ruleRows);
  diagnostics.push(...programmableMapping.diagnostics);

  return {
    ...(detected.detectedMajor === undefined ? {} : { detectedMajor: detected.detectedMajor }),
    model: {
      tables: modelTables,
      sequences: sequenceMapping.sequences,
      views: modelViews,
      extensions: modelExtensions,
      ...(programmableMapping.routines.length === 0
        ? {}
        : { routines: programmableMapping.routines }),
      ...(programmableMapping.triggers.length === 0
        ? {}
        : { triggers: programmableMapping.triggers }),
      ...(programmableMapping.rules.length === 0 ? {} : { rules: programmableMapping.rules }),
    },
    diagnostics,
  };
}

/**
 * The soft envelope field, read without failing the catalog contract. A missing or non-integer
 * value leaves guidance unanswered and is flagged with the existing `unsupported-attribute`
 * code; a major below the supported floor is reported with the existing `parse-failure` code.
 * Neither case yields a usable detected major, so callers never receive an invalid value.
 */
function parseDetectedMajor(document: Record<string, unknown>): {
  readonly detectedMajor: number | undefined;
  readonly diagnostic: Diagnostic | undefined;
} {
  const value = document['detected_major'];
  if (typeof value !== 'number' || !Number.isInteger(value)) {
    return {
      detectedMajor: undefined,
      diagnostic: flagDiagnostic(
        'catalog payload',
        'catalog read carried no integer detected_major; version-sensitive guidance cannot be determined',
      ),
    };
  }
  if (value < MIN_DETECTED_MAJOR) {
    return {
      detectedMajor: undefined,
      diagnostic: {
        kind: 'error',
        code: 'parse-failure',
        message: `catalog read detected unsupported PostgreSQL major ${value} (floor is ${MIN_DETECTED_MAJOR})`,
      },
    };
  }
  return { detectedMajor: value, diagnostic: undefined };
}

/**
 * The `routines`, `triggers`, and `rules` sections to the model's programmable arrays and the
 * section's findings.
 *
 * Every server-decompiled definition runs through the dump importer, so catalog meaning is
 * the importer's by construction: `pg_get_functiondef` is what `pg_dump` emits for a
 * function or procedure, and `pg_get_triggerdef`/`pg_get_ruledef` for a trigger or rule. The
 * importer's diagnostics keep their wording but lose their source position, which points into
 * this synthetic text, not the catalog. `replace` is a declaration flag only and is
 * normalized false. The owner, ACL, and comment the catalog carries are attached after the
 * import: the default ACL (NULL `proacl`) states nothing, any other ACL keeps its
 * non-default grants, and when `PUBLIC` no longer holds its implicit EXECUTE the explicit
 * revoke marker is recorded so applying the model can reproduce the revocation.
 *
 * Aggregates and window functions are named and skipped, never partially modeled; a
 * single-statement SQL-standard body keeps the dump importer's own named refusal on the draft,
 * while a multi-statement `BEGIN ATOMIC` block is named and skipped because the dump splitter
 * would cut it. A trigger or rule on a view keeps the importer's
 * view-target refusal (the model's identity is table-targeted); one on a partitioned,
 * partition, or foreign relation is named and skipped, since that relation is not modeled
 * either.
 */
async function mapProgrammableObjects(
  routineRows: readonly RoutineRow[],
  triggerRows: readonly ProgrammableObjectRow[],
  ruleRows: readonly ProgrammableObjectRow[],
): Promise<ProgrammableMapping> {
  const routines: Routine[] = [];
  const triggers: Trigger[] = [];
  const rules: Rule[] = [];
  const diagnostics: Diagnostic[] = [];

  for (const row of routineRows) {
    const object = `${row.schema}.${row.name}`;
    if (row.prokind === 'a' || row.prokind === 'w') {
      const family = row.prokind === 'a' ? 'aggregate' : 'window function';
      diagnostics.push({
        kind: 'skip',
        code: 'unsupported-statement',
        object,
        message: `${family} ${object} is not represented; only functions and procedures are read`,
      });
      continue;
    }
    if (row.definition === null) {
      throw new Error(`catalog payload: routine "${object}" carries no definition`);
    }
    // pg_get_functiondef deparses a multi-statement SQL-standard body as `BEGIN ATOMIC … END`
    // with one `;` per statement, which the dump splitter cuts; importing it would surface a
    // parse failure. The single-statement `RETURN …` form still reaches the importer's named
    // `sql_body` refusal.
    if (row.hasSqlBody === true && /\bBEGIN ATOMIC\b/.test(row.definition)) {
      diagnostics.push({
        kind: 'skip',
        code: 'unsupported-statement',
        object,
        message: `routine ${object} has a multi-statement SQL-standard body; SQL-standard bodies are not represented yet`,
      });
      continue;
    }
    const imported = await importProgrammableDefinition(row.definition);
    diagnostics.push(...imported.diagnostics);
    const routine = imported.model.routines?.[0];
    if (routine === undefined) continue;
    routines.push(withRoutineMetadata(routine, row));
  }

  for (const row of triggerRows) {
    const object = `${row.schema}.${row.tableName}.${row.name}`;
    const stub = programmableTargetStub(row, 'trigger', object, diagnostics);
    if (stub === undefined) continue;
    const imported = await importProgrammableDefinition(
      `${stub}${ensureStatementEnd(row.definition)}`,
    );
    diagnostics.push(...imported.diagnostics);
    const trigger = imported.model.triggers?.[0];
    if (trigger === undefined) continue;
    triggers.push(
      withCatalogFormPositions({
        ...trigger,
        ...(row.comment === null ? {} : { comment: row.comment }),
      }),
    );
  }

  for (const row of ruleRows) {
    const object = `${row.schema}.${row.tableName}.${row.name}`;
    const stub = programmableTargetStub(row, 'rule', object, diagnostics);
    if (stub === undefined) continue;
    const imported = await importProgrammableDefinition(
      `${stub}${ensureStatementEnd(row.definition)}`,
    );
    diagnostics.push(...imported.diagnostics);
    const rule = imported.model.rules?.[0];
    if (rule === undefined) continue;
    rules.push(
      withCatalogFormPositions({
        ...rule,
        ...(row.comment === null ? {} : { comment: row.comment }),
      }),
    );
  }

  return {
    routines: [...routines].sort(compareRoutineModels),
    triggers: [...triggers].sort(compareProgrammableModels),
    rules: [...rules].sort(compareProgrammableModels),
    diagnostics,
  };
}

/**
 * The stub a trigger or rule definition needs so the importer's final pass accepts its target,
 * or `undefined` when the row is skipped first. An ordinary table gets a `CREATE TABLE`, a view
 * or materialized view a matching `CREATE VIEW`/`CREATE MATERIALIZED VIEW`, so the importer
 * records its view-target refusal on the draft (the model's identity is table-targeted only);
 * any other relation kind is named and skipped, because the model does not carry it either.
 */
function programmableTargetStub(
  row: ProgrammableObjectRow,
  family: 'trigger' | 'rule',
  object: string,
  diagnostics: Diagnostic[],
): string | undefined {
  const quoted = `${quoteIdentifierForCatalog(row.schema)}.${quoteIdentifierForCatalog(
    row.tableName,
  )}`;
  if (row.targetKind === 'r' && !row.targetIsPartition) return `CREATE TABLE ${quoted} ();\n`;
  if (row.targetKind === 'v') return `CREATE VIEW ${quoted} AS SELECT 1;\n`;
  if (row.targetKind === 'm') return `CREATE MATERIALIZED VIEW ${quoted} AS SELECT 1;\n`;
  const target = `${row.schema}.${row.tableName}`;
  diagnostics.push({
    kind: 'skip',
    code: 'unsupported-statement',
    object,
    message: `${family} ${object} targets ${
      row.targetIsPartition ? 'partition' : relationKindWord(row.targetKind)
    } ${target}; it is not represented`,
  });
  return undefined;
}

/** A relation kind letter as the diagnostic names it. */
function relationKindWord(kind: string): string {
  switch (kind) {
    case 'p':
      return 'partitioned table';
    case 'f':
      return 'foreign table';
    case 'v':
      return 'view';
    case 'm':
      return 'materialized view';
    case 'S':
      return 'sequence';
    case 'c':
      return 'composite type';
    case 'i':
      return 'index';
    default:
      return 'relation';
  }
}

/** The definition with a statement terminator: the server deparse omits the final semicolon. */
function ensureStatementEnd(definition: string): string {
  const trimmed = definition.trimEnd();
  return trimmed.endsWith(';') ? trimmed : `${trimmed};`;
}

/** One programmable definition imported through the dump importer, diagnostics de-positioned. */
interface ImportedDefinition {
  readonly model: Model;
  readonly diagnostics: readonly Diagnostic[];
}

/**
 * Imports one server-decompiled definition through the dump importer. The importer never
 * throws for a parse failure; it reports one, and a server deparse is expected to parse, so a
 * failing definition leaves the model without the object and its error in the diagnostics.
 */
async function importProgrammableDefinition(ddl: string): Promise<ImportedDefinition> {
  const imported = await importDump(ddl);
  return {
    model: imported.model,
    diagnostics: imported.diagnostics.map(withoutSourcePosition),
  };
}

/**
 * A diagnostic with its source position dropped: the importer's positions index the synthetic
 * definition text, not the catalog, and catalog diagnostics never carry one.
 */
function withoutSourcePosition(diagnostic: Diagnostic): Diagnostic {
  switch (diagnostic.kind) {
    case 'skip':
      return {
        kind: 'skip',
        code: diagnostic.code,
        object: diagnostic.object,
        message: diagnostic.message,
      };
    case 'flag':
      return {
        kind: 'flag',
        code: diagnostic.code,
        object: diagnostic.object,
        message: diagnostic.message,
      };
    case 'error':
      return { kind: 'error', code: diagnostic.code, message: diagnostic.message };
  }
}

/**
 * One imported routine with the catalog's metadata attached: `replace` is normalized false
 * (it is a declaration flag, never catalog state), the owner, ACL-derived privileges, and
 * comment are set only when the catalog states them, and refusal markers carry the catalog's
 * position-less placeholder instead of an offset into synthetic text.
 */
function withRoutineMetadata(routine: Routine, row: RoutineRow): Routine {
  const privileges = routinePrivileges(row);
  return withCatalogFormPositions({
    ...withoutReplace(routine),
    body: pgDumpBody(routine.body),
    ...(row.owner === null ? {} : { owner: row.owner }),
    ...(privileges === undefined ? {} : { privileges }),
    ...(row.comment === null ? {} : { comment: row.comment }),
  });
}

/** The routine without its declaration-only `replace` flag: the catalog never states it. */
function withoutReplace(routine: Routine): Routine {
  const copy = { ...routine } as { -readonly [K in keyof Routine]: Routine[K] };
  delete copy.replace;
  return copy;
}

/**
 * The routine body re-tagged the way `pg_dump` writes it. `pg_get_functiondef` wraps the body
 * in `$function$…$function$`, while `pg_dump` builds its own dollar quote: it starts from `$`
 * and extends the opening delimiter (`$_`, `$_X`, `$_XX`, …) until the body does not contain
 * it. The body text is opaque and identical either way; only the tag differs, and the model
 * compares bodies as bytes, so the catalog read must spell the tag exactly as a dump import
 * does or every routine would diff against itself. A non-dollar-quoted body (`AS 'file',
 * 'symbol'`) is already in the dump's spelling and is returned unchanged.
 */
function pgDumpBody(body: string): string {
  const opening = /^\$([A-Za-z_\u0080-\uffff][A-Za-z0-9_\u0080-\uffff]*)?\$/.exec(body);
  if (opening === null) return body;
  const tag = opening[0];
  if (body.length < tag.length * 2 || !body.endsWith(tag)) return body;
  const content = body.slice(tag.length, body.length - tag.length);
  let middle = '';
  while (content.includes(`$${middle}`)) {
    middle = middle === '' ? '_' : `${middle}X`;
  }
  const chosen = `$${middle}$`;
  return `${chosen}${content}${chosen}`;
}

/** A refusal marker's stable catalog placeholder: the catalog has no source offset. */
const CATALOG_FORM_POSITION: SourcePosition = { offset: 0, line: 1, column: 1 };

/**
 * One imported trigger, rule, or routine with its refusal markers re-positioned: the importer's
 * positions index the synthetic definition text, which is not the source the model records.
 */
function withCatalogFormPositions<
  Object extends {
    readonly unsupportedForms?: readonly ProgrammableUnsupportedForm[];
  },
>(object: Object): Object {
  if (object.unsupportedForms === undefined) return object;
  return {
    ...object,
    unsupportedForms: object.unsupportedForms.map((form) => ({
      ...form,
      position: CATALOG_FORM_POSITION,
    })),
  };
}

/**
 * The routine's privileges from its exploded ACL, or `undefined` when nothing is stated.
 *
 * A NULL `proacl` is PostgreSQL's default ACL: `PUBLIC` holds EXECUTE implicitly and the owner
 * holds it explicitly, so nothing needs to be stated and `pg_dump` emits no ACL statement.
 * For any other ACL, entries matching those two implicit defaults are dropped (as `pg_dump`
 * drops them), every remaining entry is a grant, and a missing `PUBLIC` EXECUTE records the
 * explicit revoke marker. The marker's and each grant's privilege list canonicalizes to
 * `['execute']` (EXECUTE is a function's only privilege), the same spelling the dump importer
 * produces for a hand-written `GRANT EXECUTE`, so the two read paths never diff by spelling.
 */
function routinePrivileges(row: RoutineRow): readonly RoutinePrivilege[] | undefined {
  if (row.aclIsNull === true) return undefined;
  const grants: RoutinePrivilege[] = [];
  let publicExecute = false;
  let ownerExecute = false;
  for (const entry of row.privileges ?? []) {
    if (entry.grantee === 'PUBLIC') {
      publicExecute = true;
      if (!entry.grantOption) continue;
    }
    if (entry.grantee === row.owner) {
      ownerExecute = true;
      if (!entry.grantOption) continue;
    }
    grants.push({
      grantee: entry.grantee,
      privileges: 'ALL',
      action: 'grant',
      ...(entry.grantOption ? { grantOption: true } : {}),
    });
  }
  if (!publicExecute) {
    grants.push({ grantee: 'PUBLIC', privileges: 'ALL', action: 'revoke' });
  }
  // The owner's EXECUTE is part of the default ACL too: an ACL without it records the same
  // explicit revoke marker as a missing PUBLIC EXECUTE, so applying the model reproduces it.
  if (!ownerExecute && row.owner !== null) {
    grants.push({ grantee: row.owner, privileges: 'ALL', action: 'revoke' });
  }
  const canonical = canonicalRoutinePrivileges(grants);
  return canonical.length === 0 ? undefined : canonical;
}

/** Routines in the importer's canonical identity order: schema, name, then argument types. */
function compareRoutineModels(left: Routine, right: Routine): number {
  return (
    compareStrings(left.schema, right.schema) ||
    compareStrings(left.name, right.name) ||
    compareStringArrays(left.args, right.args)
  );
}

/** Triggers and rules in canonical identity order: target table, then their own name. */
function compareProgrammableModels(left: Trigger | Rule, right: Trigger | Rule): number {
  return (
    compareStrings(left.table.schema, right.table.schema) ||
    compareStrings(left.table.name, right.table.name) ||
    compareStrings(left.name, right.name)
  );
}

/** The ordinary table a column, key, index, constraint, or not-null row must reference. */
function requireOrdinaryTable(
  tablesByKey: ReadonlyMap<string, TableRow>,
  key: string,
  schema: string,
  tableName: string,
  rowKind: string,
): TableRow {
  const row = tablesByKey.get(key);
  if (row === undefined) {
    throw new Error(
      `catalog payload: ${rowKind} for "${schema}.${tableName}" references an unknown table`,
    );
  }
  if (row.relkind !== 'r' || row.relispartition) {
    throw new Error(
      `catalog payload: ${rowKind} for "${schema}.${tableName}" belongs to a partitioned relation`,
    );
  }
  return row;
}

/**
 * The deferred-state flags of one ordinary table's column: generation, the one remaining
 * unmodeled column feature. Identity now attaches from the `sequences` section; the default
 * expression, the explicit collation, storage, and compression travel the model and carry no
 * flag. A generated column keeps its flag and never reads the generation expression its
 * `atthasdef` marks as a default.
 */
function columnDiagnostics(object: string, column: ColumnRow): Diagnostic[] {
  const diagnostics: Diagnostic[] = [];
  const flag = (text: string): void => {
    diagnostics.push({
      kind: 'flag',
      code: 'unsupported-attribute',
      object,
      message: `column ${column.name} ${text}`,
    });
  };
  if (column.attgenerated !== '') {
    flag('is generated; generation is not represented yet');
  }
  return diagnostics;
}

/** One sequence finding: its sequence row orders it among the section's findings. */
interface SequenceFinding {
  readonly row: SequenceRow;
  readonly diagnostic: Diagnostic;
}

/** One sequence owner resolved against the payload's tables. */
type ResolvedSequenceOwner =
  | { readonly kind: 'mapped'; readonly table: TableRow; readonly column: ColumnRow }
  | { readonly kind: 'unread'; readonly schema: string; readonly table: string };

/**
 * The `sequences` section to the model's sequences, the identity attachments its rows name,
 * and the section's deferred-state findings. Identity rows never become model sequences; a row
 * owned by an unread relation or a dropped attribute is consumed with a skip finding, which
 * takes precedence over its persistence flag. Duplicate names, an owner column a read table
 * does not carry, and a missing, duplicated, non-identity, or non-integer identity attachment
 * are payload-contract throws.
 */
function mapSequences(
  rows: readonly SequenceRow[],
  tablesByKey: ReadonlyMap<string, TableRow>,
  columnsByTable: ReadonlyMap<string, readonly ColumnRow[]>,
): SequenceMapping {
  const ordered = [...rows].sort(compareSequenceRows);
  const seen = new Set<string>();
  for (const row of ordered) {
    const key = tableKey(row.schema, row.name);
    if (seen.has(key)) {
      throw new Error(`catalog payload: duplicate sequence "${row.schema}.${row.name}"`);
    }
    seen.add(key);
  }

  const identities = new Map<string, MappedIdentity>();
  const sequences: Sequence[] = [];
  const findings: SequenceFinding[] = [];

  for (const row of ordered) {
    if (row.ownerKind === null) {
      sequences.push(sequenceFromRow(row));
      const finding = ordinarySequencePersistenceFinding(row);
      if (finding !== undefined) findings.push({ row, diagnostic: finding });
      continue;
    }

    const owner = resolveSequenceOwner(row, tablesByKey, columnsByTable);
    if (owner.kind === 'unread') {
      const object = `${row.schema}.${row.name}`;
      findings.push({
        row,
        diagnostic: {
          kind: 'skip',
          code: 'unsupported-statement',
          object,
          message: `sequence ${object} belongs to unread relation ${owner.schema}.${owner.table}; it is not represented`,
        },
      });
      continue;
    }

    if (row.ownerKind === 'owned') {
      sequences.push(
        sequenceFromRow(row, {
          table: { schema: owner.table.schema, name: owner.table.name },
          column: owner.column.name,
        }),
      );
      const finding = ordinarySequencePersistenceFinding(row);
      if (finding !== undefined) findings.push({ row, diagnostic: finding });
      continue;
    }

    const place = `${owner.table.schema}.${owner.table.name}.${owner.column.name}`;
    if (owner.column.attidentity === '') {
      throw new Error(
        `catalog payload: internal sequence "${row.schema}.${row.name}" is owned by column "${place}", which is not an identity column`,
      );
    }
    const columnKey = sequenceOwnerKey(owner.table.schema, owner.table.name, owner.column.name);
    if (identities.has(columnKey)) {
      throw new Error(
        `catalog payload: identity column "${place}" has more than one internal sequence`,
      );
    }
    identities.set(columnKey, { row, table: owner.table, column: owner.column });
  }

  for (const mapped of identities.values()) {
    if (mapped.row.persistence === mapped.table.relpersistence) continue;
    findings.push({ row: mapped.row, diagnostic: identityPersistenceFinding(mapped) });
  }

  findings.sort(compareSequenceFindings);
  return {
    sequences,
    identities,
    diagnostics: findings.map((finding) => finding.diagnostic),
  };
}

/**
 * A sequence row's owner reference: a mapped ordinary table with a read column, or an unread
 * relation — absent, partitioned, or with a dropped attribute. A named owner column that an
 * otherwise-read ordinary table does not carry is contract drift, as is an owned row with no
 * owner table at all.
 */
function resolveSequenceOwner(
  row: SequenceRow,
  tablesByKey: ReadonlyMap<string, TableRow>,
  columnsByTable: ReadonlyMap<string, readonly ColumnRow[]>,
): ResolvedSequenceOwner {
  if (row.ownerSchema === null || row.ownerTable === null) {
    throw new Error(
      `catalog payload: sequence "${row.schema}.${row.name}" declares an owner but carries no owner schema or owner table`,
    );
  }
  const table = tablesByKey.get(tableKey(row.ownerSchema, row.ownerTable));
  if (table === undefined || table.relkind !== 'r' || table.relispartition) {
    return { kind: 'unread', schema: row.ownerSchema, table: row.ownerTable };
  }
  if (row.ownerColumn === null) {
    return { kind: 'unread', schema: row.ownerSchema, table: row.ownerTable };
  }
  const column = (columnsByTable.get(tableKey(table.schema, table.name)) ?? []).find(
    (candidate) => candidate.name === row.ownerColumn,
  );
  if (column === undefined) {
    throw new Error(
      `catalog payload: sequence "${row.schema}.${row.name}" is owned by column "${table.schema}.${table.name}.${row.ownerColumn}", which is not a read column of its table`,
    );
  }
  return { kind: 'mapped', table, column };
}

/** One ordinary sequence row, with its owner when it has one, in effective values. */
function sequenceFromRow(row: SequenceRow, ownedBy?: SequenceOwner): Sequence {
  return {
    ...effectiveSequence({
      schema: row.schema,
      name: row.name,
      dataType: row.dataType,
      increment: row.increment,
      minValue: row.minValue,
      maxValue: row.maxValue,
      start: row.start,
      cache: row.cache,
      cycle: row.cycle,
      ...(ownedBy === undefined ? {} : { ownedBy }),
    }),
    ...(row.comment === null ? {} : { comment: row.comment }),
  };
}

/**
 * One owner's index rows in stored-name order: the named model indexes beside the diagnostics
 * they raise. Tables and materialized views share this path; only the envelope's owner kind
 * differs, so both keep the valid/ready skip, the tablespace flag while the index is still
 * modeled, and the comment copied onto the modeled index.
 */
function mapIndexRows(
  rows: readonly IndexRow[],
  ownerKind: 'table' | 'view',
): { readonly namedIndexes: NamedIndex[]; readonly findings: IndexFinding[] } {
  const namedIndexes: NamedIndex[] = [];
  const findings: IndexFinding[] = [];
  for (const indexRow of [...rows].sort(compareIndexRowNames)) {
    const indexObject = `${indexRow.schema}.${indexRow.indexName}`;
    if (!indexRow.valid || !indexRow.ready) {
      findings.push({
        indexName: indexRow.indexName,
        diagnostic: {
          kind: 'skip',
          code: 'unsupported-statement',
          object: indexObject,
          message: `index ${indexObject} is not valid and ready; invalid indexes are not represented yet`,
        },
      });
      continue;
    }
    const envelope = classifyIndexEnvelope(indexRow.create, indexRow.definition, ownerKind);
    if (envelope.kind === 'skip') {
      findings.push({
        indexName: indexRow.indexName,
        diagnostic: {
          kind: 'skip',
          code: 'unsupported-statement',
          object: indexObject,
          message: `skipped CREATE INDEX ${indexObject} (${envelope.reason})`,
        },
      });
      continue;
    }
    if (indexRow.tablespace !== null) {
      findings.push({
        indexName: indexRow.indexName,
        diagnostic: {
          kind: 'flag',
          code: 'unsupported-attribute',
          object: indexObject,
          message: `index ${indexObject} is on tablespace ${indexRow.tablespace}; tablespaces are not represented yet`,
        },
      });
    }
    namedIndexes.push({
      indexName: indexRow.indexName,
      index: {
        unique: envelope.unique,
        columns: envelope.columns,
        ...(envelope.include === undefined ? {} : { include: envelope.include }),
        ...(envelope.where === undefined ? {} : { where: envelope.where }),
        ...(indexRow.comment === null ? {} : { comment: indexRow.comment }),
      },
    });
  }
  return { namedIndexes, findings };
}

/**
 * One view row as the model spells it: `pg_get_viewdef`'s statement terminator dropped and
 * the body whitespace-normalized with the dump importer's canonicalizer, so both sides of the
 * import congruence agree. `indexes` is present only when at least one index row mapped into the
 * model; ordinary views and index-less materialized views keep no field. `checkOption` and
 * `comment` are present exactly when the catalog states them, never as undefined keys.
 */
function viewFromRow(row: ViewRow, indexes?: readonly Index[]): View {
  return {
    schema: row.schema,
    name: row.name,
    materialized: row.materialized,
    definition: viewDefinition(row.definition),
    ...(row.columns === undefined || row.columns.length === 0
      ? {}
      : {
          columns: row.columns.map((column) => ({
            name: column.name,
            type: column.type,
            ...(column.comment === undefined ? {} : { comment: column.comment }),
          })),
        }),
    ...(row.dependsOn === undefined || row.dependsOn.length === 0
      ? {}
      : { dependsOn: row.dependsOn.map((dependency) => ({ ...dependency })) }),
    ...(indexes === undefined ? {} : { indexes: [...indexes] }),
    ...(row.checkOption === null ? {} : { checkOption: row.checkOption }),
    ...(row.comment === null ? {} : { comment: row.comment }),
  };
}

/**
 * One extension row as the model spells it: the name and install schema, with the comment
 * present exactly when the catalog states a non-empty one. The OID and the built-in filter
 * never travel.
 */
function extensionFromRow(row: ExtensionRow): Extension {
  return {
    name: row.name,
    schema: row.schema,
    ...(row.comment === null ? {} : { comment: row.comment }),
  };
}

/**
 * The model's definition text for a `pg_get_viewdef` body: exactly one trailing statement
 * terminator drops, as `pg_dump` strips it, and then `normalizeSourceText` canonicalizes the
 * rest — the same forms the dump importer stores from the dumped DDL.
 */
function viewDefinition(definition: string): string {
  const body = definition.endsWith(';') ? definition.slice(0, -1) : definition;
  return normalizeSourceText(body);
}

/** The flag an ordinary sequence's non-default persistence carries; the sequence still maps. */
function ordinarySequencePersistenceFinding(row: SequenceRow): Diagnostic | undefined {
  if (row.persistence === 'p') return undefined;
  const word = row.persistence === 'u' ? 'unlogged' : 'temporary';
  return flagDiagnostic(
    `${row.schema}.${row.name}`,
    `sequence ${row.schema}.${row.name} is ${word}; ${word} sequence persistence is not represented yet`,
  );
}

/**
 * The flag an identity sequence whose persistence differs from its owning table's carries: the
 * object is the table (the column-flag grammar), and the column is named in the message. The
 * identity still attaches.
 */
function identityPersistenceFinding(identity: MappedIdentity): Diagnostic {
  const persistence = identity.row.persistence === 'u' ? 'unlogged' : 'logged';
  return flagDiagnostic(
    `${identity.table.schema}.${identity.table.name}`,
    `column ${identity.column.name}'s identity sequence ${identity.row.schema}.${identity.row.name} has ${persistence} persistence; identity persistence is not represented yet`,
  );
}

/**
 * The identity descriptor a mapped column's `attidentity` and its internal sequence row state,
 * in effective values. The row's actual name is always carried, as `pg_dump` states it; a
 * missing attachment or a non-integer column type is contract drift.
 */
function identityFor(
  table: TableRow,
  column: ColumnRow,
  identities: ReadonlyMap<string, MappedIdentity>,
): Identity | undefined {
  if (column.attidentity === '') return undefined;
  const place = `${table.schema}.${table.name}.${column.name}`;
  const mapped = identities.get(sequenceOwnerKey(table.schema, table.name, column.name));
  if (mapped === undefined) {
    throw new Error(`catalog payload: identity column "${place}" has no internal sequence`);
  }
  const dataType = canonicalIntType(column.type);
  if (dataType === undefined) {
    throw new Error(
      `catalog payload: identity column "${place}" has type "${column.type}", which is not an integer type`,
    );
  }
  // The sequence row's comment is already normalized by `parseSequenceRow`; reading it again
  // keeps the shared comment posture at the attach site. `effectiveIdentity` never carries the
  // key, so a conditional spread here keeps uncommented identities byte-identical.
  const comment = expectCommentText(
    mapped.row as unknown as Record<string, unknown>,
    `catalog payload sequence "${mapped.row.schema}.${mapped.row.name}"`,
    'comment',
  );
  return {
    ...effectiveIdentity(dataType, {
      generated: identityGeneration(column.attidentity, place),
      sequenceName: { schema: mapped.row.schema, name: mapped.row.name },
      increment: mapped.row.increment,
      minValue: mapped.row.minValue,
      maxValue: mapped.row.maxValue,
      start: mapped.row.start,
      cache: mapped.row.cache,
      cycle: mapped.row.cycle,
    }),
    ...(comment === null ? {} : { comment }),
  };
}

/** The model mode an `attidentity` letter states (`'a'` always, `'d'` by default). */
function identityGeneration(value: string, place: string): IdentityGeneration {
  if (value === 'a') return 'always';
  if (value === 'd') return 'by default';
  throw new Error(`catalog payload: identity column "${place}" has unknown attidentity "${value}"`);
}

/** The key an identity attachment groups by: table identity plus column name. */
function sequenceOwnerKey(schema: string, name: string, column: string): string {
  return `${tableKey(schema, name)}\u0000${column}`;
}

/** Payload sequence order, the order the duplicate and contract checks walk. */
function compareSequenceRows(left: SequenceRow, right: SequenceRow): number {
  return compareStrings(left.schema, right.schema) || compareStrings(left.name, right.name);
}

/** Canonical view order, mirroring the importer's `compareViews`: schema, then name. */
function compareViewRows(left: ViewRow, right: ViewRow): number {
  return compareStrings(left.schema, right.schema) || compareStrings(left.name, right.name);
}

/** Canonical extension order, mirroring the importer's `compareExtensions`: name only. */
function compareExtensionRows(left: ExtensionRow, right: ExtensionRow): number {
  return compareStrings(left.name, right.name);
}

/** Sequence findings' order: the finding sequence's schema, then name. */
function compareSequenceFindings(left: SequenceFinding, right: SequenceFinding): number {
  return compareSequenceRows(left.row, right.row);
}

/** PostgreSQL's `attstorage` letters, as the model spells them. */
const COLUMN_STORAGE_LETTERS: Readonly<Record<string, ColumnStorage>> = {
  p: 'plain',
  e: 'external',
  x: 'extended',
  m: 'main',
};

/** PostgreSQL's `attcompression` letters, as the model spells them. */
const COLUMN_COMPRESSION_LETTERS: Readonly<Record<string, ColumnCompression>> = {
  p: 'pglz',
  l: 'lz4',
};

/**
 * The canonical column fields the catalog's explicit-only gates carry: the default expression
 * in the dump importer's normalized form and the explicit collation, storage, and compression,
 * each present exactly when the catalog states it. Absent keys stay absent — the model's
 * absent state — so a column the catalog reads clean maps byte-identically to its import.
 */
function columnAttributes(
  row: ColumnRow,
): Pick<Column, 'default' | 'collation' | 'storage' | 'compression' | 'statisticsTarget'> {
  const defaultText = columnDefault(row);
  const collation = explicitCollation(row);
  const storage = explicitStorage(row);
  const compression = explicitCompression(row);
  const statisticsTarget = explicitStatisticsTarget(row);
  return {
    ...(defaultText === undefined ? {} : { default: defaultText }),
    ...(collation === undefined ? {} : { collation }),
    ...(storage === undefined ? {} : { storage }),
    ...(compression === undefined ? {} : { compression }),
    ...(statisticsTarget === undefined ? {} : { statisticsTarget }),
  };
}

/**
 * The default expression the row states, whitespace-normalized with the dump importer's
 * semantics (`extractDefaultText`'s), or `undefined` when there is none. A generated column
 * keeps its flag and never reads a default, and `atthasdef` without an attrdef row — a NULL
 * `pg_get_expr` — reads as no default.
 */
function columnDefault(row: ColumnRow): string | undefined {
  if (row.attgenerated !== '' || !row.atthasdef || row.default === null) return undefined;
  return normalizeSourceText(row.default);
}

/**
 * The explicit collation's `pg_dump` spelling, or `undefined` when the column's collation is
 * its type's — the catalog's explicit-only marker. The SQL already gates the same way, so the
 * spelling arrives exactly for the explicit case; the gate is repeated here because the
 * canonicalization rule is the mapper's.
 */
function explicitCollation(row: ColumnRow): string | undefined {
  if (row.attcollation === 0 || row.attcollation === row.typcollation) return undefined;
  return row.collation ?? undefined;
}

/**
 * The modeled storage method the row states explicitly — the letter mapped to its word — or
 * `undefined` when the storage is the type's. A letter outside PostgreSQL's set is a payload
 * contract violation.
 */
function explicitStorage(row: ColumnRow): ColumnStorage | undefined {
  if (row.attstorage === row.typstorage) return undefined;
  const storage = COLUMN_STORAGE_LETTERS[row.attstorage];
  if (storage === undefined) {
    throw new Error(`catalog payload: unknown attstorage letter "${row.attstorage}"`);
  }
  return storage;
}

/**
 * The modeled compression method the row states explicitly — the letter mapped to its word —
 * or `undefined` when no method is stated (the empty string on the PostgreSQL 13 floor
 * included). A letter outside PostgreSQL's set is a payload contract violation.
 */
function explicitCompression(row: ColumnRow): ColumnCompression | undefined {
  if (row.attcompression === '') return undefined;
  const compression = COLUMN_COMPRESSION_LETTERS[row.attcompression];
  if (compression === undefined) {
    throw new Error(`catalog payload: unknown attcompression letter "${row.attcompression}"`);
  }
  return compression;
}

/**
 * The statistics target the row states explicitly, or `undefined` for the server default.
 * PostgreSQL 13–17 report the default as `-1` and PostgreSQL 18 as SQL null; both mean absent.
 * A target of `0` is a stated value ("no statistics") and is carried verbatim.
 */
function explicitStatisticsTarget(row: ColumnRow): number | undefined {
  if (row.attstattarget === null || row.attstattarget === -1) return undefined;
  return row.attstattarget;
}

/** One table's primary key before conventional-name stripping. */
interface PrimaryKeyMapping {
  readonly conname: string;
  readonly primaryKey: PrimaryKey;
  readonly period: boolean;
  readonly backingIndexName: string;
  readonly backingIndexComment: string | null;
}

/**
 * The table's primary key from its key rows: columns in key order, the deferrability the rows
 * carry, the stored name (the canonicalizer strips the conventional form), and the comment,
 * attached only when the row carries one. The backing index's name and description ride along
 * for the index-phase comment flag; the model has no slot for either. The grouping pass
 * already requires every row of one primary key to agree on `conname`, deferrability, the
 * temporal flag, the comment, and both backing-index fields.
 */
function primaryKeyFor(rows: readonly PrimaryKeyRow[] | undefined): PrimaryKeyMapping | undefined {
  if (rows === undefined || rows.length === 0) return undefined;
  const ordered = [...rows].sort((left, right) => left.ordinal - right.ordinal);
  const first = ordered[0]!;
  const primaryKey: Mutable<PrimaryKey> = {
    name: first.conname,
    columns: ordered.map((row) => row.attname),
  };
  applyRowDeferrability(first, primaryKey);
  if (first.comment !== null) primaryKey.comment = first.comment;
  return {
    conname: first.conname,
    primaryKey,
    period: first.period,
    backingIndexName: first.backingIndexName,
    backingIndexComment: first.backingIndexComment,
  };
}

/** Applies the catalog's deferrability pair to a constraint, `INITIALLY DEFERRED` implying it. */
function applyRowDeferrability(
  row: { readonly deferrable: boolean | null; readonly deferred: boolean | null },
  target: Mutable<PrimaryKey | UniqueConstraint | ForeignKey>,
): void {
  if (row.deferrable === true || row.deferred === true) target.deferrable = true;
  if (row.deferred === true) target.initiallyDeferred = true;
}

/**
 * The per-kind non-null matrix: a field the kind requires must be present, and a field outside
 * the kind's read set must be null, so a uniform row cannot smuggle a contradictory state past
 * the mapper. The check kind's deferrability pair is optional — it is read only for the
 * defensive diagnostic — and everything else is exact.
 */
function validateConstraintRow(row: ConstraintRow): void {
  const place = `${row.schema}.${row.tableName}.${row.conname}`;
  const requirePresent = (fields: readonly (keyof ConstraintRow)[]): void => {
    for (const field of fields) {
      if (row[field] === null) {
        throw new Error(`catalog payload: ${row.kind} constraint "${place}" is missing ${field}`);
      }
    }
  };
  const requireAbsent = (fields: readonly (keyof ConstraintRow)[]): void => {
    for (const field of fields) {
      if (row[field] !== null) {
        throw new Error(
          `catalog payload: ${row.kind} constraint "${place}" carries ${field} outside its kind`,
        );
      }
    }
  };
  switch (row.kind) {
    case 'unique':
      requirePresent([
        'columns',
        'deferrable',
        'deferred',
        'validated',
        'nullsNotDistinct',
        'including',
        'period',
        'backingIndexName',
      ]);
      requireAbsent([
        'expression',
        'referencedSchema',
        'referencedTable',
        'referencedColumns',
        'onUpdate',
        'onDelete',
        'matchType',
        'deleteSetColumnList',
        'enforced',
        'noInherit',
      ]);
      return;
    case 'check':
      requirePresent(['expression', 'validated', 'enforced', 'noInherit']);
      requireAbsent([
        'columns',
        'referencedSchema',
        'referencedTable',
        'referencedColumns',
        'onUpdate',
        'onDelete',
        'matchType',
        'deleteSetColumnList',
        'nullsNotDistinct',
        'including',
        'period',
        'backingIndexName',
        'backingIndexComment',
      ]);
      return;
    case 'foreign-key':
      requirePresent([
        'columns',
        'referencedSchema',
        'referencedTable',
        'referencedColumns',
        'onUpdate',
        'onDelete',
        'matchType',
        'deleteSetColumnList',
        'deferrable',
        'deferred',
        'validated',
        'enforced',
        'period',
      ]);
      requireAbsent([
        'expression',
        'noInherit',
        'nullsNotDistinct',
        'including',
        'backingIndexName',
        'backingIndexComment',
      ]);
      return;
    case 'exclusion':
      requireAbsent([
        'columns',
        'expression',
        'referencedSchema',
        'referencedTable',
        'referencedColumns',
        'onUpdate',
        'onDelete',
        'matchType',
        'deleteSetColumnList',
        'validated',
        'enforced',
        'noInherit',
        'nullsNotDistinct',
        'including',
        'period',
      ]);
  }
}

/** One unique constraint row as the model spells it; the caller adds the diagnostics. */
function uniqueConstraintFromRow(row: ConstraintRow): UniqueConstraint {
  const uniqueConstraint: Mutable<UniqueConstraint> = {
    name: row.conname,
    columns: [...row.columns!],
  };
  applyRowDeferrability(row, uniqueConstraint);
  if (row.comment !== null) uniqueConstraint.comment = row.comment;
  return uniqueConstraint;
}

/** One exclusion constraint row as the model spells it, or `undefined` when the row is incomplete. */
function exclusionConstraintFromRow(
  row: ConstraintRow,
  identity: TableIdentity,
): ExclusionConstraint | undefined {
  const definition = row.exclusion;
  if (
    definition === undefined ||
    definition === null ||
    row.deferrable === null ||
    row.deferred === null
  ) {
    return undefined;
  }
  const exclusionConstraint: Mutable<ExclusionConstraint> = { elements: definition.elements };
  if (row.conname !== synthesizedExclusionConstraintName(identity, exclusionConstraint)) {
    exclusionConstraint.name = row.conname;
  }
  if (definition.accessMethod !== undefined)
    exclusionConstraint.accessMethod = definition.accessMethod;
  if (definition.where !== undefined) exclusionConstraint.where = definition.where;
  if (row.deferrable) exclusionConstraint.deferrable = true;
  if (row.deferred) exclusionConstraint.initiallyDeferred = true;
  if (row.comment !== null) exclusionConstraint.comment = row.comment;
  return exclusionConstraint;
}

/** The unique constraint's unrepresentable attributes, in the pinned order. */
function uniqueConstraintFindings(row: ConstraintRow, object: string): ConstraintFinding[] {
  const findings: ConstraintFinding[] = [];
  if (row.nullsNotDistinct === true) {
    findings.push(constraintFlag(row, object, 'NULLS NOT DISTINCT'));
  }
  if (row.including === true) findings.push(constraintFlag(row, object, 'INCLUDE'));
  if (row.period === true) findings.push(constraintFlag(row, object, 'WITHOUT OVERLAPS'));
  if (row.validated === false) findings.push(constraintFlag(row, object, 'NOT VALID'));
  return findings;
}

/** One check constraint row as the model spells it; the expression is normalized, not rewritten. */
function checkConstraintFromRow(row: ConstraintRow): CheckConstraint {
  const checkConstraint: Mutable<CheckConstraint> = {
    name: row.conname,
    expression: normalizeSourceText(row.expression!),
  };
  const enforcement = constraintEnforcementFromRow(row);
  if (enforcement !== undefined) checkConstraint.enforcement = enforcement;
  if (row.comment !== null) checkConstraint.comment = row.comment;
  return checkConstraint;
}

/** The check constraint's unrepresentable attributes: `NO INHERIT`, then deferrability. */
function checkConstraintFindings(row: ConstraintRow, object: string): ConstraintFinding[] {
  const findings: ConstraintFinding[] = [];
  if (row.noInherit === true) findings.push(constraintFlag(row, object, 'NO INHERIT'));
  if (row.deferrable === true || row.deferred === true) {
    findings.push(constraintFlag(row, object, 'deferrability'));
  }
  return findings;
}

/** One foreign key row as the model spells it; `NO ACTION` stays absent as the importer models it. */
function foreignKeyFromRow(row: ConstraintRow): ForeignKey {
  const foreignKey: Mutable<ForeignKey> = {
    name: row.conname,
    columns: [...row.columns!],
    referencedTable: { schema: row.referencedSchema!, name: row.referencedTable! },
    referencedColumns: [...row.referencedColumns!],
  };
  const onUpdate = referentialAction(row.onUpdate ?? undefined);
  if (onUpdate !== undefined) foreignKey.onUpdate = onUpdate;
  const onDelete = referentialAction(row.onDelete ?? undefined);
  if (onDelete !== undefined) foreignKey.onDelete = onDelete;
  const enforcement = constraintEnforcementFromRow(row);
  if (enforcement !== undefined) foreignKey.enforcement = enforcement;
  applyRowDeferrability(row, foreignKey);
  if (row.comment !== null) foreignKey.comment = row.comment;
  return foreignKey;
}

/** The foreign key's unrepresentable attributes, in the importer's order. */
function foreignKeyFindings(row: ConstraintRow, object: string): ConstraintFinding[] {
  const findings: ConstraintFinding[] = [];
  if (row.matchType === 'f') findings.push(constraintFlag(row, object, 'MATCH FULL'));
  if (row.matchType === 'p') findings.push(constraintFlag(row, object, 'MATCH PARTIAL'));
  if (row.deleteSetColumnList === true) findings.push(constraintFlag(row, object, 'column list'));
  if (row.period === true) findings.push(constraintFlag(row, object, 'PERIOD'));
  return findings;
}

/**
 * The enforcement pair the catalog states, decoded into the model's three reachable states:
 * valid and enforced is the absent default, not validated but enforced is `not-valid`, and
 * neither is `not-enforced` (the combined `NOT VALID NOT ENFORCED` collapses there, as the
 * server reports it). Validated but not enforced is unreachable and a contract throw.
 */
function constraintEnforcementFromRow(row: ConstraintRow): ConstraintEnforcement | undefined {
  if (row.validated === true && row.enforced === true) return undefined;
  if (row.validated === false && row.enforced === true) return 'not-valid';
  if (row.validated === false && row.enforced === false) return 'not-enforced';
  throw new Error(
    `catalog payload: constraint "${row.schema}.${row.tableName}.${row.conname}" is validated but not enforced`,
  );
}

/** One folded constraint finding: its stored name orders it among the table's findings. */
interface ConstraintFinding {
  readonly conname: string;
  readonly diagnostic: Diagnostic;
}

/**
 * One folded index finding: the stored index name orders it among the table's index-phase
 * findings — standalone-index diagnostics and dropped comments on constraint-backed indexes
 * alike. Index-phase names are unique per table (a consumed index never also appears as a
 * standalone row), so the name alone is the whole order.
 */
interface IndexFinding {
  readonly indexName: string;
  readonly diagnostic: Diagnostic;
}

/**
 * The dropped comment on a constraint-backed index, in the import's grammar: the model cannot
 * carry an index comment on a primary-key or unique constraint's backing index, so the flag
 * names the index relation and states the drop, with no `position`.
 */
function droppedIndexCommentFinding(schema: string, indexName: string): IndexFinding {
  const object = `${schema}.${indexName}`;
  return {
    indexName,
    diagnostic: flagDiagnostic(object, `dropped comment from ${object}`),
  };
}

/** A constraint flag in the importer's grammar: `dropped <attribute> on <kind> <name> from <object>`. */
function constraintFlag(
  row: ConstraintRow,
  object: string,
  description: string,
): ConstraintFinding {
  const label =
    row.kind === 'unique'
      ? 'unique constraint'
      : row.kind === 'check'
        ? 'check constraint'
        : 'foreign key';
  return {
    conname: row.conname,
    diagnostic: flagDiagnostic(
      object,
      `dropped ${description} on ${label} ${row.conname} from ${object}`,
    ),
  };
}

/** A flag diagnostic with the import module's code and grammar; `position` stays absent. */
function flagDiagnostic(object: string, message: string): Diagnostic {
  return { kind: 'flag', code: 'unsupported-attribute', object, message };
}

/** The identity key that never collides across dot-carrying names, as `import.ts` keys them. */
function tableKey(schema: string, name: string): string {
  return `${schema}\u0000${name}`;
}

/** One classified catalog index: the stored index name beside the model index's structure. */
export interface NamedIndex {
  readonly indexName: string;
  readonly index: Index;
}

/**
 * Canonicalizes server-generated index names back to unnamed, mirroring the dump importer's
 * `canonicalizeIndexNames`: a stored name equal to `synthesizedIndexName` — the server form,
 * PostgreSQL's 63-byte truncation included — is stripped, unless an unnamed entry with the
 * same structure key already exists, in which case the name is kept. Rows must arrive in
 * stored-name order; stripped entries keep that order among themselves, and the caller
 * stable-sorts by `name ?? ''` exactly as `finalizeTable` does. In a live catalog every row
 * arrives named and same-schema index names are unique, so two strippable names cannot
 * collide: the guard is unreachable there, kept for parity with the importer and pinned by
 * the unit suite. Exported for the unit suite alongside `mapCatalog`; deliberately not
 * re-exported from `index.ts`.
 */
export function canonicalizeIndexNames(
  identity: TableIdentity,
  rows: readonly NamedIndex[],
): Index[] {
  const seen = new Set<string>();
  const indexes: Index[] = [];
  for (const row of rows) {
    const structure: {
      name?: string;
      unique: boolean;
      columns: Index['columns'];
      include?: readonly string[];
      where?: string;
      comment?: string;
    } = {
      unique: row.index.unique,
      columns: [...row.index.columns],
      ...(row.index.include === undefined ? {} : { include: [...row.index.include] }),
      ...(row.index.where === undefined ? {} : { where: row.index.where }),
      ...(row.index.comment === undefined ? {} : { comment: row.index.comment }),
    };
    const key = indexStructureKey(structure);
    if (row.indexName === synthesizedIndexName(identity, structure) && !seen.has(key)) {
      seen.add(key);
    } else {
      structure.name = row.indexName;
    }
    indexes.push(structure);
  }
  return indexes;
}

/** A table's constraints as the catalog read stores them, arrays in stored-name order. */
export interface CatalogConstraints {
  readonly primaryKey?: PrimaryKey;
  readonly uniqueConstraints: readonly UniqueConstraint[];
  readonly checkConstraints: readonly CheckConstraint[];
  readonly foreignKeys: readonly ForeignKey[];
  readonly exclusionConstraints?: readonly ExclusionConstraint[];
}

/**
 * Canonicalizes server-generated constraint names back to unnamed, mirroring the dump
 * importer's `canonicalizeConstraintNames`: the primary key strips iff its stored name equals
 * the prediction for the table — no twin guard, since PostgreSQL allows one primary key per
 * table — while a unique constraint, check constraint, or foreign key strips iff its stored
 * name equals the prediction and no entry with the same structure key is already unnamed or
 * was stripped earlier, in which case the name is kept. Rows must arrive in stored-name order;
 * in a live catalog every row arrives named and per-table constraint names are unique, so two
 * strippable names cannot collide: the guard is unreachable there, kept for parity with the
 * importer and pinned by the unit suite. Exported for the unit suite alongside `mapCatalog`;
 * deliberately not re-exported from `index.ts`.
 */
export function canonicalizeConstraintNames(
  identity: TableIdentity,
  constraints: CatalogConstraints,
): CatalogConstraints {
  const seenUnique = new Set<string>();
  const seenForeign = new Set<string>();
  const seenCheck = new Set<string>();
  const seenExclusion = new Set<string>();

  // Pre-scan the unnamed entries of each kind, then strip in a second, position-independent pass.
  for (const uniqueConstraint of constraints.uniqueConstraints) {
    if (uniqueConstraint.name === undefined) {
      seenUnique.add(uniqueConstraintStructureKey(uniqueConstraint));
    }
  }
  for (const foreignKey of constraints.foreignKeys) {
    if (foreignKey.name === undefined) seenForeign.add(foreignKeyStructureKey(foreignKey));
  }
  for (const checkConstraint of constraints.checkConstraints) {
    if (checkConstraint.name === undefined) {
      seenCheck.add(checkConstraintStructureKey(checkConstraint));
    }
  }
  for (const exclusionConstraint of constraints.exclusionConstraints ?? []) {
    if (exclusionConstraint.name === undefined) seenExclusion.add(exclusionConstraint.elements);
  }

  let primaryKey = constraints.primaryKey;
  if (primaryKey !== undefined && primaryKey.name === synthesizedPrimaryKeyName(identity)) {
    primaryKey = withoutName(primaryKey);
  }

  const uniqueConstraints = constraints.uniqueConstraints.map((uniqueConstraint) => {
    if (uniqueConstraint.name !== synthesizedUniqueConstraintName(identity, uniqueConstraint)) {
      return uniqueConstraint;
    }
    const key = uniqueConstraintStructureKey(uniqueConstraint);
    if (seenUnique.has(key)) return uniqueConstraint;
    seenUnique.add(key);
    return withoutName(uniqueConstraint);
  });
  const foreignKeys = constraints.foreignKeys.map((foreignKey) => {
    if (foreignKey.name !== synthesizedForeignKeyName(identity, foreignKey)) return foreignKey;
    const key = foreignKeyStructureKey(foreignKey);
    if (seenForeign.has(key)) return foreignKey;
    seenForeign.add(key);
    return withoutName(foreignKey);
  });
  const checkConstraints = constraints.checkConstraints.map((checkConstraint) => {
    if (checkConstraint.name !== synthesizedCheckConstraintName(identity, checkConstraint)) {
      return checkConstraint;
    }
    const key = checkConstraintStructureKey(checkConstraint);
    if (seenCheck.has(key)) return checkConstraint;
    seenCheck.add(key);
    return withoutName(checkConstraint);
  });

  const exclusionConstraints = (constraints.exclusionConstraints ?? []).map((entry) => {
    if (entry.name !== synthesizedExclusionConstraintName(identity, entry)) return entry;
    if (seenExclusion.has(entry.elements)) return entry;
    seenExclusion.add(entry.elements);
    return withoutName(entry);
  });

  return {
    ...(primaryKey === undefined ? {} : { primaryKey }),
    uniqueConstraints,
    checkConstraints,
    ...(constraints.exclusionConstraints === undefined ||
    constraints.exclusionConstraints.length === 0
      ? {}
      : { exclusionConstraints }),
    foreignKeys,
  };
}

/** A copy of a constraint without its `name`, the unnamed model state. */
function withoutName<Constraint extends { readonly name?: string }>(
  constraint: Constraint,
): Constraint {
  const copy: Mutable<Constraint> = { ...constraint };
  delete copy.name;
  return copy;
}

/** Canonical table order: schema, then name, plain string comparison. */
function compareTableRows(left: TableRow, right: TableRow): number {
  if (left.schema !== right.schema) return left.schema < right.schema ? -1 : 1;
  if (left.name !== right.name) return left.name < right.name ? -1 : 1;
  return 0;
}

/**
 * Stored index-name order, the order the strip pass walks and the index-phase findings sort;
 * plain string comparison over the one field both row and finding carry.
 */
function compareIndexRowNames(
  left: { readonly indexName: string },
  right: { readonly indexName: string },
): number {
  if (left.indexName !== right.indexName) return left.indexName < right.indexName ? -1 : 1;
  return 0;
}

/** Stored constraint-name order, the order the strip pass and the findings walk. */
function compareConstraintRowNames(left: ConstraintRow, right: ConstraintRow): number {
  return compareStrings(left.conname, right.conname);
}

/** Canonical index order: `name ?? ''`, plain string comparison, as `finalizeTable` sorts. */
function compareIndexes(left: Index, right: Index): number {
  const leftName = left.name ?? '';
  const rightName = right.name ?? '';
  if (leftName !== rightName) return leftName < rightName ? -1 : 1;
  return 0;
}

/** Canonical foreign-key order, mirroring core's `compareForeignKeys`. */
function compareForeignKeys(left: ForeignKey, right: ForeignKey): number {
  return (
    compareStringArrays(left.columns, right.columns) ||
    compareStrings(left.referencedTable.schema, right.referencedTable.schema) ||
    compareStrings(left.referencedTable.name, right.referencedTable.name) ||
    compareStrings(left.name ?? '', right.name ?? '')
  );
}

/** Canonical unique-constraint order, mirroring core's `compareUniqueConstraints`. */
function compareUniqueConstraints(left: UniqueConstraint, right: UniqueConstraint): number {
  return (
    compareStringArrays(left.columns, right.columns) ||
    compareStrings(left.name ?? '', right.name ?? '')
  );
}

/** Canonical check-constraint order, mirroring core's `compareCheckConstraints`. */
function compareCheckConstraints(left: CheckConstraint, right: CheckConstraint): number {
  return (
    compareStrings(left.expression, right.expression) ||
    compareStrings(left.name ?? '', right.name ?? '')
  );
}

/** Canonical exclusion-constraint order, mirroring core's comparator. */
function compareExclusionConstraints(
  left: ExclusionConstraint,
  right: ExclusionConstraint,
): number {
  return (
    compareStrings(left.elements, right.elements) ||
    compareStrings(left.name ?? '', right.name ?? '')
  );
}

/** Plain string comparison, the order every comparator above builds on. */
function compareStrings(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

/** Element-wise string-array comparison with length as the final tiebreak. */
function compareStringArrays(left: readonly string[], right: readonly string[]): number {
  const shared = Math.min(left.length, right.length);
  for (let index = 0; index < shared; index += 1) {
    const comparison = compareStrings(left[index]!, right[index]!);
    if (comparison !== 0) return comparison;
  }
  return left.length - right.length;
}

/** The payload value as a plain object, or a contract throw. */
function expectObject(value: unknown, path: string): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new Error(`${path} must be an object`);
  }
  return value as Record<string, unknown>;
}

/** The record's field as an array, or a contract throw. */
function expectArray(
  record: Record<string, unknown>,
  field: string,
  path: string,
): readonly unknown[] {
  const value = record[field];
  if (!Array.isArray(value)) {
    throw new Error(`${path}.${field} must be an array`);
  }
  return value;
}

/** No field outside the contract's shape, as `workspace.ts` reads: fail closed on drift. */
function expectFields(
  row: Record<string, unknown>,
  path: string,
  allowed: readonly string[],
): void {
  for (const field of Object.keys(row)) {
    if (!allowed.includes(field)) {
      throw new Error(`${path} carries an unknown field "${field}"`);
    }
  }
}

/** The field as a string, or a contract throw. */
function expectString(row: Record<string, unknown>, path: string, field: string): string {
  const value = row[field];
  if (typeof value !== 'string') {
    throw new Error(`${path}.${field} must be a string`);
  }
  return value;
}

/** The field as a boolean, or a contract throw. */
function expectBoolean(row: Record<string, unknown>, path: string, field: string): boolean {
  const value = row[field];
  if (typeof value !== 'boolean') {
    throw new Error(`${path}.${field} must be a boolean`);
  }
  return value;
}

/** The field as a string or null, or a contract throw. */
function expectNullableString(
  row: Record<string, unknown>,
  path: string,
  field: string,
): string | null {
  const value = row[field];
  if (value === null || typeof value === 'string') return value;
  throw new Error(`${path}.${field} must be a string or null`);
}

/**
 * The field as catalog comment text: `expectNullableString` validates the type first so its
 * contract message stays byte-identical, then a NUL is a throw (PostgreSQL text never carries
 * one), and finally an empty string is the model's absent state. Shared by every comment family,
 * including both backing-index comment fields.
 */
function expectCommentText(
  row: Record<string, unknown>,
  path: string,
  field: string,
): string | null {
  const value = expectNullableString(row, path, field);
  if (value !== null && value.includes('\u0000')) {
    throw new Error(`${path}.${field} must not contain a NUL character`);
  }
  return value === '' ? null : value;
}

/** The field as a boolean or null, or a contract throw. */
function expectNullableBoolean(
  row: Record<string, unknown>,
  path: string,
  field: string,
): boolean | null {
  const value = row[field];
  if (value === null || typeof value === 'boolean') return value;
  throw new Error(`${path}.${field} must be a boolean or null`);
}

/** The field as an array of strings or null, or a contract throw. */
function expectNullableStringArray(
  row: Record<string, unknown>,
  path: string,
  field: string,
): readonly string[] | null {
  const value = row[field];
  if (value === null) return null;
  if (!Array.isArray(value) || value.some((entry) => typeof entry !== 'string')) {
    throw new Error(`${path}.${field} must be an array of strings or null`);
  }
  return value as readonly string[];
}

/** The field as an integer of at least `minimum`, or a contract throw. */
function expectInteger(
  row: Record<string, unknown>,
  path: string,
  field: string,
  minimum: number,
): number {
  const value = row[field];
  if (typeof value !== 'number' || !Number.isInteger(value) || value < minimum) {
    throw new Error(`${path}.${field} must be an integer >= ${minimum}`);
  }
  return value;
}

/** The field as an integer or SQL null, or a contract throw. */
function expectNullableInteger(
  row: Record<string, unknown>,
  path: string,
  field: string,
): number | null {
  const value = row[field];
  if (value === null || (typeof value === 'number' && Number.isInteger(value))) return value;
  throw new Error(`${path}.${field} must be an integer or null`);
}

/** A `tables` row, validated field by field. */
function parseTableRow(value: unknown, path: string): TableRow {
  const row = expectObject(value, path);
  expectFields(row, path, [
    'schema',
    'name',
    'relkind',
    'relispartition',
    'relpersistence',
    'relrowsecurity',
    'relforcerowsecurity',
    'comment',
  ]);
  const relkind = expectString(row, path, 'relkind');
  if (relkind !== 'r' && relkind !== 'p') {
    throw new Error(`${path}.relkind must be "r" or "p"`);
  }
  const relpersistence = expectString(row, path, 'relpersistence');
  if (relpersistence !== 'p' && relpersistence !== 'u' && relpersistence !== 't') {
    throw new Error(`${path}.relpersistence must be "p", "u", or "t"`);
  }
  return {
    schema: expectString(row, path, 'schema'),
    name: expectString(row, path, 'name'),
    relkind,
    relispartition: expectBoolean(row, path, 'relispartition'),
    relpersistence,
    relrowsecurity: expectBoolean(row, path, 'relrowsecurity'),
    relforcerowsecurity: expectBoolean(row, path, 'relforcerowsecurity'),
    comment: expectCommentText(row, path, 'comment'),
  };
}

/** The raw `pg_policy.polcmd` letters mapped to the model's canonical commands. */
const POLICY_COMMAND_LETTERS: Readonly<Record<string, PolicyCommand>> = {
  '*': 'all',
  r: 'select',
  a: 'insert',
  w: 'update',
  d: 'delete',
};

/** A policy `USING` or `WITH CHECK` clause: nullable, non-empty, whitespace-normalized. */
function expectPolicyExpression(
  row: Record<string, unknown>,
  path: string,
  field: string,
): string | null {
  const value = expectNullableString(row, path, field);
  if (value === null) return null;
  if (value === '') {
    throw new Error(`${path}.${field} must be a non-empty string or null`);
  }
  const normalized = normalizeSourceText(value);
  if (normalized === '') {
    throw new Error(`${path}.${field} must not normalize to an empty expression`);
  }
  return normalized;
}

/** The field as a non-empty array of non-empty role names, or a contract throw. */
function expectPolicyRoles(
  row: Record<string, unknown>,
  path: string,
  field: string,
): readonly string[] {
  const value = row[field];
  if (!Array.isArray(value) || value.some((entry) => typeof entry !== 'string')) {
    throw new Error(`${path}.${field} must be an array of strings`);
  }
  if (value.length === 0) {
    throw new Error(`${path}.${field} must not be empty`);
  }
  if (value.some((entry) => entry === '')) {
    throw new Error(`${path}.${field} must not carry an empty role name`);
  }
  return value as readonly string[];
}

/** A `policies` row, validated field by field and normalized to its model-ready shape. */
function parsePolicyRow(value: unknown, path: string): PolicyRow {
  const row = expectObject(value, path);
  expectFields(row, path, [
    'schema',
    'tableName',
    'policyName',
    'command',
    'permissive',
    'roles',
    'using',
    'withCheck',
  ]);
  const commandLetter = expectString(row, path, 'command');
  const command = POLICY_COMMAND_LETTERS[commandLetter];
  if (command === undefined) {
    throw new Error(`${path}.command must be "*", "r", "a", "w", or "d"`);
  }
  return {
    schema: expectString(row, path, 'schema'),
    tableName: expectString(row, path, 'tableName'),
    policyName: expectString(row, path, 'policyName'),
    command,
    permissive: expectBoolean(row, path, 'permissive'),
    roles: expectPolicyRoles(row, path, 'roles'),
    using: expectPolicyExpression(row, path, 'using'),
    withCheck: expectPolicyExpression(row, path, 'withCheck'),
  };
}

/** One policy row as the model spells it; absent clauses leave no key. */
function policyFromRow(row: PolicyRow): Policy {
  const policy: Mutable<Policy> = {
    name: row.policyName,
    command: row.command,
    permissive: row.permissive,
    roles: [...row.roles],
  };
  if (row.using !== null) policy.using = row.using;
  if (row.withCheck !== null) policy.withCheck = row.withCheck;
  return policy;
}

/** A `columns` row, validated field by field. */
function parseColumnRow(value: unknown, path: string): ColumnRow {
  const row = expectObject(value, path);
  expectFields(row, path, [
    'schema',
    'tableName',
    'attnum',
    'name',
    'type',
    'attnotnull',
    'attidentity',
    'attgenerated',
    'atthasdef',
    'default',
    'attcollation',
    'typcollation',
    'collation',
    'attstorage',
    'typstorage',
    'attcompression',
    'attstattarget',
    'comment',
  ]);
  return {
    schema: expectString(row, path, 'schema'),
    tableName: expectString(row, path, 'tableName'),
    attnum: expectInteger(row, path, 'attnum', 1),
    name: expectString(row, path, 'name'),
    type: expectString(row, path, 'type'),
    attnotnull: expectBoolean(row, path, 'attnotnull'),
    attidentity: expectString(row, path, 'attidentity'),
    attgenerated: expectString(row, path, 'attgenerated'),
    atthasdef: expectBoolean(row, path, 'atthasdef'),
    default: expectNullableString(row, path, 'default'),
    attcollation: expectInteger(row, path, 'attcollation', 0),
    typcollation: expectInteger(row, path, 'typcollation', 0),
    collation: expectNullableString(row, path, 'collation'),
    attstorage: expectString(row, path, 'attstorage'),
    typstorage: expectString(row, path, 'typstorage'),
    attcompression: expectString(row, path, 'attcompression'),
    attstattarget: expectNullableInteger(row, path, 'attstattarget'),
    comment: expectCommentText(row, path, 'comment'),
  };
}

/** A `primaryKeys` row, validated field by field. */
function parsePrimaryKeyRow(value: unknown, path: string): PrimaryKeyRow {
  const row = expectObject(value, path);
  expectFields(row, path, [
    'schema',
    'tableName',
    'conname',
    'ordinal',
    'attname',
    'deferrable',
    'deferred',
    'period',
    'comment',
    'backingIndexName',
    'backingIndexComment',
  ]);
  return {
    schema: expectString(row, path, 'schema'),
    tableName: expectString(row, path, 'tableName'),
    conname: expectString(row, path, 'conname'),
    ordinal: expectInteger(row, path, 'ordinal', 1),
    attname: expectString(row, path, 'attname'),
    deferrable: expectBoolean(row, path, 'deferrable'),
    deferred: expectBoolean(row, path, 'deferred'),
    period: expectBoolean(row, path, 'period'),
    comment: expectCommentText(row, path, 'comment'),
    backingIndexName: expectString(row, path, 'backingIndexName'),
    backingIndexComment: expectCommentText(row, path, 'backingIndexComment'),
  };
}

/** A `constraints` row, validated field by field; the per-kind matrix is the mapper's check. */
async function parseConstraintRow(value: unknown, path: string): Promise<ConstraintRow> {
  const row = expectObject(value, path);
  expectFields(row, path, [
    'schema',
    'tableName',
    'conname',
    'kind',
    'columns',
    'expression',
    'referencedSchema',
    'referencedTable',
    'referencedColumns',
    'onUpdate',
    'onDelete',
    'matchType',
    'deleteSetColumnList',
    'deferrable',
    'deferred',
    'validated',
    'enforced',
    'noInherit',
    'definition',
    'nullsNotDistinct',
    'including',
    'period',
    'comment',
    'backingIndexName',
    'backingIndexComment',
  ]);
  const kind = expectString(row, path, 'kind');
  if (kind !== 'unique' && kind !== 'check' && kind !== 'foreign-key' && kind !== 'exclusion') {
    throw new Error(`${path}.kind must be "unique", "check", "foreign-key", or "exclusion"`);
  }
  return {
    schema: expectString(row, path, 'schema'),
    tableName: expectString(row, path, 'tableName'),
    conname: expectString(row, path, 'conname'),
    kind,
    columns: expectNullableStringArray(row, path, 'columns'),
    expression: expectNullableString(row, path, 'expression'),
    referencedSchema: expectNullableString(row, path, 'referencedSchema'),
    referencedTable: expectNullableString(row, path, 'referencedTable'),
    referencedColumns: expectNullableStringArray(row, path, 'referencedColumns'),
    onUpdate: expectNullableString(row, path, 'onUpdate'),
    onDelete: expectNullableString(row, path, 'onDelete'),
    matchType: expectNullableString(row, path, 'matchType'),
    deleteSetColumnList: expectNullableBoolean(row, path, 'deleteSetColumnList'),
    deferrable: expectNullableBoolean(row, path, 'deferrable'),
    deferred: expectNullableBoolean(row, path, 'deferred'),
    validated: expectNullableBoolean(row, path, 'validated'),
    enforced: expectNullableBoolean(row, path, 'enforced'),
    noInherit: expectNullableBoolean(row, path, 'noInherit'),
    definition: expectNullableString(row, path, 'definition'),
    nullsNotDistinct: expectNullableBoolean(row, path, 'nullsNotDistinct'),
    including: expectNullableBoolean(row, path, 'including'),
    period: expectNullableBoolean(row, path, 'period'),
    comment: expectCommentText(row, path, 'comment'),
    backingIndexName: expectNullableString(row, path, 'backingIndexName'),
    backingIndexComment: expectCommentText(row, path, 'backingIndexComment'),
    ...(kind === 'exclusion' ? { exclusion: await parseExclusionRowDefinition(row) } : {}),
  };
}

/**
 * Wraps a server-deparsed exclusion definition in a complete `ALTER TABLE … ADD CONSTRAINT`
 * statement, parses it with libpg-query to confirm it is an exclusion constraint, and reads the
 * canonical element text with the same slicer the dump import uses. A missing, inconsistent, or
 * unparseable definition yields `null` so the mapper can skip the row closed with a diagnostic.
 */
async function parseExclusionRowDefinition(
  row: Record<string, unknown>,
): Promise<ExclusionDefinition | null> {
  const definition = row.definition;
  if (typeof definition !== 'string' || definition === '') return null;
  const sql = `ALTER TABLE ${quoteIdentifierForCatalog(String(row.schema))}.${quoteIdentifierForCatalog(
    String(row.tableName),
  )} ADD CONSTRAINT ${quoteIdentifierForCatalog(String(row.conname))} ${definition};`;
  try {
    const result = await parse(sql);
    const statement = result.stmts?.[0]?.stmt;
    if (result.stmts?.length !== 1 || statement === undefined || !('AlterTableStmt' in statement)) {
      return null;
    }
    const command = statement.AlterTableStmt.cmds?.[0];
    if (command === undefined || !('AlterTableCmd' in command)) return null;
    const node = command.AlterTableCmd.def;
    if (node === undefined || !('Constraint' in node)) return null;
    if (node.Constraint.contype !== 'CONSTR_EXCLUSION') return null;
  } catch {
    return null;
  }
  return parseExclusionDefinition(sql, 0) ?? null;
}

/** Quotes a catalog identifier for the synthesized parse statement. */
function quoteIdentifierForCatalog(identifier: string): string {
  return `"${identifier.replaceAll('"', '""')}"`;
}

/** A `notNullConstraints` row, validated field by field. */
function parseNotNullConstraintRow(value: unknown, path: string): NotNullConstraintRow {
  const row = expectObject(value, path);
  expectFields(row, path, [
    'schema',
    'tableName',
    'columnName',
    'conname',
    'validated',
    'noInherit',
    'comment',
  ]);
  return {
    schema: expectString(row, path, 'schema'),
    tableName: expectString(row, path, 'tableName'),
    columnName: expectString(row, path, 'columnName'),
    conname: expectString(row, path, 'conname'),
    validated: expectBoolean(row, path, 'validated'),
    noInherit: expectBoolean(row, path, 'noInherit'),
    comment: expectCommentText(row, path, 'comment'),
  };
}

/**
 * An `indexes` row, validated field by field, with its definition parsed. The live read always
 * projects the owner discriminator; recorded payloads written before it default to a table owner.
 */
async function parseIndexRow(value: unknown, path: string): Promise<IndexRow> {
  const row = expectObject(value, path);
  expectFields(row, path, [
    'schema',
    'tableName',
    'indexName',
    'materialized',
    'definition',
    'valid',
    'ready',
    'tablespace',
    'comment',
  ]);
  const definition = expectString(row, path, 'definition');
  return {
    schema: expectString(row, path, 'schema'),
    tableName: expectString(row, path, 'tableName'),
    indexName: expectString(row, path, 'indexName'),
    materialized: row.materialized === undefined ? false : expectBoolean(row, path, 'materialized'),
    valid: expectBoolean(row, path, 'valid'),
    ready: expectBoolean(row, path, 'ready'),
    tablespace: expectNullableString(row, path, 'tablespace'),
    definition,
    create: await parseIndexDefinition(definition, path),
    comment: expectCommentText(row, path, 'comment'),
  };
}

/** A `sequences` row, validated field by field; the mapper resolves its owner references. */
function parseSequenceRow(value: unknown, path: string): SequenceRow {
  const row = expectObject(value, path);
  expectFields(row, path, [
    'schema',
    'name',
    'dataType',
    'start',
    'increment',
    'minValue',
    'maxValue',
    'cache',
    'cycle',
    'persistence',
    'ownerKind',
    'ownerSchema',
    'ownerTable',
    'ownerColumn',
    'comment',
  ]);
  const dataType = expectString(row, path, 'dataType');
  if (dataType !== 'smallint' && dataType !== 'integer' && dataType !== 'bigint') {
    throw new Error(`${path}.dataType must be "smallint", "integer", or "bigint"`);
  }
  const persistence = expectString(row, path, 'persistence');
  if (persistence !== 'p' && persistence !== 'u' && persistence !== 't') {
    throw new Error(`${path}.persistence must be "p", "u", or "t"`);
  }
  const ownerKind = expectNullableString(row, path, 'ownerKind');
  if (ownerKind !== null && ownerKind !== 'owned' && ownerKind !== 'identity') {
    throw new Error(`${path}.ownerKind must be "owned", "identity", or null`);
  }
  return {
    schema: expectString(row, path, 'schema'),
    name: expectString(row, path, 'name'),
    dataType,
    start: expectString(row, path, 'start'),
    increment: expectString(row, path, 'increment'),
    minValue: expectString(row, path, 'minValue'),
    maxValue: expectString(row, path, 'maxValue'),
    cache: expectString(row, path, 'cache'),
    cycle: expectBoolean(row, path, 'cycle'),
    persistence,
    ownerKind,
    ownerSchema: expectNullableString(row, path, 'ownerSchema'),
    ownerTable: expectNullableString(row, path, 'ownerTable'),
    ownerColumn: expectNullableString(row, path, 'ownerColumn'),
    comment: expectCommentText(row, path, 'comment'),
  };
}

/**
 * A `views` row, validated field by field. The check option is `local`, `cascaded`, or null;
 * a materialized row carrying one is a contract throw, since PostgreSQL never stores it.
 */
function parseViewRow(value: unknown, path: string): ViewRow {
  const row = expectObject(value, path);
  expectFields(row, path, [
    'schema',
    'name',
    'materialized',
    'definition',
    'checkOption',
    'comment',
    'columns',
    'dependsOn',
  ]);
  const schema = expectString(row, path, 'schema');
  const name = expectString(row, path, 'name');
  const materialized = expectBoolean(row, path, 'materialized');
  const checkOption = expectNullableString(row, path, 'checkOption');
  const columns =
    row.columns === undefined
      ? undefined
      : expectArray(row, 'columns', path)
          .map((value, index) => parseViewColumnRow(value, `${path}.columns[${index}]`))
          .sort((left, right) => left.attnum - right.attnum)
          .map(({ name: columnName, type, comment }) => ({
            name: columnName,
            type,
            ...(comment === null ? {} : { comment }),
          }));
  const dependsOn =
    row.dependsOn === undefined
      ? undefined
      : expectArray(row, 'dependsOn', path)
          .map((value, index) => parseViewDependencyRow(value, `${path}.dependsOn[${index}]`))
          .sort(
            (left, right) =>
              compareStrings(left.schema, right.schema) ||
              compareStrings(left.name, right.name) ||
              compareStrings(left.kind, right.kind),
          );
  if (checkOption !== null && checkOption !== 'local' && checkOption !== 'cascaded') {
    throw new Error(`${path}.checkOption must be "local", "cascaded", or null`);
  }
  if (materialized && checkOption !== null) {
    throw new Error(`${path}: materialized view "${schema}.${name}" cannot carry a check option`);
  }
  return {
    schema,
    name,
    materialized,
    definition: expectString(row, path, 'definition'),
    checkOption,
    comment: expectCommentText(row, path, 'comment'),
    columns,
    dependsOn,
  };
}

/**
 * One dependency row of a `views` payload. The catalog's CASE produces only `view` or `relation`;
 * anything else fails closed rather than being silently recorded as a table fact.
 */
function parseViewDependencyRow(value: unknown, path: string): ViewDependency {
  const row = expectObject(value, path);
  expectFields(row, path, ['kind', 'schema', 'name']);
  const kind = expectString(row, path, 'kind');
  if (kind !== 'view' && kind !== 'relation') {
    throw new Error(`${path}.kind must be "view" or "relation"`);
  }
  return { kind, schema: expectString(row, path, 'schema'), name: expectString(row, path, 'name') };
}

/** One output-column row of a `views` payload, validated before it is sorted by `attnum`. */
function parseViewColumnRow(
  value: unknown,
  path: string,
): {
  readonly attnum: number;
  readonly name: string;
  readonly type: string;
  readonly comment: string | null;
} {
  const row = expectObject(value, path);
  expectFields(row, path, ['attnum', 'name', 'type', 'comment']);
  const attnum = expectInteger(row, path, 'attnum', 1);
  const name = expectString(row, path, 'name');
  const type = expectString(row, path, 'type');
  // Validate the comment only after `type` so a non-string type keeps its pinned diagnostic.
  const comment = expectCommentText(row, path, 'comment');
  return { attnum, name, type, comment };
}

/**
 * An `extensions` row, validated field by field. The OID must be the canonical decimal text
 * PostgreSQL's `oidout` emits, checked before any conversion; the comment then follows the shared
 * catalog comment-text posture (empty is absent, NUL is a contract throw).
 */
function parseExtensionRow(value: unknown, path: string): ExtensionRow {
  const row = expectObject(value, path);
  expectFields(row, path, ['oid', 'name', 'schema', 'comment']);
  const oid = expectString(row, path, 'oid');
  if (!/^(0|[1-9][0-9]*)$/.test(oid)) {
    throw new Error(`${path}.oid must be a canonical decimal string`);
  }
  return {
    oid,
    name: expectString(row, path, 'name'),
    schema: expectString(row, path, 'schema'),
    comment: expectCommentText(row, path, 'comment'),
  };
}

/**
 * A `routines` row, validated field by field. A function or procedure carries every modeled
 * field; an aggregate or window function carries only its identity and kind, so any modeled
 * field on one is a contract throw rather than a silently ignored value.
 */
function parseRoutineRow(value: unknown, path: string): RoutineRow {
  const row = expectObject(value, path);
  expectFields(row, path, [
    'schema',
    'name',
    'prokind',
    'definition',
    'owner',
    'aclIsNull',
    'privileges',
    'hasSqlBody',
    'comment',
  ]);
  const prokind = expectString(row, path, 'prokind');
  if (prokind !== 'f' && prokind !== 'p' && prokind !== 'a' && prokind !== 'w') {
    throw new Error(`${path}.prokind must be "f", "p", "a", or "w"`);
  }
  const definition = expectNullableString(row, path, 'definition');
  const owner = expectNullableString(row, path, 'owner');
  const aclIsNull = expectNullableBoolean(row, path, 'aclIsNull');
  const privileges = parseRoutineAcl(row, path);
  const hasSqlBody = expectNullableBoolean(row, path, 'hasSqlBody');
  const comment = expectCommentText(row, path, 'comment');
  if (prokind === 'f' || prokind === 'p') {
    if (definition === null) {
      throw new Error(`${path}.definition must be a string for a function or procedure`);
    }
    if (owner === null) {
      throw new Error(`${path}.owner must be a string for a function or procedure`);
    }
    if (aclIsNull === null) {
      throw new Error(`${path}.aclIsNull must be a boolean for a function or procedure`);
    }
    if (privileges === null) {
      throw new Error(`${path}.privileges must be an array for a function or procedure`);
    }
    if (hasSqlBody === null) {
      throw new Error(`${path}.hasSqlBody must be a boolean for a function or procedure`);
    }
  } else if (
    definition !== null ||
    owner !== null ||
    aclIsNull !== null ||
    privileges !== null ||
    hasSqlBody !== null ||
    comment !== null
  ) {
    throw new Error(`${path}: an aggregate or window function carries no modeled fields`);
  }
  return {
    schema: expectString(row, path, 'schema'),
    name: expectString(row, path, 'name'),
    prokind,
    definition,
    owner,
    aclIsNull,
    privileges,
    hasSqlBody,
    comment,
  };
}

/** One routine's exploded ACL entries, validated; null when the read states none. */
function parseRoutineAcl(
  row: Record<string, unknown>,
  path: string,
): readonly RoutineAclEntry[] | null {
  const value = row.privileges;
  if (value === null) return null;
  if (!Array.isArray(value)) {
    throw new Error(`${path}.privileges must be an array or null`);
  }
  return value.map((entry, index) => {
    const aclPath = `${path}.privileges[${index}]`;
    const acl = expectObject(entry, aclPath);
    expectFields(acl, aclPath, ['grantee', 'privilege', 'grantOption']);
    const privilege = expectString(acl, aclPath, 'privilege');
    // A function's ACL only ever carries EXECUTE; anything else is not a pg_proc ACL.
    if (privilege !== 'EXECUTE') {
      throw new Error(`${aclPath}.privilege must be "EXECUTE"`);
    }
    return {
      grantee: expectString(acl, aclPath, 'grantee'),
      privilege,
      grantOption: expectBoolean(acl, aclPath, 'grantOption'),
    };
  });
}

/** A `triggers` or `rules` row, validated field by field. */
function parseProgrammableObjectRow(value: unknown, path: string): ProgrammableObjectRow {
  const row = expectObject(value, path);
  expectFields(row, path, [
    'schema',
    'tableName',
    'name',
    'targetKind',
    'targetIsPartition',
    'definition',
    'comment',
  ]);
  const targetKind = expectString(row, path, 'targetKind');
  if (targetKind.length !== 1) {
    throw new Error(`${path}.targetKind must be one relation-kind letter`);
  }
  return {
    schema: expectString(row, path, 'schema'),
    tableName: expectString(row, path, 'tableName'),
    name: expectString(row, path, 'name'),
    targetKind,
    targetIsPartition: expectBoolean(row, path, 'targetIsPartition'),
    definition: expectString(row, path, 'definition'),
    comment: expectCommentText(row, path, 'comment'),
  };
}

/** The `IndexStmt` one definition parses to, or a contract throw. */
async function parseIndexDefinition(definition: string, path: string): Promise<IndexStmt> {
  let result;
  try {
    result = await parse(definition);
  } catch (error) {
    throw new Error(`${path}.definition is not parseable: ${reason(error)}`, { cause: error });
  }
  const statement = result.stmts?.[0]?.stmt;
  if (result.stmts?.length !== 1 || statement === undefined || !('IndexStmt' in statement)) {
    throw new Error(`${path}.definition is not a CREATE INDEX statement`);
  }
  return statement.IndexStmt;
}
