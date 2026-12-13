# @nullius/pdg-mcp

English | [中文](./README_zh.md)

`pdg-mcp` is a **local (offline)** MCP server (stdio transport) that provides reproducible queries over PDG (Review of Particle Physics) **SQLite snapshots**.

Design principles:

- **Evidence-first**: large outputs are written to local `artifacts/`; tools return only identifiers plus summaries, and full content stays on the local filesystem.
- **Schema SSOT**: tool parameters use Zod schemas as the single source of truth, and MCP `inputSchema` is derived from them (no drift).

> Dependency: system `sqlite3` must be available in `PATH` (internally uses `sqlite3 -json` in read-only mode).

## Environment variables and directories

### Required

- `PDG_DB_PATH`: **absolute path** to a PDG sqlite file (e.g. `/abs/path/to/pdg-2025-v0.3.0.sqlite`)
  - If unset: only `pdg_info` works (`db.configured=false`); all other tools return `INVALID_PARAMS`.

### Optional

- `PDG_DATA_DIR`: local data directory (default: `<HEP_DATA_DIR>/pdg` when `HEP_DATA_DIR` is set; otherwise `~/.nullius/hep-mcp/pdg`)
  - artifacts directory: `$PDG_DATA_DIR/artifacts`
- `PDG_ARTIFACT_TTL_HOURS`: PDG artifact cache TTL in hours (`0/off` disables; cleaned on startup and periodically; default 24)
- `PDG_TOOL_MODE`: tool exposure mode (`standard` by default; `full` additionally exposes `pdg_batch`)
- `PDG_SQLITE_MAX_STDOUT_BYTES`: max sqlite3 stdout per query (default 50MB)
- `PDG_SQLITE_CONCURRENCY`: sqlite3 concurrency limit (default 4)

## Local artifacts

`pdg-mcp` is tool-only. It does not advertise MCP resources.

Large outputs are written under `$PDG_DATA_DIR/artifacts`. `pdg_info` reports `data_dir` and `artifacts_dir`; artifact-producing tools may return a `pdg://artifacts/<name>` identifier as a local pointer, but the file content remains in that directory.

Default filenames include the SHA-256 digest of the saved bytes. An existing file can be reused only for identical content. If an explicit `artifact_name` conflicts, choose a different name or omit it. Publication requires a local filesystem with hard links. Reuse leaves the original expiry time unchanged. For long-term use, save the file and its digest outside the cache before expiry.

## Tools (`pdg_*`)

### 1) `pdg_info`

Purpose: server info, directory info, and the current `PDG_DB_PATH` metadata (small result).

Input: `{}`

Key outputs:

- `db.configured`: whether `PDG_DB_PATH` is configured
- if configured: `db.file.sha256` and the `pdginfo` fields such as `db.edition`, `db.license` and `db.citation`
- `data_dir` / `artifacts_dir`

`pdg_info` reads the edition and computes `db.file.sha256` from the same database image. Each call needs temporary space for one private, read-only copy. Use a standalone SQLite snapshot without a `-wal` or `-journal` file. If the database changes during the read, retry with a stable snapshot. The fingerprint applies to this call. Keep `PDG_DB_PATH` fixed throughout a series of queries.

### 2) `pdg_find_particle`

Purpose: find particle candidates by **name / MCID / PDG identifier (pdgid)** (small result; paginated).

Input (exactly one query):

- `name: string`
- `mcid: int` (PDG Monte Carlo ID / PDG code; integer strings are accepted)
- `pdgid: string`

Common parameters:

- `case_sensitive?: boolean = false`
- `match?: 'exact' | 'prefix' | 'contains' = 'exact'` (only for `name`)
- `start?: int = 0`
- `limit?: int = 20` (max 50)

Key outputs:

- `candidates[]`: `pdgid/pdgid_id/name/mcid/charge/cc_type/pdg_description`
- `match`: hit provenance (`particle` direct hit or via `pdgitem`/`pdgitem_map`)
- `has_more`: pagination flag
- `normalized_name`: input normalization (e.g. `π`→`pi`, superscripts/subscripts, etc.)

### 3) `pdg_get_property`

Purpose: fetch a stored property summary (`mass/width/lifetime`) with uncertainties (small result).

Input:

- `particle`: `{ name | mcid | pdgid, case_sensitive?: boolean = false }` (exactly one)
- `property: 'mass' | 'width' | 'lifetime'`
- `edition?: string`

