# zotero-mcp

Zotero (Local API) MCP server for **local** library management.

## Constraints (by design)

- **Local MCP transport only**: stdio (`StdioServerTransport`) only; no HTTP transport/server.
- **Zotero Local API only**: `http://127.0.0.1:23119` (no Zotero Web API).
- **Tool-only server**: exposes Zotero tools and `zotero://select/...` result URIs, but does not advertise MCP resources or prompts.

## Build & Run

```bash
pnpm -C packages/zotero-mcp build
pnpm -C packages/zotero-mcp start
```

Or run the package bin script after build:

```bash
pnpm -C packages/zotero-mcp build
node packages/zotero-mcp/bin/zotero-mcp.js
```

## Environment Variables

- `ZOTERO_BASE_URL` (default: `http://127.0.0.1:23119`) — must be the Zotero Local API base URL.
- `ZOTERO_DATA_DIR` (default: `~/Zotero`) — Zotero data directory (used to resolve `.zotero-ft-cache`).
- `ZOTERO_FILE_REDIRECT_GUARD` (default: disabled) — when enabled, only accept `file://` redirects that resolve within allowed roots (defense-in-depth for linked attachments).
- `ZOTERO_FILE_REDIRECT_ALLOWED_ROOTS` (default: empty) — extra allowed filesystem roots for `file://` redirects (for linked attachments; separated by `:` on macOS/Linux, `;` on Windows).
- `ZOTERO_CONFIRM_TTL_MS` (default: `600000`, max: `3600000`) — confirmation token TTL for write operations.
- `ZOTERO_TOOL_MODE` (`standard`/`full`, default: `standard`) — tool exposure mode.
- `ZOTERO_WRITE_TOKEN` (default: auto-read from the Zotero profile `prefs.js`) — auth token for the zotero-inspire write endpoint used by file attachment and `zotero_delete`. Set this to override automatic detection.

## Writes require the zotero-inspire plugin

The native Zotero Local API is **read-only** (every `POST`/`DELETE` returns `400 "Endpoint does not support method"`). Item/note creation works through the Connector, but **file attachment** (`zotero_add` + `file_path`) and **deletion** (`zotero_delete`) require the **zotero-inspire** plugin (≥ 3.0.3), which registers an authenticated `POST /connector/zinspireWrite` endpoint. If the attachment fails after a successful item write, the item remains in the library and the result reports `file_attached:false` with a structured `attach_error`.

## Tool Surface

- `standard`:
  - `zotero_local` (modes: `list_collections`, `list_collection_paths`, `list_items`, `get_item`, `get_item_attachments`, `download_attachment`, `get_attachment_fulltext`, `list_tags`)
  - `zotero_find_items`, `zotero_search_items`, `zotero_get_selected_collection`, `zotero_export_items`
  - `zotero_add` (returns an existing match or previews a change, with optional `file_path` and `attach_mode` set to `import` or `link`)
  - `zotero_delete` (preview-only; `mode` `trash`/`erase`; returns `confirm_token`)
  - `zotero_confirm` (executes a confirmed add or delete)
- `full`: currently identical to `standard` (reserved for future expansion).

### `zotero_find_items` vs `zotero_search_items`

- Use `zotero_search_items` for **interactive browsing/search**: it forwards query params to Zotero Local API and returns a lightweight summary (often good for “find candidates and get item keys”).
- Use `zotero_find_items` for **identifier resolution/dedupe**: you provide identifiers (doi/arXiv/INSPIRE recid/item_key/title) and optional filters; it fetches a limited candidate set and verifies which items actually match (optionally scoped by `collection_key`, and `include_children` to include descendant collections).
- Both tools return the same per-item summary shape under `items` (`item_key`, `item_type`, `title`, `select_uri`, `identifiers`, …).

### Previewing and confirming imports

Supply a complete DOI or arXiv identifier. The DOI suffix includes punctuation such as a closing parenthesis. In Zotero Extra, use standalone identifiers or labeled fields such as `DOI:`, `arXiv:` and `INSPIRE:`. Incidental references in prose do not identify the item. If metadata fields disagree, the item summary lists the affected identifiers in `conflicts` and omits their disputed values. Two different explicit arXiv revisions conflict. A bare identifier and a revision of the same work can coexist.

`zotero_add` searches separately for each supplied DOI, arXiv identifier and INSPIRE record number. Use positive decimal strings for INSPIRE numbers. Leading zeros are removed. The default `dedupe=return_existing` returns a unique match without modifying it. Use `dedupe=update_existing` to request additions to that item. The preview shows the incoming `plan.identifiers` and the existing key, identifiers and version in `plan.target`. Conflicting, incomplete or ambiguous matches and truncated searches require inspection before another preview.

`zotero_confirm` consumes the token once and checks the candidates again. A changed target or version requires a fresh preview. If you used the current Zotero selection, keep that library or collection selected until confirmation completes. A personal collection key can be used with Connector only when the active library can be verified as the personal library. A matching folder name alone is insufficient. If a duplicate appears after a creation preview, confirmation stops. Existing item updates preserve bibliographic fields. Changes to collections or tags require a writable endpoint that honors `If-Unmodified-Since-Version`. The native Local API rejects those updates. Notes and file attachments are separate operations, so verify the returned item key and attachment status before retrying.

If Connector saves an item without returning a key, automatic follow-up requires a unique new match on the supplied identifiers. A title alone cannot identify that item. When the result reports `may_have_been_created: true`, inspect Zotero before retrying. No note or file is added to an unverified match.

For INSPIRE imports, journal fields and year come from one publication record. `plan.earliest_date` is shown separately when available. A missing publication year stays blank. For multiple distinct journal records, DOIs or arXiv identifiers, select the intended metadata and submit it via `source.type=item`. The preview shows at most ten creators, plus `creator_count` and `creators_truncated` in `plan.item_preview`. The prepared item keeps all creators in order. An incomplete author list or an item over 200,000 UTF-8 JSON bytes cannot be confirmed.

For Crossref, automatic import supports journal articles and records labeled as preprints. Specify uncertain or unsupported types with `source.type=item`. Author summaries distinguish authors from all contributors and indicate truncation. Verify the author credit if a collaboration is listed without individual authors.

An update preview shows the existing bibliographic fields. Only the requested collection memberships, tags, notes and files can be added. Check `note_added` and `note_error` separately from the item key. Verify `plan.attachment` against the intended file, mode and SHA-256. Changes before confirmation require a new preview. Keep the file stable until the plugin finishes.

The attachment availability check reflects the time of preview. Confirmation still attempts the requested attachment once the item has been verified. The result summary omits `file_attached` when no file was requested. A successful attachment returns `true` and `attachment_key`. Failure returns `false` and `attach_error`. With `return_existing` a requested file remains unattached and the error code is `EXISTING_ITEM`.

## Integration with `hep-mcp`

In this monorepo, `@nullius/hep-mcp` aggregates `zotero-mcp` tools by default. Set `HEP_ENABLE_ZOTERO=0` to hide Zotero tools in `hep-mcp` (including `hep_import_from_zotero`).

Delete previews identify top-level items by key and version. Confirmation reads each target again and skips missing preview entries. Inspect each result. Check the library before retrying an operation with a missing or inconsistent receipt. The separate read and plugin write do not provide a transaction.
