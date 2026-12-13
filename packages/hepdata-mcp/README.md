# @nullius/hepdata-mcp

HEPData MCP server for experimental HEP measurement data — submission discovery, table retrieval, and measurement extraction over local stdio.

## Layer

Atomic provider operator. Bounded schema-driven MCP atom — narrower than `@nullius/hep-mcp`, focused on HEPData as a data source. See root [README.md](../../README.md) §3 Layer Model.

## Run

```bash
pnpm -r build
node packages/hepdata-mcp/bin/hepdata-mcp.js
```

Or wire into an MCP client:

```json
{
  "mcpServers": {
    "hepdata-mcp": {
      "command": "node",
      "args": ["/absolute/path/to/nullius/packages/hepdata-mcp/dist/index.js"]
    }
  }
}
```

## Composition

`@nullius/hep-mcp` aggregates hepdata-mcp's tools via `packages/hep-mcp/src/tools/registry/projectExtensions.ts` so they appear in the HEP MCP tool list when the HEP server runs. There is no per-provider opt-out env var for hepdata aggregation — it is always present in the HEP composition.

## Retrieving a measurement

1. Call `hepdata_search` with at most one of `inspire_recid`, `arxiv_id`, `doi` and `query`. Structured filters such as `collaboration` and `observables` work alone or alongside that key. For identifier searches, `results` contains the matches and `identity_issues` lists conflicting or unverified candidates. The upstream `total` and the `max_results` budget count candidates before this check.
2. Pass a matching `hepdata_id` to `hepdata_get_record`, then a `table_id` to `hepdata_get_table`. JSON preserves the original qualifier spans, units and errors. When `qualifier_mapping.status` is `mapped`, join the columns to the measurements by `group`. For `unresolved`, pass `qualifier_mapping.source` to `hepdata_get_table` and inspect the YAML. A status of `absent` means the JSON supplied no qualifiers.
3. To keep a full submission, pass `_confirm: true` to `hepdata_download`. The returned `file_path` is absolute. The `uri` identifies the revision within the selected data root. Verify the file against the returned `sha256`. When the format or content changes, the server saves a separate file and leaves the previous one at its original path.

Through `@nullius/hep-mcp`, setting `project_root` selects `<project_root>/artifacts/hep-mcp/hepdata/`. Without a project, both servers use `HEPDATA_DATA_DIR`, then `HEP_DATA_DIR/hepdata`, then `~/.hep-mcp/hepdata`.

See the [English guide](HEPDATA_GUIDE_EN.md) or [中文指南](HEPDATA_GUIDE.md) for examples.

## Build & test

```bash
pnpm -C packages/hepdata-mcp build
pnpm -C packages/hepdata-mcp test
```

## See also

- Root [AGENTS.md](../../AGENTS.md) §Key Checked-in Authority
- [docs/ARCHITECTURE.md](../../docs/ARCHITECTURE.md) §4 Why provider MCP stays MCP

The digest identifies the stored response. The download reports `content_verified: false`. Table counts come from metadata. Inspect the downloaded data before citing a value, including the column, units, qualifiers and uncertainties.
