# Preservation, Handover & Sunset Runbook

`arch-driven` separates two distinct horizons:

1. **10–20 Year Application Runtime:** A lean, zero-dependency modular monolith
   with pure transition logic (`kernel/` + `cells/`) and isolated host I/O
   (`shell/`). Node.js upgrades, OS/TLS patching, and cell deletions stay
   low-churn for a small team.
2. **Century-Scale Data Survival:** Applications, frameworks, and UI paradigms
   do **not** survive 100+ years. Open, self-describing data and formal specs
   do. Exported OAIS bundles (`FORMAT.md` + CC0-1.0 schemas + anchored NDJSON
   segments) and single-file SQLite databases survive even after the original
   application, web UI, or future VR simulation is completely deleted and
   rewritten from scratch.

## Licensing & Handover Rights

- **Source code:** MIT License (`LICENSE`, copyright `inscrutableperception`).
- **Exported JSON schemas & OAIS format metadata:** CC0-1.0 Public Domain
  Dedication (`FORMAT.md`, `schemas/LICENSE-CC0-1.0.txt`).
- **Citation metadata:** `CITATION.cff` for Software Heritage / archival snapshots.

## Disposable Client Rule (Web -> VR -> Far Future)

Do **not** embed UI or interaction-paradigm abstractions inside `cells/` or
`kernel/`. Optional `nav` fields inside local contracts exist strictly as
disposable host hints and are stripped from exported OAIS domain schemas. When
a new paradigm arrives (3D/VR simulation, agent interface, or unknown future
client), build a fresh paradigm-appropriate client that reads the preserved
open-format archive directly.

## Retiring and Deleting a Cell Safely

1. Add `deprecated: { date, disableDate, reason, replacement }` to the cell's
   `contract.json` and run `npm run check`.
2. Seal a fresh OAIS archive segment so the retiring cell's schema and final
   state snapshot are preserved in `segments/` and `schemas/`.
3. Delete `cells/<name>/`, remove any host references, and run `npm run gen`.
4. Confirm `npm run check` passes and verify historical archives in
   `verify-only` mode (retired-cell events pass hash-chain and schema fixity
   checks without requiring the deleted `core.js`).

## Routine Preservation Drill

Long-term preservation costs are dominated by curation and verification, not
raw disk bytes. Periodically run:

1. **Export/Seal:** `npm run archive:export -- --data-dir <data> --out <bundle>`
2. **Independent Checksum Verify (no app code needed):**
   `(cd <bundle>/segments/seg-0001 && sha256sum -c manifest.sha256)`
3. **Clean-Room Bundle Verify:**
   `npm run archive:verify -- --bundle <bundle>`
4. **Optional Retention Prune (preview first):**
   `npm run archive:prune -- --bundle <bundle> --keep 2`
   (add `--apply` only after inspecting the dry-run summary)

## Organization / Runtime Sunset Handover

If the maintaining team or runtime stops:

1. Copy the latest segmented OAIS bundle (and optional single-file SQLite DB).
2. Snapshot the MIT-licensed source repository (e.g. Software Heritage archive).
3. Hand over the bundle containing `FORMAT.md`, `schemas/`, `archive-index.json`,
   and `segments/`. Any engineer can validate integrity with `sha256sum` and
   write a new reader from `FORMAT.md` without access to the original host.

## Storage Backend Promotion Trigger (`ndjson` -> `node:sqlite`)

`ndjson` remains the default durable backend (`STORAGE_BACKEND=ndjson`) because
Node currently emits `ExperimentalWarning` for built-in `node:sqlite`. Promote
`node:sqlite` to the default **only** after:

1. Built-in `node:sqlite` drops its `ExperimentalWarning` in an active Node LTS
   release supported by this repository's `engines.node` range.
2. All NDJSON ↔ SQLite ↔ OAIS bundle round-trip tests pass with identical
   `headHash` values and zero deprecation warnings.
3. A documented backup/restore drill verifies single-file `archive.sqlite`
   portability across target host OS/Node versions.

### Safe SQLite Backup Procedure

Never copy `archive.sqlite` directly while a server process is actively
writing or a hot `-journal` file exists. Either:

1. Stop the server cleanly so no writer or rollback journal remains, verify
   integrity with `PRAGMA integrity_check;`, and copy the single file; **or**
2. Create an atomic point-in-time snapshot with SQLite's online command:
   `VACUUM INTO '/path/to/backup/archive.sqlite';`

