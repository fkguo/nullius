# @nullius/pdg-mcp

[English](./README.md) | 中文

`pdg-mcp` 是一个 **本地（offline）** 的 MCP server（stdio transport），用于对 PDG（Review of Particle Physics）发布的 **SQLite snapshot** 做可复现查询。

设计原则：

- **Evidence-first**：大结果写入本地 `artifacts/`，tool 只返回标识符与摘要；完整内容留在本机文件系统中。
- **Schema SSOT**：工具参数以 Zod schema 为唯一事实来源，并由此派生 MCP `inputSchema`（避免漂移）。

> 依赖：需要系统 `sqlite3` 在 `PATH` 中（内部通过 `sqlite3 -json` 执行只读查询）。

## 环境变量与目录

### 必需

- `PDG_DB_PATH`：PDG sqlite 文件的 **绝对路径**（例如：`/abs/path/to/pdg-2025-v0.3.0.sqlite`）
  - 未设置时：仅 `pdg_info` 可用（会返回 `db.configured=false`），其他工具会报 `INVALID_PARAMS`。

### 可选

- `PDG_DATA_DIR`：本地数据目录（默认：若设置了 `HEP_DATA_DIR` 则为 `<HEP_DATA_DIR>/pdg`；否则 `~/.nullius/hep-mcp/pdg`）
  - artifacts 目录为：`$PDG_DATA_DIR/artifacts`
- `PDG_ARTIFACT_TTL_HOURS`：PDG artifacts 缓存 TTL（小时；`0/off` 禁用；启动时 + 周期性清理；默认 24）
- `PDG_TOOL_MODE`：工具暴露模式（`standard` 默认；`full` 时额外暴露 `pdg_batch`）
- `PDG_SQLITE_MAX_STDOUT_BYTES`：限制 sqlite3 单次输出（默认 50MB）
- `PDG_SQLITE_CONCURRENCY`：sqlite3 并发上限（默认 4）

## 本地 artifacts

`pdg-mcp` 是 tool-only server，不再声明 MCP resources。

大结果写入 `$PDG_DATA_DIR/artifacts`。`pdg_info` 会返回 `data_dir` 与 `artifacts_dir`；产出 artifact 的工具可以返回 `pdg://artifacts/<name>` 作为本地指针，但文件内容仍以该目录为准。

默认文件名包含实际保存内容的 SHA-256 摘要。已有文件只在内容相同时复用。如果指定的 `artifact_name` 与不同内容的文件重名，请改名或省略该参数。缓存目录所在的文件系统须支持硬链接。复用文件不会延长缓存期限。若需长期引用，请在缓存到期前另存文件及摘要。

## Tools（`pdg_*`）

### 1) `pdg_info`

用途：返回 server 信息、目录信息、以及当前 `PDG_DB_PATH` 的元信息（小结果）。

输入：`{}`

输出要点：

- `db.configured`：是否设置了 `PDG_DB_PATH`
- 若已配置：包含文件摘要 `db.file.sha256` 和 `pdginfo` 表中的 `db.edition`、`db.license`、`db.citation` 等信息
- `data_dir` / `artifacts_dir`

`pdg_info` 从同一份数据库快照读取版本并计算 `db.file.sha256`。每次调用需要容纳一份只读副本的临时空间。请使用不带 `-wal` 或 `-journal` 文件的独立 SQLite 快照。读取期间若数据库发生变化，请待文件稳定后重试。摘要只对应本次调用。连续查询时请保持 `PDG_DB_PATH` 所指的文件不变。

### 2) `pdg_find_particle`

用途：按 **name / MCID / PDG identifier(pdgid)** 查找粒子候选（小结果；支持分页）。

输入（三选一，必须且只能提供一个 query）：

- `name: string`
- `mcid: int`（PDG Monte Carlo ID / PDG code；也接受纯数字字符串）
- `pdgid: string`

通用参数：

- `case_sensitive?: boolean = false`
- `match?: 'exact' | 'prefix' | 'contains' = 'exact'`（仅 `name` 查询使用）
- `start?: int = 0`
- `limit?: int = 20`（最大 50）

输出要点：

- `candidates[]`：包含 `pdgid/pdgid_id/name/mcid/charge/cc_type/pdg_description`
- `match`：记录命中来源（`particle` 直接命中，或通过 `pdgitem`/`pdgitem_map` 间接命中）
- `has_more`：分页提示
- `normalized_name`：当输入包含希腊字母/上标等，会进行规范化（例如 `π`→`pi`）

### 3) `pdg_get_property`

用途：读取高频物理量（`mass/width/lifetime`）并返回带不确定度的结构化结果（小结果）。

输入：

- `particle`: `{ name | mcid | pdgid, case_sensitive?: boolean = false }`（三选一）
- `property: 'mass' | 'width' | 'lifetime'`
- `edition?: string`

