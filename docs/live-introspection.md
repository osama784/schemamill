# Live introspection

**Status:** built 2026-12-16 · living document

`schemamill introspect [url] [--verbose] [--out <path>]` reads a live PostgreSQL database's catalog through the existing `catalogReader` and writes its canonical model to stdout, or to a file with `--out`. This is Introspection — a read-only catalog read — not Import from a DDL dump ([CONTEXT.md](../CONTEXT.md)); studio consumption stays with [#83](https://github.com/osama784/schemamill/issues/83). [The introspection plan](./plans/introspection.md) records the earlier slice history, [ADR 0057](./adr/0057-cli-live-introspection.md) records the CLI surface contract, and [ADR 0070](./adr/0070-introspect-out-file-destination.md) records the `--out` file destination. This page describes the command surface, not a second model contract.

## Command surface

```text
Usage: schemamill introspect [options] [url]
```

The optional positional `url` is a libpq connection string — a URI or a keyword/value conninfo string. `--verbose` adds per-finding detail on stderr; `--out <path>` writes the artifact to a file instead of stdout; `introspect --help` prints the usage above. Without `--out`, stdout carries only the artifact; with `--out`, stdout is empty and the file carries it — no workspace is required or changed, and no other command's output is mixed in. A DDL dump is not an input to this command; `report` and `init --from` remain the Import surfaces.

## URL source

The positional `[url]` wins when supplied; otherwise the command reads `SCHEMAMILL_TEST_PG_URL` from the environment. An empty string in either position counts as unset — it is not a libpq-default connection. The variable is named for the gated test harness but is also the CLI's production fallback; the CLI itself falls back only to `SCHEMAMILL_TEST_PG_URL`, while the reader prepares the child environment for `psql`: it copies the process environment for libpq credential transports and inspects `PGSERVICE` for the password-plus-service conflict guard. With no positional and no variable, the command fails loudly instead of treating an unset URL as a no-op; see [Streams and exit status](#streams-and-exit-status).

## Output

Without `--out`, stdout carries bare `serializeModel(model)` bytes — the canonical model JSON, byte-identical to `export --format json` for the same model — with no envelope, no `schemaVersion`, no wrapper, and no second serializer ([ADR 0023](./adr/0023-export-projects-the-model.md)). With `--out`, the file receives exactly those same bytes, stdout is empty, and the destination is exclusive-create through the shared CLI publisher (`output target` diagnostics: existing file/directory/symlink, missing parent, no overwrite, no parent creation, no `~` expansion, `-` as a literal filename); see [ADR 0070](./adr/0070-introspect-out-file-destination.md). The compare/plan envelope in [Structured JSON output](./json-output.md#the-envelope) and the Markdown export projection are different artifacts and are not emitted here.

## Diagnostics

Catalog findings go to stderr through `formatDiagnostics('database', …)`: a `database:` counts line whenever the read reported findings, every `error` line, and skip/flag lines only under `--verbose`. The same diagnostics print with `--out`, before the publish attempt on a successful read; an `error` finding with `--out` publishes no artifact and leaves the target untouched. A publish failure prints one `schemamill: output target …` line on stderr with empty stdout and exit 1. The `database` side is deliberate — a live read is Introspection and `source` means an import source, so [#230](https://github.com/osama784/schemamill/issues/230)'s `source` guidance is overridden with that reason ([ADR 0057](./adr/0057-cli-live-introspection.md)). Catalog findings name database objects and carry no source position, so no `line:column` suffix is appended. Findings follow the [Diagnostic DTO contract](./json-output.md#diagnostic); this page does not redefine `kind`, `code`, `message`, or `position`.

## Streams and exit status

| Case | stdout | stderr | Exit |
| --- | --- | --- | --- |
| No `--out`: URL unset (no positional and no variable) | empty | `schemamill: SCHEMAMILL_TEST_PG_URL is not set` | 1 |
| No `--out`: catalog read throws | empty | `schemamill: catalog read failed: <message>` | 1 |
| No `--out`: read succeeds without an `error` finding | bare model JSON | `database:` findings, with skip/flag detail only under `--verbose` | 0 |
| No `--out`: read succeeds with an `error` finding | bare model JSON | `database:` findings, including the error line | 1 |
| `--out`: read succeeds without an `error` finding | empty; file written with the bare model JSON | `database:` findings, with skip/flag detail only under `--verbose`, before the publish attempt | 0 |
| `--out`: read succeeds with an `error` finding | empty; no artifact published, target untouched | `database:` findings, including the error line | 1 |
| `--out`: publish failure (existing target, directory, symlink, missing parent, I/O error) | empty; no artifact published | `schemamill: output target …` | 1 |
| `--out`: URL unset, catalog read throws, or Commander usage error | empty; no path check or filesystem access, target untouched | same URL/read/usage line as without `--out` | 1 |

The URL/read/publish failure rows are single `schemamill:`-prefixed stderr reports (Commander usage errors print Commander's own `error: …` line instead); none promises one physical line — a thrown read carries the error's own text verbatim under `catalog read failed:`, and that text may itself span lines. A set-but-dead URL is not relabelled: the command prints the thrown error's own text and never asserts that the database is unreachable on its own. The reserved `SCHEMAMILL_TEST_PG_URL is set but PostgreSQL is unreachable` wording belongs to the live harness reachability probe, not to this command.

## Credentials

The reader parses the connection string — URI userinfo and query parameters or keyword/value conninfo — before spawning `psql`, strips every password occurrence, and delivers an inline non-empty password to the child as `PGPASSWORD`, never on argv ([ADR 0065](./adr/0065-introspection-credentials-move-off-argv.md), which supersedes [ADR 0017](./adr/0017-introspection-credentials-stay-on-transport.md); shipped in [#334](https://github.com/osama784/schemamill/issues/334)). Password-free connection strings still support libpq's `.pgpass`/`passfile`/`PGPASSFILE`, service-file (`service=`/`PGSERVICE`/`PGSERVICEFILE`), and environment transports. An inline password combined with a service is refused because the service file could override it, and `sslpassword` is refused because it has no environment transport; malformed or unsafe connection strings fail before any spawn with a redacted `connection string: …` message. Because the inline password travels as a child environment variable, it is visible to some operating systems' process-environment inspection (`ps`); callers who want a file-based secret use a password-free connection string with `.pgpass` or a service file. The CLI's own argv caveat remains: a connection string supplied on the CLI command line (`introspect <url>`, `init --from-url <uri>`) is visible in the process table and shell history before the reader strips it for `psql`, and the `SCHEMAMILL_TEST_PG_URL` fallback only *sources* the connection string. The reader's guaranteed invariant covers the spawned `psql`/`pg_dump` argv.

## Deferred

Named for their owners, never silent:

- **Studio consumption** — [#83](https://github.com/osama784/schemamill/issues/83).
- **Streaming and client transport** — large-catalog streaming and the client-library transport revisit: [#336](https://github.com/osama784/schemamill/issues/336), with the client-library revisit under [#364](https://github.com/osama784/schemamill/issues/364).
- **DDL and Markdown introspection projections** — [#177](https://github.com/osama784/schemamill/issues/177); a structured introspection envelope keeps its own owner.
- **Live-DB workspace population's persistence policy** — `init --from-url` shipped in [#263](https://github.com/osama784/schemamill/issues/263) as Introspection over the already-decided `initWorkspace` path; the persistence-policy question remains with its owners: [#159](https://github.com/osama784/schemamill/issues/159) and [#113](https://github.com/osama784/schemamill/issues/113).
