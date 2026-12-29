# arch-driven OAIS Archive Format Specification (v1)

SPDX-License-Identifier: CC0-1.0

To the extent possible under law, `inscrutableperception` has waived all
copyright and related or neighboring rights to exported JSON schemas and OAIS
format/archive metadata described in this specification under the Creative
Commons Zero v1.0 Universal (CC0-1.0) Public Domain Dedication.

This document is self-contained **OAIS Representation Information** (ISO 14721).
It specifies every rule required to verify, interpret, migrate, or rewrite a
reader for an exported `arch-driven` archive bundle without executing the
original application codebase or contacting any external service.

## 1. Bundle Layout

```text
<bundle-root>/
  FORMAT.md                  # Copy of this specification (UTF-8, CC0-1.0)
  schemas/
    LICENSE-CC0-1.0.txt      # CC0-1.0 dedication notice for schema records
    <schemaDigest>.json      # Deduplicated schema, named by full 64-hex SHA-256
  archive-index.json         # Retained range, pruned watermark, segment list
  segments/
    seg-0001/
      anchor.json            # (startSeq, anchorPrevHash, snapshot, snapshotHash, endSeq, endHeadHash, retiredUnits, schemaRefs)
      events.ndjson          # Canonical JSON envelopes, one UTF-8 line per event
      manifest.sha256        # POSIX sha256sum-compatible checksums (relative paths)
    seg-0002/
      anchor.json
      events.ndjson
      manifest.sha256
```

## 2. Canonical JSON Encoding

All hashes are lowercase hexadecimal SHA-256 digests computed over UTF-8 bytes
of `canonicalJson(value)`:

- `null`, booleans, finite numbers, and strings serialize as standard JSON
  (`JSON.stringify`).
- Objects omit properties whose value is `undefined` (matching standard JSON),
  sort remaining keys lexicographically by UTF-16 code unit order, and emit
  `{"k1":v1,"k2":v2}` with no extra whitespace.
- Arrays serialize elements in order with no whitespace; `undefined` elements
  serialize as `null` (matching standard JSON).

## 3. Deduplicated Schema Records (`schemas/<schemaDigest>.json`)

Presentation hints (such as optional host `nav` metadata) and temporary
deprecation notes are stripped from exported domain schemas so archived data
stays free of UI paradigm assumptions.

Each exported schema record contains:

```json
{
  "format": "arch-driven-schema-v1",
  "license": "CC0-1.0",
  "id": "<unitId>",
  "version": 1,
  "in": { ... },
  "out": { ... },
  "effects": [ ... ],
  "schemaDigest": "<full 64-hex SHA-256 of canonical { id, version, in, out, effects }>"
}
```

Short `schemaHash` (first 16 hex chars of canonical `{ in, out }`) may also
appear on envelopes for backwards compatibility with legacy v1 records; when
`schemaDigest` is present, readers address `schemas/<schemaDigest>.json`.

## 4. Event Envelope (`events.ndjson`)

Each non-empty line in `events.ndjson` is a single canonical JSON object
terminated by `\n` (LF):

- `seq`: Strictly increasing 1-based integer.
- `unitId`: Feature slice identifier (e.g. `"catalog"`).
- `schemaVersion`: Positive integer contract version when emitted.
- `schemaHash`: Legacy 16-hex schema hash of `{ in, out }`.
- `schemaDigest` (optional on legacy rows, always present in new exports):
  Full 64-hex SHA-256 schema record digest.
- `timestamp`: Shell-supplied ISO-8601 UTC timestamp string.
- `event`: Plain JSON input event payload.
- `effects`: Plain JSON array of declared effects emitted by the transition.
- `prevHash`: `null` for `seq === 1`, otherwise the prior envelope's `entryHash`.
- `stateHash`: SHA-256 of `canonicalJson(resultState)`.
- `entryHash`: SHA-256 of `canonicalJson(body)` where `body` contains:
  `{ seq, unitId, schemaVersion, schemaHash, timestamp, event, effects, prevHash, stateHash }`
  (plus `schemaDigest` only when present on the envelope).

## 5. Segment Anchors (`anchor.json`) & Independent Verification

Every segment starts at an explicit anchor checkpoint:

- `startSeq`: Sequence number of the first event in `events.ndjson`.
- `anchorPrevHash`: `null` when `startSeq === 1`, else the exact `entryHash` of
  sequence `startSeq - 1`.
- `snapshot`: Canonical map `{ "<unitId>": <state> }` representing state
  immediately after `startSeq - 1`.
- `snapshotHash`: SHA-256 of `canonicalJson(snapshot)`.
- `endSeq` / `endHeadHash`: Sequence number and `entryHash` of the final event
  in this segment (or `startSeq - 1` / `anchorPrevHash` if empty).
- `retiredUnits`: Array of unit IDs known to be retired/deleted at export time.
- `schemaRefs`: Sorted unique list of `<schemaDigest>` entries referenced by
  this segment's events.

### Verification Procedure (Per Segment)

1. From inside `segments/seg-XXXX/`, run `sha256sum -c manifest.sha256`.
   Because schema entries use relative paths (`../../schemas/<digest>.json`),
   every remaining segment verifies independently after older segments are
   deleted.
2. Verify `snapshotHash === sha256(canonicalJson(snapshot))`.
3. For each line `i` in `events.ndjson` (expected `seq = startSeq + i`,
   expected `prevHash = i === 0 ? anchorPrevHash : previous.entryHash`):
   - Confirm `seq`, `prevHash`, required fields, and `entryHash`.
   - If the unit is **active** and `mode === "live"`, upcast to current version,
     validate `in` and `out` schemas, execute pure `step()`, and verify
     `stateHash` when contract hash/version match.
   - If the unit is **retired/deleted** (or `mode === "verify-only"`), do NOT
     fail for missing executable code: verify hash-chain fixity and, when the
     referenced `schemas/<schemaDigest>.json` is present, validate `event`
     against its archived `in` schema.

## 6. Safe Oldest-Segment Pruning

- Prune oldest segments only.
- Update `archive-index.json` with the new `earliestRetainedSeq`,
  `prunedThroughSeq`, and `prunedThroughHash`.
- Collect the union of `schemaRefs` across all **remaining** segments.
- Delete a file in `schemas/` only if its digest is NOT in that remaining union.

## 7. SQLite Single-File Preservation Representation (Phase 4)

The built-in `node:sqlite` backend stores the same canonical data inside a
single ACID SQLite file (a Library of Congress-recommended long-term format)
with tables `events`, `outbox`, `snapshots`, and `schemas`. Export/import
between `ndjson`, `sqlite`, and segmented OAIS bundles preserves identical
`headHash` values.