输出要点：

- `particle`：解析到的 base 粒子及其带电变体（variants）
- `property`：对应的 `pdgid/pdgid_id/data_type/flags`
- `value`：`display_value_text` + 机器可用 `value/error_*` + `display_text`
- `pdg_locator`：可定位到 `pdgdata` 表中的 `pdgdata_id`
- `value_type_meaning/limit_type_meaning`：会查询 `pdgdoc` 给出代码释义（若存在）

原始数值边界：

- 本工具只返回 PDG 已存储的数值。性质缺失时返回 `NOT_FOUND`；宽度缺失不会触发寿命换宽度计算。错误会给出显式查询寿命的建议，但不声称数据库一定有寿命记录。
- `allow_derived` 已退役，作为未知参数拒绝。研究问题需要派生量时，由宿主读取相关原始记录，在研究项目中计算，并记录假设、公式、单位、不确定度与来源 locator。
- 快速结果是按数据库元数据排序的预览：性质先按 `D` 前缀标记，再按 `sort` 与标识符排序；数值行先列 Summary Table 记录，再按 `sort` 与行标识符排序。这不证明物理解释唯一。`alternatives` 提供其他候选性质（快速查询的前 10 条内）及该性质的数值行数。
- 对返回的性质标识符调用 `pdg_get`，可检查所选版次的全部原始数值行，包括限值、置信水平、备注和非对称或缺失误差。对粒子标识符调用 `pdg_get` 可查看其子性质（预览最多 50 条，同时报告总数）。
- 既有派生结果仍是历史文件，保留原始字节与来源，不重新生成或改判。仅按 `pdg_…_<sha256>.json[l]` 格式命名的缓存自动到期。需保留的文件另取描述性名称。清理工具拒绝使用链接目录。研究证据仍应保存在研究项目中。

### 4) `pdg_get`

用途：读取一个 **PDG identifier（pdgid）** 的完整明细（写 JSON artifact；tool 返回 `uri + summary`）。

输入：

- `pdgid: string`（例如 `S043M`）
- `edition?: string`
- `artifact_name?: string`（安全文件名，不能包含路径分隔符）

输出要点：

- `uri: pdg://artifacts/<name>`
- `summary`：包含 `pdgid/pdgid_id/description/data_type/flags/edition`、`pdgdata_rows`、`child_count` 等
- artifact 内容：`pdgid` 行、`pdgdata_rows`、`pdgdecay_rows`、children sample（便于后续离线分析）

### 5) `pdg_get_decays`

用途：列出粒子的衰变道（写 JSONL artifact；tool 返回 `uri + summary`；支持分页）。

输入：

- `particle`: `{ name | mcid | pdgid, case_sensitive?: boolean = false }`（三选一）
- `edition?: string`
- `start?: int = 0`
- `limit?: int = 200`（最大 500）
- `artifact_name?: string`

输出要点：

- `uri: pdg://artifacts/<name>`
- `summary.preview`：前几条衰变道预览（含 `display_text`）
- JSONL 每行包含：
  - `decay`：形如 `W+ -> e+ + nu`
  - `incoming/outgoing[]`：粒子列表（含 `multiplier`、`subdecay_id`）
  - `branching`：分支比的 `pdgdata_id/edition/display_text` 等

每个衰变的 branching 数值是按数据库排序取得的首行预览（Summary Table 优先，再按 `sort` 与行标识符）。选择物理上适用的记录前，应对该衰变标识符调用 `pdg_get` 查看全部原始数值。

### 6) `pdg_find_reference`

用途：在 `pdgreference` 中按 DOI / INSPIRE recid / document id / title 查找参考文献（小结果；支持分页）。

输入（必须且只能提供一个 query）：

- `doi: string`
- `inspire_id: string`（通常为纯数字 recid）
- `document_id: string`（PDG 内部文献标识，例如 `PATEL 1965`）
- `title: string`

通用参数：

- `match?: 'exact' | 'prefix' | 'contains' = 'contains'`
- `case_sensitive?: boolean = false`
- `start?: int = 0`
- `limit?: int = 20`（最大 50）

输出要点：

- `references[]`：`id/document_id/publication_name/publication_year/doi/inspire_id/title`
- `references[].inspire_lookup_by_id`：可直接喂给 `@nullius/hep-mcp` 的 `inspire_literature`（mode=`lookup_by_id`）
  - 若 `doi` 以 `10.` 开头 → 追加 DOI
  - 若 `inspire_id` 为纯数字 → 追加 INSPIRE recid

### 7) `pdg_get_reference`

用途：获取单条参考文献记录（小结果；带 INSPIRE 连接提示）。

输入（二选一）：

- `id: int`
- `document_id: string`

通用参数：

- `case_sensitive?: boolean = false`（仅 `document_id` 使用）

输出要点：