Key outputs:

- `particle`: resolved base particle + charged variants
- `property`: `pdgid/pdgid_id/data_type/flags`
- `value`: `display_value_text` + numeric `value/error_*` + `display_text`
- `pdg_locator`: points to `pdgdata.pdgdata_id`
- `value_type_meaning/limit_type_meaning`: decoded via `pdgdoc` when available

Source-value boundary:

- This tool returns stored PDG values only. A missing property returns `NOT_FOUND`; a missing width does not trigger a lifetime-to-width calculation. Its error provides an explicit lifetime-query suggestion, without asserting that a lifetime is available.
- `allow_derived` has been retired and is rejected as an unknown parameter. If a research question requires a derived quantity, the host reads the relevant source records and performs the calculation in the research project, recording its assumptions, formula, units, uncertainties and source locators.
- The quick result is a database-ordered preview: properties with a `D` flag prefix come first, then `sort` and identifier; value rows put Summary Table records first, then `sort` and row identifier. This ordering does not establish a unique physical interpretation. `alternatives` reports other candidate properties (within the quick lookup's first 10) and the row count.
- Use `pdg_get` on the returned property identifier to inspect every stored value row for the selected edition, including limits, confidence levels, comments and asymmetric or missing uncertainties. `pdg_get` on the particle identifier lists its property children (up to 50 in the preview, with the total count).
- Existing saved derived results remain historical files with their original bytes and provenance; they are not regenerated or reclassified. Automatic expiry is limited to cache names of the form `pdg_…_<sha256>.json[l]`. Use a separate descriptive name for a retained file. Cleanup refuses linked artifact directories. Preserve research evidence in the project.

### 4) `pdg_get`

Purpose: fetch a **PDG identifier (pdgid)** in detail (writes JSON artifact; tool returns `uri + summary`).

Input:

- `pdgid: string` (e.g. `S043M`)
- `edition?: string`
- `artifact_name?: string` (safe filename; no path separators)

Key outputs:

- `uri: pdg://artifacts/<name>`
- `summary`: `pdgid/pdgid_id/description/data_type/flags/edition`, `pdgdata_rows`, `child_count`, etc.
- artifact content: `pdgid` row, `pdgdata_rows`, `pdgdecay_rows`, and a children sample

### 5) `pdg_get_decays`

Purpose: list decay modes for a particle (writes JSONL artifact; tool returns `uri + summary`; paginated).

Input:

- `particle`: `{ name | mcid | pdgid, case_sensitive?: boolean = false }` (exactly one)
- `edition?: string`
- `start?: int = 0`
- `limit?: int = 200` (max 500)
- `artifact_name?: string`

The branching value is a preview of the first database-ordered row for each decay (Summary Table first, then `sort` and row identifier). Inspect the decay identifier with `pdg_get` for all stored values before choosing the physically relevant record.

Key outputs:

- `uri: pdg://artifacts/<name>`
- `summary.preview`: a few decay lines (with `display_text`)
- each JSONL line includes:
  - `decay`: like `W+ -> e+ + nu`
  - `incoming/outgoing[]`: particle list (`multiplier`, `subdecay_id`)
  - `branching`: `pdgdata_id/edition/display_text`, etc.

### 6) `pdg_find_reference`

Purpose: search `pdgreference` by DOI / INSPIRE recid / document id / title (small result; paginated).

Input (exactly one query):

- `doi: string`
- `inspire_id: string` (usually a numeric INSPIRE recid)
- `document_id: string` (PDG internal id like `PATEL 1965`)
- `title: string`

Common parameters:

- `match?: 'exact' | 'prefix' | 'contains' = 'contains'`
- `case_sensitive?: boolean = false`
- `start?: int = 0`
- `limit?: int = 20` (max 50)

Key outputs:

- `references[]`: `id/document_id/publication_name/publication_year/doi/inspire_id/title`
- `references[].inspire_lookup_by_id`: identifiers directly usable by `@nullius/hep-mcp`’s `inspire_literature` (mode=`lookup_by_id`)
  - include DOI if it starts with `10.`
  - include INSPIRE recid if `inspire_id` is all digits

### 7) `pdg_get_reference`

Purpose: fetch a single reference record (small result; includes INSPIRE lookup hints).

Input (exactly one selector):

- `id: int`
- `document_id: string`

Common parameters:

- `case_sensitive?: boolean = false` (only for `document_id`)

Key outputs:

- `reference`: same structure as `pdg_find_reference`, plus `reference.inspire_lookup_by_id`
- `pdg_locator`: `{ table: 'pdgreference', pdgreference_id: <id> }`

### 8) `pdg_get_measurements`

Purpose: list measurements for a PDG identifier (writes JSONL artifact; paginated; optional joins for reference/values/footnotes).

This tool also supports a **particle-mode** entry point:

- you can pass a `particle` selector (`name | mcid | pdgid`), or
- pass a numeric `pdgid` string as a convenience shorthand for **MCID** (e.g. `111` for `pi0`).

With no property specified, a single measured series is selected automatically. Multiple series or no measured series return a JSON file with the available choices.

Supply one of the following inputs.

- `pdgid: string` for a particle or a property such as `S009T`. Numeric strings can select an MCID.
- `particle: { name | mcid | pdgid, case_sensitive?: boolean = false }`
- `property_pdgid: string` alone for a property such as `S009R1`

With `pdgid` or `particle`, you may add either `property_pdgid` to specify a child series or `data_type` to select a unique type such as `T`, `M` or `BR`. If the identifier already specifies a property, the extra selector must agree with it. A conflict returns `INVALID_PARAMS` before any artifact is written.

Other options

- `case_sensitive?: boolean = false`
- `start?: int = 0`
- `limit?: int = 50` (max 200)
- `include_values?: boolean = true`
- `include_reference?: boolean = true`
- `include_footnotes?: boolean = true`
- `artifact_name?: string`

Key outputs:

- Measurements mode (JSONL):
  - `uri: pdg://artifacts/<name>`
  - `summary.has_more`: boolean indicating if more measurements are available
  - `summary.next_page_hint`: if `has_more=true`, contains the next call parameters (`start`, `limit`)
  - **Pagination**: when `has_more=true`, call again with `start = previous_start + previous_limit`
  - each JSONL line includes:
    - `measurement`: from `pdgmeasurement`
    - `values[]`: from `pdgmeasurement_values` (`column_name/value_text/value/error_*` + `display_text`)
    - `reference`: from `pdgreference` (if enabled) + `reference.inspire_lookup_by_id`
    - `footnotes[]`: from `pdgmeasurement_footnote` + `pdgfootnote` (if enabled)
- Series-options mode (JSON):
  - `summary.kind = 'series_options'`
  - `summary.stop_here = true` means stop and avoid repeating the same query.
  - When `summary.requires_selection` is true, inspect the JSON file for up to 100 series and their measurement counts. `summary.example_next_calls` gives up to three examples using a unique `data_type` or an explicit `property_pdgid`.
  - When no series has measurements, `summary.requires_selection` is false and `summary.example_next_calls` is empty.

### 9) `pdg_batch`

Purpose: execute multiple PDG tool calls in one request (writes JSON artifact; limited parallelism).

Availability: **full-only** (not exposed in `standard` mode).

Input:

- `calls: Array<{ tool: <pdg tool name>, arguments?: object }>` (1–50)
- `concurrency?: int = 4` (max 16)
- `continue_on_error?: boolean = false`
- `artifact_name?: string`

Allowed `tool` values:

- `pdg_info`
- `pdg_find_particle`
- `pdg_find_reference`
- `pdg_get_reference`
- `pdg_get_property`
- `pdg_get`
- `pdg_get_decays`
- `pdg_get_measurements`

Key outputs:

- `uri: pdg://artifacts/<name>`
- `summary.ok/errors/skipped` + `preview`
- artifact stores the full call log (`duration_ms`, per-call errors/results) for audit and reproducibility
- Before publishing the batch log, the server rechecks each successful artifact URI against its recorded size and SHA-256. A missing or changed artifact stops publication even with `continue_on_error=true`. Previously written files remain in the cache.

## Bridge to `hep-mcp` (Reference workflow)

When `pdg-mcp` is aggregated into `@nullius/hep-mcp` (single MCP server):

- all `pdg_*` tools are available on the same server
- `inspire_literature` (mode=`lookup_by_id`) can directly consume `references[].inspire_lookup_by_id` produced by:
  - `pdg_find_reference`
  - `pdg_get_reference`
  - `pdg_get_measurements`
