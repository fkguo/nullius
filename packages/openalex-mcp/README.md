# @nullius/openalex-mcp

OpenAlex scholarly knowledge graph MCP server — work, author, institution and source search, citation graph traversal, and paginated metadata retrieval over local stdio.

## Layer

Atomic provider operator. Bounded schema-driven MCP atom — does not own workflow state. See root [README.md](../../README.md) §3 Layer Model.

## Run

```bash
pnpm -r build
node packages/openalex-mcp/bin/openalex-mcp.js
```

Or wire into an MCP client:

```json
{
  "mcpServers": {
    "openalex-mcp": {
      "command": "node",
      "args": ["/absolute/path/to/nullius/packages/openalex-mcp/dist/index.js"]
    }
  }
}
```

Set a contact email with `OPENALEX_MAILTO`. The rate limiter tracks the cost reported by OpenAlex against `OPENALEX_MAX_COST_USD`.

## Identifiers and references

`openalex_get` checks the returned entity type and identifier. An explicit `entity` must agree with the input ID. External identifiers require a single exact match in the returned candidate list. Narrow `select` projections include the fields needed to verify that match. An empty list gives `NOT_FOUND`. Ambiguous or inconsistent responses give `UPSTREAM_ERROR`.

`openalex_references` checks each batch against the parent work's outgoing IDs. Results follow the original order of distinct IDs. `has_more: false` means the batch traversal ended. Check `complete` before treating the result as fully resolved. `unresolved_ids` lists missing, conflicting or malformed references. `unexpected_ids` lists unrequested records excluded from the results.

## Pagination

For `openalex_search`, `openalex_filter` and `openalex_citations`, omit `max_results` to read one page. The cap applies to each call. When it exceeds `per_page`, start at page 1 or provide a cursor. Calls above `per_page` write JSONL under the data directory and return `results_file` with `results_sha256` computed over the stored bytes. Through HEP with `project_root`, bulk files go under `artifacts/hep-mcp/openalex/results/` in that project. Standalone calls keep their configured data directory. A numbered single page remains available without a cursor.

When `has_more` is true, pass `cursor` unchanged to the same tool with the same query and `per_page`. The cursor takes precedence over `page`. You may change `max_results`. Stopping inside a page requires fetching that page again on resume, which counts against the API budget. A change in its ordered IDs requires restarting the query.

`complete` reports exhaustion from the chosen start. A cap or budget stop can leave a continuation. If the provider omits a needed cursor during a traversal from the beginning, `stop_reason: incomplete_page` indicates a gap. Restart the query before relying on full coverage.

A continuation carries the page position and up to 200 earlier IDs. If a resumed traversal has outgrown that ID list, it can finish with `unverified_cursor`. Check the combined IDs against the reported count before claiming coverage. Passing an external provider cursor can leave the starting position unknown. In that case `unverified_cursor` indicates that total coverage cannot be verified. An unchanged cursor cannot freeze a changing provider database. Reconcile IDs when combining separate calls.

## Composition

`@nullius/hep-mcp` aggregates openalex-mcp's tools via `packages/hep-mcp/src/tools/registry/shared.ts` so they appear in the HEP MCP tool list when the HEP server runs. There is no per-provider opt-out env var for openalex aggregation — it is always present in the HEP composition.

## Build & test

```bash
pnpm -C packages/openalex-mcp build
pnpm -C packages/openalex-mcp test
```

## See also

- Root [AGENTS.md](../../AGENTS.md) §Key Checked-in Authority
- [docs/ARCHITECTURE.md](../../docs/ARCHITECTURE.md) §4 Why provider MCP stays MCP

With `project_root` through HEP, confirmed `openalex_content` calls default to `artifacts/hep-mcp/openalex/content/`. File names include the content digest. Standalone downloads keep the configured destination and can replace a previous file. Keep the returned SHA-256 for the particular text used.