- `reference`：同 `pdg_find_reference` 的结构，额外带 `reference.inspire_lookup_by_id`
- `pdg_locator`：`{ table: 'pdgreference', pdgreference_id: <id> }`

### 8) `pdg_get_measurements`

用途：列出某个 PDG identifier 的测量明细（写 JSONL artifact；支持分页；可选 join 引用/数值/脚注）。

该工具也支持一个更符合直觉的 **粒子模式** 入口：

- 你可以传入 `particle`（`name | mcid | pdgid`），或
- 直接把数字形式的 `pdgid` 当作 **MCID** 的简写（例如 `pi0` 的 `111`）。

未指定属性时，若只有一个序列含有测量数据，工具会自动选择该序列。若有多个序列或没有测量数据，工具会返回列出可选序列的 JSON 文件。

从以下入口中选择一个。

- `pdgid: string` 可指定粒子或属性，例如 `S009T`。纯数字字符串可表示 MCID。
- `particle: { name | mcid | pdgid, case_sensitive?: boolean = false }`
- 单独使用 `property_pdgid: string` 指定属性，例如 `S009R1`。

使用 `pdgid` 或 `particle` 时，可附加 `property_pdgid` 指定子序列，或附加 `data_type` 按唯一类型选择，如 `T`、`M` 或 `BR`。两项只能选一项。若标识符已指定具体属性，附加条件须与该属性一致。发生冲突时，工具返回 `INVALID_PARAMS`，不会写入文件。

其他选项

- `case_sensitive?: boolean = false`
- `start?: int = 0`
- `limit?: int = 50`（最大 200）
- `include_values?: boolean = true`
- `include_reference?: boolean = true`
- `include_footnotes?: boolean = true`
- `artifact_name?: string`

输出要点：

- 测量模式（JSONL）：
  - `uri: pdg://artifacts/<name>`
  - `summary.has_more`：是否还有更多测量可取
  - `summary.next_page_hint`：当 `has_more=true` 时，给出下一次调用参数（`start`、`limit`）
  - **分页**：当 `has_more=true` 时，下一页使用 `start = previous_start + previous_limit`
  - JSONL 每行包含：
    - `measurement`：来自 `pdgmeasurement`
    - `values[]`：来自 `pdgmeasurement_values`（含 `column_name/value_text/value/error_*` 与 `display_text`）
    - `reference`：来自 `pdgreference`（若开启），并附 `reference.inspire_lookup_by_id`
    - `footnotes[]`：来自 `pdgmeasurement_footnote` + `pdgfootnote`（若开启）
- 序列选项模式（JSON）：
  - `summary.kind = 'series_options'`
  - 收到 `summary.stop_here = true` 时应停止，不重复原查询。
  - 若 `summary.requires_selection` 为真，请在 JSON 文件中查看可选序列及各自的测量数，最多列出 100 个序列。`summary.example_next_calls` 提供最多三个示例，用唯一的 `data_type` 或明确的 `property_pdgid` 选择序列。
  - 如果没有测量数据，`summary.requires_selection` 为假，`summary.example_next_calls` 为空数组。

### 9) `pdg_batch`

用途：一次请求执行多个 PDG tool call（写 JSON artifact；支持有限并发）。

可用性：**full-only**（standard 模式不暴露）。

输入：

- `calls: Array<{ tool: <pdg tool name>, arguments?: object }>`（1–50）
- `concurrency?: int = 4`（最大 16）
- `continue_on_error?: boolean = false`
- `artifact_name?: string`

允许的 `tool`：

- `pdg_info`
- `pdg_find_particle`
- `pdg_find_reference`
- `pdg_get_reference`
- `pdg_get_property`
- `pdg_get`
- `pdg_get_decays`
- `pdg_get_measurements`

输出要点：

- `uri: pdg://artifacts/<name>`
- `summary.ok/errors/skipped` + `preview`
- artifact 里保存完整调用结果（含每个 call 的 `duration_ms`、错误结构等），方便审计与复现实验
- 生成批次记录前，工具会逐一复核成功子调用返回的文件地址、字节数和 SHA-256 摘要。若文件丢失或内容改变，即使设置了 `continue_on_error=true` 也会停止生成批次记录。已写入的文件仍保留在缓存中。

## 与 `hep-mcp` 的衔接（Reference Bridge）

当 `pdg-mcp` 被聚合进 `@nullius/hep-mcp`（单一 MCP server）时：

- 所有 `pdg_*` tools 在同一 server 中可用
- `pdg_find_reference` / `pdg_get_reference` / `pdg_get_measurements` 输出的 `references[].inspire_lookup_by_id` 可直接喂给 `inspire_literature`（mode=`lookup_by_id`）
  - 后续再用 `inspire_literature`（mode=`get_paper` / `get_bibtex` 等）进入引用管理/写作链路
