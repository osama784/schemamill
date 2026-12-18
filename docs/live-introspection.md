# Live introspection

**Status:** built 2026-12-16 · living document

`schemamill introspect [url] [--verbose]` reads a live PostgreSQL database's catalog through the existing `catalogReader` and writes its canonical model to stdout. This is Introspection — a read-only catalog read — not Import from a DDL dump ([CONTEXT.md](../CONTEXT.md)); studio consumption stays with [#83](https://github.com/osama784/schemamill/issues/83). [The introspection plan](./plans/introspection.md) records the earlier slice history and [ADR 0057](./adr/0057-cli-live-introspection.md) records the CLI surface contract. This page describes the command surface, not a second model contract.

## Command surface

```text
Usage: schemamill introspect [options] [url]
```

The optional positional `url` is a libpq connection URI. `--verbose` adds per-finding detail on stderr; `introspect --help` prints the usage above. stdout carries only the artifact — no workspace is required or changed, and no other command's output is mixed in. A DDL dump is not an input to this command; `report` and `init --from` remain the Import surfaces.

## URL source

The positional `[url]` wins when supplied; otherwise the command reads `SCHEMAMILL_TEST_PG_URL` from the environment. An empty string in either position counts as unset — it is not a libpq-default connection. The variable is named for the gated test harness but is also the CLI's production fallback; the reader itself reads no environment variable and the caller supplies the URI. With no positional and no variable, the command fails loudly instead of treating an unset URL as a no-op; see [Streams and exit status](#streams-and-exit-status).

## Output

stdout carries bare `serializeModel(model)` bytes — the canonical model JSON, byte-identical to `export --format json` for the same model — with no envelope, no `schemaVersion`, no wrapper, and no second serializer ([ADR 0023](./adr/0023-export-projects-the-model.md)). The compare/plan envelope in [Structured JSON output](./json-output.md#the-envelope) and the Markdown export projection are different artifacts and are not emitted here.

## Diagnostics

Catalog findings go to stderr through `formatDiagnostics('database', …)`: a `database:` counts line whenever the read reported findings, every `error` line, and skip/flag lines only under `--verbose`. The `database` side is deliberate — a live read is Introspection and `source` means an import source, so [#230](https://github.com/osama784/schemamill/issues/230)'s `source` guidance is overridden with that reason ([ADR 0057](./adr/0057-cli-live-introspection.md)). Catalog findings name database objects and carry no source position, so no `line:column` suffix is appended. Findings follow the [Diagnostic DTO contract](./json-output.md#diagnostic); this page does not redefine `kind`, `code`, `message`, or `position`.

## Streams and exit status

| Case | stdout | stderr | Exit |
| --- | --- | --- | --- |
| URL unset (no positional and no variable) | empty | `schemamill: SCHEMAMILL_TEST_PG_URL is not set` | 1 |
| Catalog read throws | empty | `schemamill: catalog read failed: <message>` | 1 |
| Read succeeds without an `error` finding | bare model JSON | `database:` findings, with skip/flag detail only under `--verbose` | 0 |
| Read succeeds with an `error` finding | bare model JSON | `database:` findings, including the error line | 1 |

Both failure rows are single `schemamill:`-prefixed stderr reports, not promises of one physical line: a thrown read carries the error's own text verbatim under `catalog read failed:`, and that text may itself span lines. A set-but-dead URL is not relabelled: the command prints the thrown error's own text and never asserts that the database is unreachable on its own. The reserved `SCHEMAMILL_TEST_PG_URL is set but PostgreSQL is unreachable` wording belongs to the live harness reachability probe, not to this command.

## Credentials

The supported posture is a password-free URI: the connection string travels on `psql` argv ([ADR 0011](./adr/0011-introspection-transport.md)), and a URI supplied on the CLI's own argv is likewise visible in the process table and shell history. The `SCHEMAMILL_TEST_PG_URL` fallback only *sources* the URI — it does not sanitize, redact, or move the secret — and the command adds no credential mechanism of its own; a caller may supply libpq environment credentials at its own risk ([ADR 0017](./adr/0017-introspection-credentials-stay-on-transport.md)). Hardening this is named residual work, not a promise of this command.

## Deferred

Named for their owners, never silent:

- **Studio consumption** — [#83](https://github.com/osama784/schemamill/issues/83).
- **Credential transport** — `.pgpass`/service-file/environment transport, live-harness argv exposure, and keyword/value conninfo password stripping: [#334](https://github.com/osama784/schemamill/issues/334).
- **Streaming and client transport** — large-catalog streaming and the client-library transport revisit: [#336](https://github.com/osama784/schemamill/issues/336).
- **DDL and Markdown introspection projections** — [#177](https://github.com/osama784/schemamill/issues/177); a structured introspection envelope keeps its own owner.
- **Live-DB workspace population's persistence policy** — `init --from-url` shipped in [#263](https://github.com/osama784/schemamill/issues/263) as Introspection over the already-decided `initWorkspace` path; the persistence-policy question remains with its owners: [#159](https://github.com/osama784/schemamill/issues/159) and [#113](https://github.com/osama784/schemamill/issues/113).
