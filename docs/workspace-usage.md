# Workspace usage

**Status:** built 2026-12-05 · living document

A **Workspace** is "the container that organizes a user's work on disk; the unit the studio and the CLI work within" ([CONTEXT.md §Workspace](../CONTEXT.md)). This page describes only the behavior the CLI ships today: how a Workspace is laid out, how `init` creates one, how a command run below its root finds the canonical model, and how that model is written. The durable decisions are [ADR 0010](./adr/0010-workspace-container.md) for the container and resolution, [ADR 0020](./adr/0020-model-persistence-writes-atomically.md) for the write seam, and [ADR 0048](./adr/0048-workspace-model-writes-are-crash-safe.md) for the write protocol and its evidence boundary. The [workspace container](./plans/workspace.md), [population](./plans/workspace-population.md), [consumption](./plans/workspace-consumption.md), and [writer](./plans/workspace-writer.md) plans record the slices that delivered it.

## The container on disk

A Workspace root is a directory holding a hidden `.schemamill/` marker. The canonical model is the bare JSON file at `.schemamill/model.json` — a **Model**, schemamill's single source of truth, not the live database schema. The marker is tool-managed; the model is the user's data and is meant to be committed ([ADR 0010](./adr/0010-workspace-container.md)).

A `.schemamill` entry that is not a directory, or a marker that holds no `model.json`, is reported as a **Diagnostic** rather than used as a Workspace: `workspace-marker-invalid` and `workspace-model-missing` respectively. The CLI prints one `schemamill: <message>` line on stderr and exits 1 for such failures ([ADR 0010](./adr/0010-workspace-container.md)).

## Creating a Workspace

`schemamill init [path]` creates a Workspace at `[path]`. The optional path defaults to `.`, resolved against the process cwd; there is no separate default directory and core never reads the process cwd itself. With no dump supplied, the new Workspace holds the empty canonical model. Success prints `Initialized workspace at <absolute path>` on stdout and exits 0; a refusal prints `schemamill: <message>` on stderr and exits 1 ([ADR 0010](./adr/0010-workspace-container.md)).

`init --from <dump>` supplies the starting model through **Import** from a DDL dump — a file path, or `-` to read the dump from stdin. The CLI reads the dump, imports it, reports import Diagnostics on stderr, and only then creates the Workspace; a read or Import failure, or an import `error` Diagnostic, exits 1 without creating it. Import Diagnostics of kind `skip` or `flag` do not by themselves refuse creation, and `--verbose` lists every import Diagnostic. An unreadable or corrupt dump never reaches Workspace creation ([workspace population](./plans/workspace-population.md)).

`init` creates a new Workspace only: an existing `.schemamill` marker at the target is refused with the repair hint `remove <target>/.schemamill to re-create it` ([ADR 0010](./adr/0010-workspace-container.md)). The CLI has no command that replaces the model of an existing Workspace.

## Finding the model from a nested directory

Run `compare` or `plan` anywhere below a Workspace root: resolution starts at the process cwd, walks upward lexically with `path.resolve` and `dirname` to the fixed point at the filesystem root, and takes the nearest `.schemamill/` marker. The nearest marker wins, and a corrupt nearest root is reported rather than skipped in favor of an outer one. Resolution does not canonicalize the start path: it never calls `realpath` and does not follow symlinks to decide the root, so the root it reports is the lexical directory holding the nearest marker ([ADR 0010](./adr/0010-workspace-container.md)).

`compare` and `plan` consume the resolved canonical model as a side: a lone dump path is the target and the Workspace fills the baseline, `--baseline-workspace` states that explicitly, and `--target-workspace` reverses the direction. An explicit dump path is never silently overridden, and at most one side resolves from a Workspace per invocation. When no marker is found, the `workspace-not-found` Diagnostic maps to the same one-line stderr failure and exit 1 ([workspace consumption](./plans/workspace-consumption.md)).

## Writing the model

`init` and `init --from` write the canonical model through a **Crash-safe write**: canonical bytes go to a uniquely named temp in `.schemamill/`, the temp is synced before it is renamed over `model.json`, and a reader therefore sees either the previous complete model or the new complete one. On POSIX the marker directory is synced after the rename on a best-effort basis, and stale temps are reaped only after a successful write; a failed directory sync is swallowed because the rename has already committed ([ADR 0048](./adr/0048-workspace-model-writes-are-crash-safe.md), [CONTEXT.md §Crash-safe write](../CONTEXT.md)).

No crash or power-loss test backs that protocol, and a failed directory sync carries no guarantee about the committed entry — this is not a crash-proof claim. The `win32`-gated test pins replacement of an existing `model.json`, not atomicity; CI is Linux-only, so Windows rename-over-existing atomicity and Windows directory-entry crash safety remain unverified ([ADR 0048](./adr/0048-workspace-model-writes-are-crash-safe.md)).

## Outside this page

This guide makes no claim about snapshots, Studio consumption, multi-workspace handling, re-import into an existing Workspace, live-database population, locking between writers, file-format versioning, or the persistence sync described in [docs/architecture.md](./architecture.md). Those remain deferred by [ADR 0010](./adr/0010-workspace-container.md) and the [workspace plan](./plans/workspace.md); the Windows and directory-entry limits above stay named, not closed ([ADR 0048](./adr/0048-workspace-model-writes-are-crash-safe.md)).
