# @nullius/arxiv-mcp

Domain-agnostic arXiv MCP server: paper search, metadata lookup, and source/PDF content access over local stdio.

## Layer

Atomic provider operator. Bounded schema-driven MCP atom — stays MCP-first, does not own workflow state. See root [README.md](../../README.md) §3 Layer Model.

## Run

```bash
pnpm -r build
node packages/arxiv-mcp/bin/arxiv-mcp.js
```

Or wire into an MCP client:

```json
{
  "mcpServers": {
    "arxiv-mcp": {
      "command": "node",
      "args": ["/absolute/path/to/nullius/packages/arxiv-mcp/dist/index.js"]
    }
  }
}
```

## Reading a specific revision

Pass the revision in `arxiv_id`. The source tool accepts both modern and older identifiers and their arXiv links.

```json
{
  "arxiv_id": "hep-ph/9501234v2",
  "mode": "content",
  "prefer": "latex",
  "extract": true
}
```

The standalone server saves downloads under `ARXIV_DATA_DIR`, defaulting to `<tmpdir>/arxiv-mcp-data`. Use a real directory without symbolic links. In the HEP server, specifying `project_root` places downloads under `<project_root>/artifacts/hep-mcp/downloads`. Rate limiting is shared across projects.

- `content.arxiv_id` preserves the requested revision. `content.resolved_arxiv_id` is null unless the response independently indicates a revision. A conflict blocks the download. A bare ID uses the locally selected snapshot if one exists.
- `content.sha256` identifies the downloaded archive or PDF. `content.manifest_sha256` identifies the manifest, which records the main file and the hashes of all extracted files. `content.cache_hit` distinguishes reuse from a fresh download. A PDF fallback after an unsuccessful source request includes `content.fallback_reason`.
- To reread the same bytes, pass the returned `manifest_sha256` as a top-level argument with the same identifier, format and extraction settings. Missing or altered files stop the read. To fetch again, omit the pin and use `refresh: true`. This updates the selection while preserving earlier snapshots. Extracted sources, raw archives and PDFs have separate selections. With `extract: false` the retrieval level is `archive`. Inspect that archive directly if more than one document could be the main paper.

Availability probes report throttling and upstream failures separately from a missing source. Even with `extract: false`, the server reads gzip data through its trailer and checks its checksum. It looks for TeX commands or math in the first 64 KiB of a single gzipped source or an extracted main file. A document class declaration is optional. The check does not compile the paper.

Search and metadata use the Python 3 standard library (`python3`) to parse Atom XML. Invalid feeds produce an upstream error. PDF reads require Poppler (`pdfinfo` and `pdftoppm`) to check the page count and render the first page, including on cache hits. This checks first-page readability only.

## Composition

`@nullius/hep-mcp` aggregates arxiv-mcp's tools via `packages/hep-mcp/src/tools/registry/projectExtensions.ts` so they appear in the HEP MCP tool list when the HEP server runs. There is no per-provider opt-out env var for arxiv aggregation — it is always present in the HEP composition.

## Build & test

```bash
pnpm -C packages/arxiv-mcp build
pnpm -C packages/arxiv-mcp test
```

## See also

- Root [AGENTS.md](../../AGENTS.md) §Key Checked-in Authority
- [docs/ARCHITECTURE.md](../../docs/ARCHITECTURE.md) §4 Why provider MCP stays MCP
