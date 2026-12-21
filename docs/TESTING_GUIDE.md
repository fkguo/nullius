# 功能测试指南（front-door 当前真相）

## GitHub Actions 如何选择检查

同一 PR 或 `main` 分支上的新推送会取消上一轮仍在运行的检查。PR 比较目标分支基线与本次合并结果。`main` 从上一次成功通过 CI 的推送开始累计变更，包括中途取消或失败的提交。手动运行、正式发布和手动重跑互不取消。

| 变更范围 | 自动检查 |
| --- | --- |
| 仅引用文件、引用检查脚本或指定文档中的引用段落 | 校验版本、DOI、发布链接及引用测试，检查路径和入口说明。只装根目录依赖，跳过工作区构建 |
| 一般文档和包 README | Node 22 静态检查、文档与命令行、工具清单的一致性测试 |
| 单个技能 | 文档与技能契约、市场安装检查、该技能自带的测试及相关跨组件测试。Julia 技能按需准备 Julia |
| 单个有测试的 TypeScript 包的源码或测试 | 在 Node 20 和 22 上构建工作区，检查服务启动，按 pnpm 依赖图对该包及其下游运行 lint 和测试，同时覆盖已知的 Python 调用方 |
| 技能市场或项目契约测试 | 按组件执行静态检查与相应的安装测试或 Python 契约测试 |
| 多组件、共享代码、项目契约源码、模式定义、构建或 CI 配置、未知路径、基线不可用 | 全量检查，并保留涉及的技能专属测试 |

GitHub Release 发布事件和手动运行 `CI` 均执行全量检查。发布前仍须按 [REL-01](../meta/ECOSYSTEM_DEV_CONTRACT.md#rel-01-发布偏差防护) 运行本地发布检查。

可用 `node scripts/ci-scope.mjs "$(git rev-parse HEAD^)"` 查看最近一次提交的分流结果。该命令比较已提交的 Git 树，不包含工作区未提交的改动。运行 `node --test scripts/tests/ci-scope.test.mjs` 检查分流规则、跨目录重命名和连续推送。

## 工作区测试范围

在冻结依赖安装和 `pnpm -r build` 之后分项检查。构建通过只说明能生成产物。

| 入口 | 范围 |
| --- | --- |
| `make lint` | TypeScript 包的 `tsc --noEmit`，包括 idea-mcp、orchestrator 和 project-mcp |
| `make test-workspace` | 各实现包的 Vitest，预留的 agent-arxiv 无测试，明确跳过 |
| `make contract-test` | 单独重放 HEP 跨包工具契约，已在上一行收录，不重复计数 |
| `node --test --test-concurrency=1 scripts/tests/*.test.mjs` | Node 脚本、两处包内命令及引用版本。用包内路径测试，不能用全局同名命令替代 |
| `make test-skills` | Python 论文修订、运行器监督、选题比较、分配和后验。缺可选依赖的跳过项另列 |

`make test` 依次运行工作区、Node、Python 项目契约及上述技能测试。其余 Python 套件、生成文件检查、隔离安装与服务握手详见 CI。检查引用时执行 `bash meta/scripts/check_version_sync.sh`（Python 3.11 及以上）及 `node scripts/check-version-consistency.mjs`。后者校验 `CITATION.cff`、中英文 README 与 BibTeX 中固定的[概念 DOI](https://doi.org/10.5281/zenodo.23436002)、当前版本和发布链接。运行 `node --test scripts/tests/check-version-consistency.test.mjs` 可单独检查跨版本引用和归档记录的反例。

普通检查不确认归档或发行授权。发布前用 `--tag` 核对获准的版本和标签。正式发布后，使用同一组 `RELEASE_VERSION` 和 `RELEASE_TAG` 运行 `node scripts/check-version-consistency.mjs --release <Zenodo 版本记录 JSON 路径>`。版本 DOI 由 Zenodo 自动分配，无需写回引用文件。归档元数据和文件的核验步骤见 [REL-01](../meta/ECOSYSTEM_DEV_CONTRACT.md#rel-01-发布偏差防护)。

## 选题比较

在 `make test-skills` 中分别检查原文位置、逐项理由、重算偏好、历史记录只读，以及硬件与机时改变后评分输入和分配是否保持一致。运行 `pnpm --filter @nullius/idea-engine exec vitest run tests/contract-catalog.test.ts tests/import-generated.test.ts` 核对契约与重复准入。原始材料变更后不得继续使用旧评议。

## 文献检索与覆盖

先构建各包，再从 `packages/hep-mcp` 运行 `pnpm exec vitest run tests/contracts/providerRoutes.test.ts tests/contracts/connectionRecovery.test.ts tests/contracts/resultTruncation.test.ts`。离线测试覆盖独立及组合服务、配方首步、缺失引用补查和大页缩取。命令行收据与上游重试另见 `packages/orchestrator/tests/workflow-connection-recovery.test.ts`。合成查询只能说明接口行为。

## 同一来源的不同修订

在断网样例中同时打开两个项目，刷新其中一份原文后重读原清单。比较主文件、被引子文件及书目摘要。对照受控编译的文末条目和有效公式，核查未声明采样能力的连接没有收到请求。Atom 解析需要 Python 3，PDF 检查需要 Poppler 的 `pdfinfo` 与 `pdftoppm`。

```bash
pnpm --filter @nullius/arxiv-mcp exec vitest run tests/atom.test.ts tests/snapshots.test.ts
pnpm --filter @nullius/hep-mcp exec vitest run tests/contracts/arxivProjectSource.test.ts tests/contracts/mcpServerCapabilityContract.test.ts tests/research/latex tests/research/bibliographyMatch.test.ts
```

## 运行切换与审批

在仓外测试项目核对 `nullius status --json` 和 MCP 导出。以同一创建键重放，核对返回的原运行号。改用同一投递号发送不同参数应拒绝。切换任务后，旧产物只可从历史读取。分别测试无审批、有效审批、换包和到期。待批暂停再恢复只能返回原请求。原生暂停应等待子进程返回，再用本地 `nullius abandon --run-id <run_id>` 结束占用，核对旧目录字节不变。新号独立执行审批策略。

```bash
pnpm --filter @nullius/orchestrator exec vitest run tests/native-admission.test.ts tests/approval-boundaries.test.ts tests/execution-invariants.test.ts tests/memory-graph-hookup.test.ts
pnpm --filter @nullius/project-mcp exec vitest run tests/research-loop.test.ts tests/delivery.test.ts
```

## Research writing and file continuity regressions

```bash
python3 -m pytest skills/research-writer/tests skills/research-team/tests/test_export_paper_bundle.py -q
pnpm --filter @nullius/orchestrator exec vitest run tests/notebook-content-review.test.ts tests/notebook-review-batches.test.ts tests/notebook-review-guidance.test.ts
```

The writer tests cover empty-scaffold initialization, manifest-selected TeX entry
points, failed/missing compiler behavior, current PDF selection and portable arXiv
staging. Bundle tests move the output to another root and remove the source before
checking notebook/report links, cross-run inputs, symlinks, figures and BibTeX.
Path fixtures are not PDF rendering or scientific validation. Notebook cases
separate changing navigation from original scientific dependencies, check mixed
links and explicit dependencies, and reject incomplete single-call or joint
reviews. Deterministic reviewer transports test the contract, not model reasoning.
Actual research acceptance still requires the applicable real scientific checks.

本指南面向手工验收当前 front-door truth。`nullius` 是 generic lifecycle + workflow-plan front door；`@nullius/hep-mcp` 是当前最成熟的 domain MCP front door，提供 literature/data、项目内研究输出、Zotero、PDG 能力。本页重点覆盖两者的衔接，而不是把 `hep-mcp` 重新写成 root 产品身份。

> 说明
>
> - 返回值里的时间戳、路径、URI 等动态字段请按结构和不变量核对，不要逐字比对。
> - 下文 HEP 配置以 `packages/hep-mcp/dist/index.js` 为 domain MCP front door；个人插件另组合绑定项目的 `project-mcp` 叶层 adapter。
> - 大对象默认落盘成文件；验收时优先检查 tool result 摘要、返回的项目相对路径，以及 `project_root` 下的实际文件（下载与缓存位于 `artifacts/hep-mcp`，检索导出等研究输出工具写入调用方给定的 `output_dir`）或 scratch `HEP_DATA_DIR` 下的实际文件。

---


原生执行控制的定向检查：

```bash
pnpm --filter @nullius/orchestrator exec vitest run tests/execution-invariants.test.ts tests/execute-manifest-core.test.ts tests/execute-manifest-failure-policy.test.ts tests/computation-launch-stamp.test.ts tests/cli-run-workflow-recovery.test.ts
python3 -m pytest -q packages/project-contracts/tests/test_root_policy.py packages/project-contracts/tests/test_output_policy.py
```

这些检查覆盖审批内容绑定、暂停后的字节保持、最后一步竞争、总截止时间、锁内状态比较与根目录准入；它们不构成科学结果的独立验证。

科学判断边界的定向检查：

```bash
pnpm --filter @nullius/hep-mcp exec vitest run tests/research/sourceEvidenceBoundaries.test.ts tests/research/topicBoundary.test.ts tests/docs/docToolDrift.test.ts
pnpm --filter @nullius/orchestrator exec vitest run tests/computation-feedback-boundary.test.ts
```

核对已移除的科学判词工具在两种 exposure mode 中均不可调用；主题视图只接受
`timeline`、`evolution`、`all`；引用追踪区分返回、不可用和深度限制未请求的引用查询。
`cross_validate` 只表示多个被追踪记录引用了同一候选，不表示独立科学核验或优先权。
元数据统计须保留查询范围、样本与失败状态，不能把未获取的记录当作零。

计算完成且产出恰好一个已声明的 `research_feedback.json` 时，只有顶层有效的
`feedback_signal`（`success`、`weak_signal` 或 `failure`）可请求后续工作。
其他 JSON 中同名字段、缺失或无效声明、多个声明文件、失败执行均不得推断反馈。
当前结果必须记录 `basis: producer_declaration` 与绑定实际产物的 `declaration_ref`；
后续执行须验证声明在 produced artifacts 内且当前字节仍匹配。
没有该权限的历史记录仍可读取，但旧推断反馈不能授权新的执行。
这些测试检查工具契约与执行权限，不验证声明的科学内容。

外部项目边界的验收还应覆盖：从另一处运行时拒绝开发仓、尚未创建的仓内后代与仓目录别名，并确认拒绝发生在任何项目文件写入之前；同父目录的正常外部研究项目仍应可初始化。

## 0. 一次性准备

### 执行历史、验证和开发评测

`pnpm --filter @nullius/orchestrator exec vitest run tests/memory-graph-hookup.test.ts tests/verification-attempts.test.ts tests/compute-loop-feedback.test.ts`
检查复制件、失效样本、旧验证索引、决定归属、状态和导出。两次独立执行即便输出相同也应计两次。替换旧索引不能抹去后来的失败。

`pnpm --filter @nullius/rep-sdk exec vitest run tests/verification-projection.test.ts tests/rdi-gate.test.ts tests/signals-extract.test.ts tests/select-strategy.test.ts`
检查运行、产物和使用资格的关联及跨周期信号。SDK 需要调用者提供当前有效性信息。

HEP 包的[本地开发评测](../packages/hep-mcp/tests/eval/RESEARCH_QUALITY_PROOF.md)使用公开样例。候选异常仍计入总题数。裁判故障或任务未跑完时不能比较优劣。同进程回调无法提供盲评隔离。

### Julia 包的验证范围

Julia 包的接口与生命周期规范见 [`julia-package`](../skills/julia-package/SKILL.md)，
异常定位、局部测试和状态复用检查见 [`julia-debug`](../skills/julia-debug/SKILL.md)，
性能测量见 [`julia-perf`](../skills/julia-perf/SKILL.md)。包测试、数值结果验收和
性能声明分别核验；benchmark 执行成功或阈值通过不单独构成速度声明的完整证据。

调试工具的测试需要 Python 3.11 或更高版本和 Julia。若设置 `JULIA_DEBUG_TEST_TOOLS`
指向兼容的 TestRunner、JET 和 JuliaInterpreter 环境，还会运行对应的集成测试。
[运行时管理](../skills/julia-runtime/SKILL.md) 的常驻会话测试还需要预先配置 JuliaDaemon 并设置 `NULLIUS_TEST_JLD=1`。
将 `NULLIUS_TEST_JETLS_ARCHIVE` 指向[固定版本的源码归档](../skills/julia-runtime/references/sessions.md#prepare-diagnostic-tools)，
可在临时目录测试离线安装、并行准备、重复使用和文件损坏后的拒绝行为。测试不会自行下载归档。

```bash
python3 -m pytest -q skills/julia-runtime/tests skills/julia-debug/tests
julia --startup-file=no --project=skills/julia-perf/scripts skills/julia-perf/tests/runtests.jl
```

这检查测量、baseline、状态与监督入口，不计算研究结果或证明加速。

### 0.0 先确认 front-door 角色

- `nullius` = generic lifecycle + workflow-plan + main-report structural-validation front door
- `research-harness` = 宿主主 agent 的研究与接续指导：调查当前问题、有用的有限委派、结果类型核验、回答与保存下一步；项目采用正式独立成员与收敛流程时才路由到 `research-team`，生命周期仍归 `nullius`
- `.nullius/HARNESS` = `nullius init` 写入的机器可读 runtime handshake；存在时 agent 必须先取得 `nullius status --json` receipt，再开始新工作、milestone 执行、closeout 或 handoff
- `orch_*` = 同一 control plane 的 MCP/operator counterpart，不是第二个产品前门
- `@nullius/hep-mcp` = 当前最成熟的 domain MCP front door
- legacy Python CLI 不再属于公开 front-door；如仍需覆盖，只作为 maintainer/eval/regression-only 内部路径测试
- `nullius init` 使用 canonical generic scaffold；`.mcp.template.json`、根级 `specs/plan.schema.json`、`prompts/`、`team/`、`research_team_config.json` 等 optional support surfaces 只应由明确项目需要或 host-specific tooling 后续创建
- `nullius init --refresh` 生成缺失的 `AGENTS.md`，scaffold 保留已有定制指导及用户 seed 内容（`research_plan.md`、`research_notebook.md`、`research_contract.md`、`project_charter.md`、`project_index.md`、`reports/main_research_report_template.md`、`.gitignore`）；CLI 仍可能同步 notebook 和 index 中已存在的机器管理块，不会插入缺失块；`--dry-run` 可先预览。需要更新已有指导时，在开发仓外的临时 root 生成模板后手工合并。验证定制内容的原始字节、换行和权限保留，以及 `--dry-run` 零写入。
- `nullius init --mode=<engine|file>` 声明项目真相所在（engine=run/approve lifecycle 驱动；file=手工/外部 runner 执行、`run_status` 长期 `idle` 属正常），可随时重跑改声明。`nullius decision record|pending` 追加写 `.nullius/decisions.jsonl`，`decision list` 只读回放，`decision land` 只在分支尾已进入权威主干后原子落号。手动验收至少覆盖：
  - 在开发仓外临时 root 运行 `nullius init --runtime-only --mode=file`，再执行 `nullius decision pending "<问题>"`；打印的 id 必须是 6 字符 Crockford-base32 handle，`status --json` 必须把它计入 `pending_count`、`open_count` 和 `unlanded_count`。随后用该 handle 执行 `nullius decision record "<决定>" --resolves <handle>`，断言 open 数归零，两个 provisional 条目仍完整进入 decided/pending 计数。另用 `--relates <id>` 记录非关闭关系（`record` 与 `pending` 均可），断言它可以指向更早且可读的 decided/pending 条目，并且绝不改变 open 数；同一条 record 可以同时带 `--resolves` 与 `--relates`。
  - 执行 `nullius decision land --json`，断言它按当前主干 ledger 顺序分配后续 `D<n>`、把 answer 的 `resolves` 与任意 `relates` 改成 landed target id、在各条目保留 `provisional_id` 映射，并把 `unlanded_count` 清零；JSON 中的 `rewritten_resolution_count` / `rewritten_related_link_count` 必须与实际改写数一致。若所有 entry 已有 durable id、但迟到的 branch relation 仍指向旧 handle，land 仍须通过保留映射只改写该引用；再次对规范 ledger 执行才是零改写的幂等 no-op。展示顺序按毫秒精度 `ts`，不按随机 handle。
  - 对非 no-op landing，移除 ledger 的全部写权限位后必须拒绝且字节和权限不变。另在 replacement 临时文件已持久化、rename 尚未发生时注入外部修改，last-moment guard 必须拒绝覆盖并清理临时文件。该 guard 只缩小并发窗口：POSIX 没有针对非协作 writer 的可移植 compare-and-swap rename，不能宣称消除最终检查与 rename 之间的竞态。
  - 在 rename 已成功、但父目录 `fsync` 未获确认的 fault injection 中，命令必须明确报告 commit status uncertain，不得谎称零写入，并在两条恢复命令中带回原始 `--project-root`；此时先用 `decision list` 检查目标内容，再重跑 `decision land`。规范 ledger 的 no-op retry 必须实际执行 parent-directory `open`→`fsync`→`close` 来确认目录项持久性，不能只比较可见字节。
  - 手写一个唯一的既有 `D1` pending 条目，不运行 land；`decision list`、`status` 和 `decision record --resolves D1` 必须直接成功，且只读命令不得修改 ledger 字节。这是零迁移回归锁。
  - 手写一条 `resolves` 指向 decided、未来、已关闭或不可读目标的记录；每个坏链接都必须进入 `decision_ledger.unrecognized_relations`，但 containing record 仍须计数、列出且可按 id 寻址，`invalid_lines` 不增加，open 集只按其余有效关闭关系计算。对结构错误的持久化 `relates` 做同样的降级验收。新 CLI 写入仍须严格拒绝这些无效目标。
  - 手写旧版 `kind: "clarify"` 以及另一个未知的非空字符串 kind；两者都必须按当前 `decided` 语义读取，并在记录的 `source_kind` 与 `decision_ledger.normalized_kinds` 中标注原值。只有精确的持久化 `kind: "pending"` 可以增加 `open_count`；若归一化条目带有其余合法的 `resolves`，它仍按 decided 语义关闭 pending。非字符串、空 kind 与其他 core 字段损坏仍计入 `invalid_lines`。
  - 复制任意条目制造同 id 两行；`decision list` 必须非零退出并列出 id 与物理行号，`status --json` 的 `decision_ledger.duplicate_id_count` 必须为 1，`--resolves <重复 id>`、`--relates <重复 id>` 与 `decision land` 都必须拒绝，且 land 失败前后 ledger 字节完全相同。
  - 构造两条不同 `D<n>` 但保留同一 `provisional_id` 的记录，并另测一个当前 handle 与既有 `provisional_id` 重名；两者都必须由 `decision_ledger.ambiguous_provisional_id_count` 与具名行号显式报告，`decision list` 非零退出，相关 relation 被隔离，`decision land` 零改写拒绝。正常铸号必须避让本地已有 `provisional_id`。
  - `status` 文本必须渲染 `execution_mode`、open 项、`decisions_unlanded`、`decisions_unrecognized_relations` 与 `decisions_normalized_kinds`；file 模式下不得出现 `RECOVERY_PLAN_FOCUS_UNAVAILABLE`。未声明 mode、引擎状态冻结且已有日期 run 目录时，`project_surface_drift` 应出现 `EXECUTION_MODE_UNDECLARED_LOOKS_FILE_MODE`（诊断提示，不阻塞任何命令）。
- reconnect 时应优先读取 `.nullius/HARNESS`、`.nullius/` state 与 project-local durable memory，例如 `research_plan.md`、`research_contract.md`、以及已有实质内容的 `research_notebook.md`
- `research_plan.md#Current Status` 是给人的当前状态入口；测试 scaffold/read-model 时要保证它被作为恢复指引暴露，同时不新增单独状态文档
- `research_notebook.md` 是问题逻辑主线，不是日期 run log，也不承载状态追踪；重要文献 note 必须记录全文/source-first 阅读、section/page/equation/figure 覆盖，并用 LaTeX math 写科学记号；测试 scaffold/read-model 时要保证空模板不会被误判为 substantive，同时真实逻辑内容会进入 reconnect recommended files
- `project_index.md#Main research report` 是主研究报告的唯一当前入口与 supersession registry。验收 `nullius report-validate` 时至少覆盖：短 status/closeout 冒充主报告、已有 superseding report 但 current pointer 未切换、机器 provenance 取代解释性叙事或人类证据、同实现/同输入/同环境 replay 被标作 independent validation；另验 hash 不可变和双向 supersession metadata。结构通过不等于 reviewer 对科学充分性的通过，禁止使用最小字数门槛
- `research-team` 的 team/draft cycle 使用 `artifacts/runs/<run_id>/research_team/`，父 run 持有来源记录；执行 receipt 与导航指针不授予科学验收。完整结论须写入新报告。

### 0.1 构建与计数检查

```bash
pnpm install
pnpm -r build
pnpm --filter @nullius/hep-mcp docs:tool-counts:check
node --test scripts/tests/hep-smoke.test.mjs
make smoke
HEP_ENABLE_ZOTERO=false make smoke
pnpm --filter @nullius/orchestrator exec vitest run tests/run-manifest.test.ts tests/agent-runner.test.ts tests/agent-runner-manifest.test.ts tests/agent-runner-ops-b8-regression.test.ts tests/tool-execution-policy.test.ts tests/tool-dispatch-boundary.test.ts tests/mcp-client-process.test.ts tests/workflow-runtime.test.ts
```

构建后，`make smoke` 分别启动 standard、full 两个隔离的 stdio 服务进程，完成初始化，逐名比较 `tools/list` 和同配置的本地清单。此检查不调用领域工具。Node 缺失、导入失败、握手失败或清单不符都会使 Make 非零退出。

每次 vitest 运行把 `TMPDIR` 指向一个专属临时根 `<系统临时目录>/ntest-<uid>/<标签>-<进程号>-XXXXXX/`（标签取包目录名中的字母数字与 `._`，截取前 6 个字符；为空时用 `tests`）（`ntest-<uid>` 必须是本用户所有、权限 0700 的真实目录，被预先放置的符号链接或他人目录会被拒绝）（名字刻意短：测试工具会在 `TMPDIR` 下建本地套接字，macOS 上套接字路径超过约 104 字节就无法建立）：每个测试都跑完（通过、跳过或待办）、没有失败、运行没有被中断（如监视模式下按 Ctrl-C）、命令的退出状态仍为成功（如覆盖率门槛未达标会使其失败）、且监视模式下此前各次重跑都干净时才删除；失败或中断则保留供检查（空目录也保留；唯一的例外是未被中断、退出状态干净、一个测试都没跑且临时根也是空的命令，如 `vitest list`，静默删除），其中 7 天无任何改动、创建它的进程已结束、且带有创建时写入的来源标记文件 `.nullius-test-root`（内容与格式完全吻合的普通文件）的，由之后的运行清除，没有标记或标记不符的目录一律保留；设 `NULLIUS_KEEP_TEST_TMP=1` 时一律保留。各包 `vitest.config.ts` 的 `globalSetup` 接入 `scripts/lib/vitest-test-temp-root.mjs`；`scripts/tests/vitest-test-temp-root.test.mjs` 锁定接线，并用真实的 vitest 3 与 4 各跑一次通过、失败与只列不跑。

#### 工程质量与行数诊断

工程规范与测试应服务科研正确性、可靠性、质量和效率。按实际改动审查职责边界、依赖与数据/控制流、关键不变量和失败路径，并运行对应的行为测试。规则的调整须说明实际收益并同步验证；减少形式性开销不改变原始证据、独立验证和科学结果验收要求。

```bash
make code-health-check
python3 meta/scripts/check_loc.py --base-ref origin/main --json
```

`make code-health-check` 先生成行数报告，再执行新增类型逃逸与静默吞错的阻断检查。`check_loc.py --base-ref REF` 从 merge-base 到当前工作树选择仍存在的变更文件，包括已提交、staged、unstaged 与 untracked 变更的当前内容；也可用 `--files PATH...` 或 stdin 指定路径，stdin 的 NUL 分隔列表使用 `--null`。它报告支持后缀的手写源码 eLOC；非源码和声明的生成文件显式列入 `excluded`。报告没有大小阈值、strict 模式或行数豁免；退出码 `0` 只表示诊断成功，无可统计源码标为 `no_files`，输入、枚举或读取错误退出 `2`。行数是近似规模信息，不能自动判定代码质量、授予验收或要求拆分。

行数报告选择 base→worktree 与 base→index 的路径并集，尺寸仍取当前工作树；变化量为 `0` 不代表 index 无改动或内容等价。基线为 `0` 也可能表示该路径原为 symlink/gitlink 等非源码对象，不能据此断言历史路径不存在。类型逃逸检查分别核验这两个快照，尚未暂存的安全改写不能遮蔽仍可提交的 index 违规。

源码审查仍须覆盖自动检查未识别的类型逃逸、吞错和删/跳测试行为，以及职责、依赖和可测试性问题。只为通过检查而删/跳失败测试不可接受；对具体风险的修复和适用测试仍是验收条件。工程检查通过不构成研究结论的独立验证；科学验收继续使用下文对应的原始输入、执行证据和独立评审要求。

#### 执行恢复与第三方 runner 契约

DSH runner 的回归覆盖当前桌面 launcher、完整运行时字节绑定、隔离 profile、v4 会话与
完整输出交付；假运行时测试验证拒绝路径，不能作为真实提供商可用性证明。宿主接入验收
应分别记录规则实际加载、允许/拒绝的工具动作，以及指定会话的恢复；临时工具变量必须
另行落盘后才可作为检查点。无额度或未连接的宿主记为 unavailable，不计通过。


```bash
pnpm --filter @nullius/orchestrator exec vitest run tests/cli-run-workflow-recovery.test.ts tests/agent-runner-history-compaction.test.ts tests/cli-run-workflow.test.ts tests/agent-runner.test.ts tests/workflow-runtime.test.ts tests/nullius-cli.test.ts
pnpm --filter @nullius/hep-mcp exec vitest run tests/contracts/inspireLiteratureProjectRoot.test.ts tests/toolContracts.test.ts tests/docs/docToolDrift.test.ts
python3 -m pytest -q skills/cursor-runner/tests
python3 -m pytest -q skills/kimi-cli-runner/tests skills/opencode-cli-runner/tests skills/qwen-cli-runner/tests skills/review-swarm/tests/test_seat_budget.py skills/dsh-cli-runner/tests
```

使用虚构工具与临时项目验证真正进程死亡、未知副作用停止、已提交响应回放、暂停和审批续接。压缩测试保留约束与完整工具配对，过长指令不通过删约束恢复。INSPIRE 七种模式的 catalog、parser 与 dispatch 接纳共同参数并拒绝错误模式参数。runner 测试使用虚构 CLI，验证空输出、异常退出、最终长度截断、总调用/时间预算及本地进程树清理；这不证明真实 provider 可用或科研结果正确。

Kimi/OpenCode/Qwen 需要 Python 3.10 或更新版本；不满足时在调用模型之前拒绝运行。`--max-attempts` 是包括 fallback/续写的总 CLI 调用数，`--timeout-secs` 是包括 backoff 的总期限。review launcher 的同名预算统计每个 seat 的 runner 进程调用；Gemini 没有内层尝试数控制，不能把该统计声称为准确的底层 HTTP 请求数。每次调用保留 trace；`OUT.partial` 不算完成的 `OUT`。复制安装须重新从当前源码构建/安装并验证；本地定向检查不更新其他安装或已有外部项目。

review launcher 的单次 OpenCode 调用在收到 `length` 事件时最多续跑两次，所有响应使用同一会话并计作一个评审席位。科研笔记评阅按步骤核对开始与结束、原始输出和 token 用量。中间步骤缺少结束记录、已有输入计数却把实际输出记为零，或任一步超过配置窗口，均无法通过验收。同一消息可以包含多个完整步骤。只有一步且缺少用量时，仍可用原始请求的保守字节上界和输出预留量验证容量。

#### 本地个人插件与项目 MCP

[`project-mcp`](../packages/project-mcp/README.md) 复用 canonical `handleToolCall` / `runCli`，目前暴露 16 个 `orch_*` 操作和 8 个 transport 工具，共 24 个。默认个人插件组合 project 24、HEP standard 47、idea 6，共 77 个不同工具名；非默认 HEP 模式或 provider 开关会改变 HEP 数量。[构建器](../packages/skills-market/docs/PERSONAL_PLUGIN.md) 生成不含本机路径的 Codex/Claude Code 清单，通过目标机器的 `nullius runtime mcp` 启动，不创建远端连接。普通 skills copy 安装同样不记录源机器目录。

构建完成后运行以下针对性检查：

```bash
node scripts/check-portable-paths-anti-drift.mjs
node scripts/check-harness-invocation-anti-drift.mjs
node --test scripts/tests/check-portable-paths-anti-drift.test.mjs
pnpm --filter @nullius/orchestrator exec vitest run tests/runtime-installation.test.ts
python3 -m pytest -q packages/skills-market/tests/test_personal_plugin.py packages/skills-market/tests/test_install_skill.py
NULLIUS_REAL_PLUGIN_SMOKE=1 python3 -m pytest -q -s packages/skills-market/tests/test_personal_plugin_live.py
pnpm --filter @nullius/project-mcp exec vitest run tests/research-loop.test.ts
pnpm --filter @nullius/project-mcp exec vitest run tests/notebook-workflow.test.ts
pnpm --filter @nullius/project-mcp exec vitest run tests/harness-invocation.test.ts
pnpm --filter @nullius/project-mcp exec vitest run tests/search.test.ts tests/text.test.ts tests/documents.test.ts tests/source-tools.test.ts tests/source-tools-stdio.test.ts
pnpm --filter @nullius/orchestrator exec vitest run tests/team-delegation-context.test.ts tests/team-unified-runtime-concurrency.test.ts tests/agent-runner-stop-reasons.test.ts
```

真实迁移检查先构建一次插件与普通 skills copy 安装，再搬迁这两个既有产物及运行 checkout，删除原输出，配置新 CLI 和包外私有配置后运行。在临时外部项目初始化 `.nullius/HARNESS`、state 和项目 launcher，启动真实三个 server，仅发送 `initialize` / `tools/list`，检查工具无重名及进程 cwd；还执行复制后的 harness 帮助与 team scaffold。provider 数据目录也限于临时 fixture，不调用 provider 工具。研究闭环测试分别执行正常计算并登记已核验结果，以及篡改生产输出后拒绝错误的 operator pass。

项目入口核验测试显式设置 `NULLIUS_HARNESS_VERIFY=on`，覆盖首次初始化、过期记录拒绝且无副作用、status 恢复、后台执行再次核验、精确重放、符号链接边界和 sampling 内部调用；不能依赖默认测试环境跳过核验后的结果。

[原文工具验收](RESEARCH_TOOLS.md)应覆盖：字面 UTF-8 搜索的哈希/行列位置、预算与不完整扫描，文本行内及 PDF 页内 Unicode 字符窗口的哈希绑定接续，源文件变化后的拒绝，路径/特殊文件边界，以及扫描 PDF 无可提取文本时不宣称已读全文。真实 PDF 验收须安装并确认 `pdfinfo`、`pdftotext`、`pdftoppm`，检查按页原文和实际 PNG image blocks、尺寸、字节数与 SHA-256；只跑缺依赖负例或跳过真实 Poppler 用例，不构成 PDF 能力验收。

真实 stdio SDK 测试还检查原文工具经 sampling loopback 返回可用文本、官方 `toolUse`/`endTurn` 结束原因、只声明 basic sampling 时拒绝需要 `sampling.tools` 的委托，以及图像委托明确 `unavailable`。团队用例验证结构化 `handoff_payload` 的继承/覆盖/清空、`max_parallel` 默认 4 且范围 1–16、排队仍为 pending、启动前 deadline、部分失败保留与 stage 阻断。这些测试中的模型响应为确定性 fixture；通过不证明真实宿主连接、模型研究质量或正在运行的外部进程会被队列 deadline 杀死。

交付验收必须区分传输和研究：后台变更使用稳定 `delivery_id`，`outcome_unknown` 不得自动重试，`finalizing` 等待项目锁释放，`committed` 只代表原响应已持久化。还须保留项目文件越界拒绝、本地主机审批、缺少 sampling 时 `unavailable` 等边界；本机脚本不是 OS sandbox 中的代码。上述本地验收不证明 ChatGPT Chat/Work 或 Claude 宿主已接通，tunnel/app ID 和对应宿主验收仍待用户配置。

可选：跑自动化测试。

```bash
pnpm -r test
```

委托 runtime 的故障恢复验收必须覆盖：派发前 intent、跨进程 compare-and-claim、transport 中断后的 `outcome_unknown` 停机、已提交结果的逐字节 replay、审批请求不写 completed checkpoint、根审批后重跑原 producer、root/direct/team 三个 journal namespace 的结构隔离，以及 denied/approval-resolver 批次的 underlying transport 零调用。MCP 子进程验收必须覆盖 ambient credential canary、authenticated proxy 不继承、generic explicit/required credentials、初始化失败、unexpected parent exit 与 timeout 后孙进程不再产生 sentinel、重连预算、timeout 后禁止重连，以及幂等 close。

如需联网 smoke，再显式开启：

```bash
HEP_LIVE_SMOKE=1 pnpm -r test
```

### 0.2 准备一个干净的数据目录

建议每次验收使用隔离的数据根。一次性检查可设置新的 `HEP_DATA_DIR` 或使用默认 scratch；如果结果需要后续验证或接续，应在工具调用中传入已初始化 nullius 项目的 `project_root`，使数据写入该 project root 的 artifact 子目录。

- `/Users/<you>/tmp/hep_data_test_001`
- `project_root=/absolute/path/to/external-project` -> `/absolute/path/to/external-project/artifacts/hep-mcp`
- `project_root` 按规范（解析掉符号链接后的）形式接纳，必须位于 nullius 开发仓之外；工具结果与报告里显示的是规范路径。本次调用实际使用的项目内目录必须经真实目录到达：工具调用使用 `artifacts/`、`artifacts/hep-mcp/` 与 `artifacts/hep-mcp/pdg/`，其中任何一级是符号链接（含悬空链接）时调用以 `UNSAFE_FS` 拒绝。

### 0.3 在 MCP 客户端里接入当前 domain MCP front door

当前公开 MCP contract 是本地 stdio 进程启动、tool `inputSchema`、有界 JSON/text 结果及显式请求的项目 PDF image content、没有 prompts。MCP env 里的路径是本地文件 / artifact / cache root，不是 URI/protocol 设置。Remote HTTP/OAuth、registry publishing 与独立 root MCP server 不属于当前验收面。

最小配置示例：

```json
{
  "mcpServers": {
    "hep-mcp": {
      "command": "node",
      "args": [
        "/absolute/path/to/nullius/packages/hep-mcp/dist/index.js"
      ],
      "env": {
        "HEP_DATA_DIR": "~/.nullius/hep-mcp",
        "HEP_TOOL_MODE": "standard",
        "HEP_DOWNLOAD_DIR": "~/.nullius/hep-mcp/downloads"
      }
    }
  }
}
```

**预期**

- 重启或刷新 MCP client 后，可以看到 `hep-mcp` 提供的工具。
- 某些客户端会把工具名 namespacing 成 `mcp__<serverAlias>__<toolName>`；务必以客户端实际显示的名字为准。
- 若 GUI 客户端报 `spawn node ENOENT`，把 `command` 改成 Node 的绝对路径。

### 0.4 `listTools` sanity check

当客户端看不到工具时，优先检查 `listTools` 是否返回合法 schema：

```bash
cd /absolute/path/to/nullius/packages/hep-mcp
node --input-type=module - <<'EOF'
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

async function check(mode) {
  const transport = new StdioClientTransport({
    command: 'node',
    args: ['dist/index.js'],
    env: { ...process.env, HEP_TOOL_MODE: mode },
  });

  const client = new Client({ name: `toolcheck-${mode}`, version: '0.0.0' }, { capabilities: {} });
  await client.connect(transport);
  const { tools } = await client.listTools();
  const bad = tools
    .map(t => ({ name: t.name, type: t.inputSchema?.type }))
    .filter(t => t.type !== 'object');
  await client.close();
  return { mode, tool_count: tools.length, bad };
}

const results = [];
for (const mode of ['standard', 'full']) results.push(await check(mode));
console.log(JSON.stringify(results, null, 2));
EOF
```

**预期**

- `standard` 模式工具数为 `47`
- `full` 模式工具数为 `51`
- `bad` 为空数组

### 0.5 可选依赖：Zotero / PDG

若要验收本地文献库或离线粒子数据，再补充：

- Zotero Local API：`ZOTERO_BASE_URL=http://127.0.0.1:23119`
- Zotero fulltext cache：`ZOTERO_DATA_DIR=/absolute/path/to/Zotero`
- PDG sqlite：`PDG_DB_PATH=/absolute/path/to/pdg.sqlite`

---

## 1. 基础连通性

### 1.1 `hep_health`

**调用**

```json
{}
```

**预期**

- 返回成功
- 能看到当前工具模式、基础配置或健康摘要
- 在已初始化的可写项目中传入 `project_root` 和 `check_inspire: false`，即使尚无 HEP 数据目录和下载目录，两个 `writable` 字段及 `ok` 也应为 `true`。检查后这两个目录仍应不存在。

## 2. 项目内输出目录

### 2.1 `hep_inspire_search_export`（写入项目内 `output_dir`）

先在开发仓外的临时目录执行 `nullius init`，作为 `project_root`。

**调用**

```json
{
  "project_root": "/absolute/path/to/external-project",
  "output_dir": "artifacts/runs/<run_id>/literature",
  "query": "pentaquark",
  "max_results": 5
}
```

**预期**

- `output_dir` 不存在时被创建
- 返回的 `export_path` / `meta_path` 是项目相对路径，指向 `output_dir` 下真实存在的文件
- `<output_dir>/external_api/` 下有本次调用的外部 API 请求/响应记录，`output_dir` 下另有 `inspire_search_export_<hash>_diagnostics.json`
- 返回的文件位置都是项目相对路径，不含 `hep://` URI
- 用同一 `output_dir` 原样再调用一次：被拒绝（提示文件已存在），且在任何 INSPIRE 请求之前；第一次写出的文件字节不变

### 2.2 `output_dir` 拒绝条件

分别用以下 `output_dir` 重复上一调用：

- 不传 `project_root`
- `output_dir` 等于 project root 本身（如 `"."`）
- 位于 `.nullius/`、`team/runs/` 或 `artifacts/hep-mcp/` 之下
- 路径中 project root 以下的某一级是符号链接（含悬空链接，无论指向何处）
- 相对路径用 `..` 走出 project root

**预期**

- 每种情况都被拒绝，且拒绝前不在项目内写出任何输出文件
- 调用中途失败（如 INSPIRE 返回畸形记录）时，`output_dir` 下不留下本次调用的任何文件（已建的目录可留下）；若清理失败，错误会写明残留：已发布的文件删不掉时，错误为 UNSAFE_FS，写明输出不完整并在 `files_left` 中列出它们（残留的暂存文件列在 `staging_left`）；只有暂存文件删不掉时，保留原错误并附 `staging_left`；无法识别的暂存文件在 `staging_path` 中给出；删除之后若无法刷盘，错误为 UNSAFE_FS 并列出 `unflushed_directories`
- 经 project root 的别名（例如指向同一目录的上层符号链接）拼写的绝对 `output_dir` 仍被接受，返回的仍是项目相对路径

---

## 3. 文献 / 数据工作流

批量取数时，交替使用两个临时项目根，检查各自的 HEPData 文件和 OpenAlex JSONL 仍能读出原摘要。比较表格多列时，连同各列的限定条件、单位及误差一起核查。验证 Zotero 的更新预览时使用模拟写入端，目标条目变更后应要求重新预览。

### 3.1 `inspire_search`

**调用**

```json
{ "query": "pentaquark", "size": 5 }
```

**预期**

- 返回受限数量的结果
- 可拿到 `recid` 或标识符用于后续调用

### 3.2 `inspire_literature`

**调用**

```json
{ "mode": "get_paper", "recid": 1833986 }
```

**预期**

- 数字 `1833986` 与字符串 `"1833986"` 应返回同一篇论文的元信息。超过 9007199254740991 的编号须以字符串传入。
- `lookup_by_id` 查询未收录的标识符时应返回 `NOT_FOUND`、`retryable: false` 和所查询的标识符。若只知道题名或作者，先用 `inspire_search` 找到目标记录。
- 纯数字标识符在文献库中查不到、但恰好是某条作者记录的编号时，仍返回 `NOT_FOUND`，但消息和数据应指明这是作者记录（BAI 与姓名），并提示改用 `get_author` 或 `get_author_papers`。
- `get_paper` 不需要 `size`
- `lookup_by_id` 语义上只传 `identifier`；agent 误带的 `size` 会被忽略，但不要主动附带
- `get_author` 语义上只传 `identifier`；agent 误带的 `size` 会被忽略，但不要主动附带

**作者查询（`get_author` 与 `get_author_papers`）**

依据的官方文档：

- [INSPIRE REST API 说明](https://github.com/inspirehep/rest-api-doc)：非文献端点（含 `/api/authors`）使用 [Elasticsearch query-string 语法](https://www.elastic.co/guide/en/elasticsearch/reference/7.1/query-dsl-query-string-query.html#query-string-syntax)（文献端点用的是 SPIRES 兼容语法，见[检索帮助](https://help.inspirehep.net/knowledge-base/inspire-paper-search/)）；每页最多 1000 条；带 `q` 时结果总数在 `hits.total`；每个 IP 每 5 秒 15 个请求，收到 429 后至少等 5 秒；`fields` 参数可裁剪返回的字段。
- [authors 记录的字段定义](https://inspire-schemas.readthedocs.io/en/latest/schemas/authors.html)：`name.value` 的格式规定为"姓， 名"，缩写后跟句点、不加空格，只有一个名字的记录也合法；`name.name_variants` 存放"正在使用的其他拼法、其他拉丁转写、姓与名的其他拆分"（"姓， 名"格式）；`name.previous_names` 存放曾用名（库里同时存在"名 姓"与"姓， 名"两种写法）；`name.numeration` 的取值为 Jr.、Sr.、I、II、III、IV、VI、VII、VIII。

`identifier` 可以是 BAI、作者记录编号（数字字符串，可带前导零）、INSPIRE 作者主页网址、ORCID 或姓名；姓名接受"名 姓"、"姓， 名"（不带逗号时也按"姓在前"读，见下）和带称谓后缀的常见写法（如"姓， 名， Jr."、"姓， 名 Jr."、"名 姓， Jr."）。预期：

- **以记录的"姓， 名"索引为准。** 姓名按 INSPIRE 的正式作者记录解析，记录的姓从哪里开始由它的"姓， 名"索引决定；占位记录（`stub: true`，INSPIRE 为只出现在署名里的姓名自动生成）一律不参与。
- **姓。** 输入的姓必须是记录完整的姓，按 INSPIRE 的习惯比对词（连字符视同词的边界），所以带空格输入的复合姓（"Lena Finch Hale"）仍指 "Finch-Hale, Lena"。带逗号输入时，逗号前的词必须恰好是记录的姓（"Hale, Lena Finch"、"David-Smith, John" 都不指任何人）；输入里带连字符的词是一个词，不会被拆到名和姓两侧。
- **名。** 名的部分从第一个词起对齐，输入的缩写可以对应记录里的全名，后面的名可以省略；反过来不行：索引里只存了缩写的记录，只有同样输入缩写才能命中。缩写不限写法，"M."、"M.E."、"K.-L."、"Kai-L." 都算；不带句点的大写字母串（"ZH"、"ZH."）既读作一个词、也读作逐个字母的缩写，多组这样的字母串彼此组合（"AL ME Smith" 可指 "Smith, Alice Louise Mary Elizabeth"），所以两种存法的记录都列为候选（后者第一个词元 "Kai" 已拼出，前缀查询保留 "Kai"）；没有句点的小写单个字母不算（如 "Pena y Pena" 里的 "y"，匹配时同样不能当作缩写），没有句点的大写单个字母算。
- **只有姓的读法。** 只有不带逗号且不含缩写的输入才可能被读作"只有姓"，且书写的词必须与记录的姓一致（"Cruz" 可指 "de la Cruz"；"Martin Rueda" 不是复合姓 "Martin-Rueda"，"T. Hart" 不是 "'t Hart"）。
- **等于首选名。** 输入是记录的首选名时指代该记录：名与首选名的名逐词相同（名里的连字符与空格互换也算，所以索引把带连字符的名并存成一个词元——如 "Darrow, Kailen" 对首选名 "Kai-Len Darrow"——的记录，输入 "Kai Len Darrow" 仍能指到；缩写不算），姓则须由完整的词担任，并在首选名里处于同样的位置：在末尾，或不带逗号时在开头。这兼顾姓写在前的名字（"Sato Yuki" 对 "Sato, Yuki"），以及索引里有两个姓、只以第一个姓发表的记录（"Nolan d'Arcy" 对 "d'Arcy Reeve, Nolan"）。不带逗号的输入还按"姓在前"读（东亚名字的常见写法）：输入开头是姓的词、其后是名（缩写可对应全名、后面的名可省略），对应索引里正是这个"姓， 名"拆分的记录（INSPIRE 里大量记录没有首选名，只能靠索引判断），或首选名里姓在末尾、名在开头的记录（"Lang Wei" 指首选名 "Wei Lang"、索引 "Lang, Wei" 的记录）；两种读法所指的记录都列为候选，所以同一个输入不会只因一条记录按另一种读法成立就被判为唯一；仅凭"姓在前"读法才唯一的解析，`note` 会注明这一读法，供调用方核对。带逗号时，逗号前的姓必须是首选名末尾所含记录姓氏的完整跨度，所以 "Yuki, Sato" 不指 "Sato, Yuki"，"Rueda, Jose Martin" 也不指 "Martin Rueda, Jose"；把中间名与姓连写成复合姓的 "John David-Smith" 不指 "Smith, John David"。
- **已知局限。** 索引把带连字符的名并存成一个词元、而输入又把其中一段缩写时（"Kai-L. Darrow"），任何精确查询都够不到该记录，而第一个名已拼出时不按姓检索，于是如实返回未找到；此时请用 BAI、记录编号，或按首选名原样输入。
- **后缀。** 按 `name.numeration` 的取值，姓名末尾的 "Jr."、"Sr."，以及大写且不带句点的罗马数字（"I"、"II"、"III"、"IV"、"VI"、"VII"、"VIII"）不参与比对，也不进入查询；候选里以 `numeration` 给出记录自己的后缀，同名的 Jr. 与 Sr. 得以区分；逗号前的姓氏段和孤立单词永不当作后缀，"Ii" 保留为真实姓氏，带句点的 "I." 是名的缩写而不是后缀。
- **姓名变体与曾用名。** 每个对索引的短语查询都用 ` OR` 同时询问 `name.name_variants` 与 `name.previous_names`，每个对首选名的短语查询也用 ` OR` 同时询问 `name.previous_names`（均不增加请求数），重音查询也询问这两个字段。带逗号的条目只按索引格式比对（避免把姓在前误判为名在前）；匹配变体或曾用名时，`note` 分别注明匹配的是姓名变体还是曾用名（而不是索引名）。
- **重音与转写。** 字段短语查询按原样保留重音，所以当输入至少包含两个非缩写词（且不超过 8 个词）时，在字段形式之后发一条把可能带重音的字母写成 `?` 的 query-string 查询（`?` 匹配任意一个字符；连字符拆出的各段及各词均用 AND 连接、每组加括号，索引、姓名变体与曾用名三个字段用 ` OR` 并在同一次请求里，例如 `name.value:((M?k?) AND (D?????)) OR name.name_variants:((M?k?) AND (D?????)) OR name.previous_names:((M?k?) AND (D?????))`），按文档允许的最大页 1000 条读取，并只用 `fields` 取编号、占位标记、姓名和标识符；被它指代的记录随后读全，至多读将被列出的 20 条，且用一次按记录编号的请求（`control_number:(… OR …)`）完成。同一个名写成连写、空格或连字符在 INSPIRE 里是不同的词元（"Zhenhao" 是一个词，"Zhen-Hao" 是两个词），因此另外发精确短语查询双向覆盖：既把带连字符或相邻空格的名合写成一词，也把 5 到 8 个字母的单个无连字符名在每处可断位置写成空格（带逗号时只改名、绝不拆姓；每批至多 12 对短语用 ` OR` 合并成一次请求、至多 2 批，同时询问首选名、索引、变体与曾用名），带连字符、空格或连写且无首选名的记录由此双向取回，且不把通配查询放大到截断。重音查询是穷尽的：未被截断时，存储重音或断词方式与输入不同的唯一记录照样判为唯一；`note` 里"存储的重音与输入不同"一句按 NFC 规范化后原拼写与去重音折叠结果比对判定（纯 ASCII 的空格/连字符分词或缩写差异不会误报重音不同）。输入含 ß、ø、ł、ı、đ（写作 dj）等字母或重音时，每种查询形式还会再发去重音的 ASCII 拼写；全都可带重音的词保留首字母，以免退化成对任意等长词的匹配。单词（裸姓或带缩写的姓，如 "Halden, E."）不发通配查询：常见姓的单词通配查询一次要数秒且必然被截断，Elasticsearch 文档也警告通配查询代价很高。
- **查询顺序。** 先发各切分下"姓， 名"的精确形式（从末词的姓开始，每个都附带姓名变体），再发首选名，再对含缩写的切分发连续前置全名对应的"姓， 名"前缀查询（不跳过缩写拼后面的词），不带逗号时再按"姓在前"的各切分发逆序的首选名查询与逆序的"姓， 名"查询（"Darrow Kai-Len" 会问 `name.preferred_name:"Kai-Len Darrow"`，所以索引把名并成一个词元的记录也能取回；"Smith J." 会问 `name.value:"Smith, J."`），再把整个输入当作姓查一次，最后发重音查询和断词短语查询。这些精确形式全部发完，其中某个被截断只是使结果不能判为唯一。按姓检索是否进行，对两种读法分别判断。"名在前"读法的首个名是缩写（或只输入了姓）时，查该读法下的各个姓读法。"姓在前"读法里姓后面的名以缩写开头时，若此前一无所获、或已有按这一读法找到的记录，再查该读法下的各个姓读法（"Zhou Z.H." 会查 "Zhou"，所以索引里把名拼出来的 "Zhou, Zhen-Hao" 也能进入候选；索引里恰好存着同样缩写的记录，不会把拼出全名的同类记录藏起来）。若"名在前"读法已经找到记录，就不再为"姓在前"读法按姓检索：那个"姓"常常同时是个常见人名，记录超过 100 条而被截断，会把本来唯一的名字变成不唯一。留下的空档是：这种情况下不检查"姓在前"读法下把名拼出来的记录。读法都从最长的姓开始，每种读法查首选名和"姓， 名"两种形式，直到某个读法被截断。两种读法的首个名都已拼出时（含 "Kai-L. Darrow" 这类首段已拼出的连字符名）不做按姓检索。
- **截断与结果。** 字段查询匹配记录超过 100 条、重音查询超过 1000 条即为截断，`note` 里写明实际被截断的位置。只有一条记录被指代且没有任何查询被截断时返回 `resolved: true` 和 `bai`；多条或有截断时返回 `resolved: false`、`ambiguous: true`、`candidates` 列表（含单位、导师和 `paper_count`；至多列 20 个，`omitted_candidates` 给出未列出的数目，`note` 说明总数），且**不含** `bai`；一个都没找到时返回 `NOT_FOUND`，被截断时说明是在哪一上限之内。同一姓名对应多位真实作者时，不得替调用方选定其中一位。仅凭"姓在前"读法才唯一的解析，`note` 会注明这一读法，供调用方核对。
- **条数上限。** 每类查询形式至多 16 条，单次姓名查找的作者检索查询硬上限为 24 次（与输入词数无关；若命中仅取精简字段的候选，末尾还会多发至多 1 次 `control_number:(…)` 批量补全请求，另对 ≤5 个候选各发 1 次文献计数请求），按姓的读法至多 3 种；超过 8 个词的输入只按末一个词和末两个词作姓来读，并跳过通配与拆合词查询。客户端按文档规定的每 5 秒 15 个请求限速，收到 429 后至少等 5 秒再重试。
- `paper_count` 来自文献库按 BAI 的检索总数；候选超过 5 个时不取计数并给出说明。结果中不再出现凭空生成的 `stats`。
- `get_author_papers` 列出该 BAI 署名的文献，`size` 默认 25，不另发计数请求；记录是 INSPIRE 自动生成的占位记录（`stub: true`）时，`author.stub` 与 `warning` 会说明其 BAI 汇集了该署名的所有论文、可能属于多人；姓名未能唯一解析时返回 `INVALID_PARAMS`，`data.candidates` 列出候选、`data.note` 给出原因（含截断）。
- `inspire_search` 的查询串里出现独立的作者记录编号（支持 INSPIRE 文档中的作者算符 `a:`、`au:`、`author:`、`fa:`、`first-author:`、`firstauthor:`、`ea:`，不区分大小写，允许前置 `+` 或 `-`，零填充会被去掉，最多 12 位数字）时，先解析成 BAI 再检索。引号内的文本不改写：双引号内是短语，单引号内按 INSPIRE 文档的说明是子串检索的检索串，二者都是独立的检索内容；用反斜杠转义了引号的 `t:'O\'Brien a:123'` 同样不算短语结束（短语内的反斜杠转义下一个字符，引号本身也算）、其他非作者字段（`recid:`、`ac:` 等）、名字里的撇号（如 O'Brien）都不影响改写；作者字段里以撇号开头的姓（`a:'t Hart and a:123`；帮助页列出的作者算符 `a`、`au`、`author`、`fa`、`first-author`、`firstauthor`、`ea`，大写与 `+`/`-` 前缀同样适用）之后的作者编号照常改写，INSPIRE 也把它读作姓而不是短语；后面紧跟连字符、斜杠或冒号的数字（如 `a:0000-0002-7752-6073`）不当作记录编号，也不产生警告；每个查询最多解析 5 个不同的编号，解析结果在缓存有效期内复用；编号指向 INSPIRE 自动生成的占位记录时不改写（其 BAI 汇集的是同一署名的所有论文，可能属于多人），保持原样并返回 `warning` 说明原因、给出该 BAI，由调用方决定是否用 `a:<BAI>` 检索；未能解析时保持原样并返回 `warning`，该警告与"结果超过一万条"的警告同时出现时都保留。
- 只有 `lookup_by_id` 和 `get_paper` 这两个单条查询会在文献库查不到数字编号时去探一次作者记录；批量解析工具保持每个编号一次请求。
- `arxiv_search` 与 `arxiv_get_metadata`：429 返回 `RATE_LIMIT` 且不在调用内重试；404 或 arXiv 返回 0 条结果时返回不可重试的 `NOT_FOUND`，其余非 408/429 的 4xx 客户端错误返回不可重试的 `INVALID_PARAMS`；arXiv 的 HTTP 5xx 与 408 返回可重试的 `UPSTREAM_ERROR`（不是 `INTERNAL_ERROR`）；一次检索的总预算默认 20 秒（`ARXIV_SEARCH_TIMEOUT_MS`），带日期过滤时的回退探测只使用剩余预算，排队等待节流窗口的时间也计入预算，预算覆盖到正文读完（响应头到了而正文停滞时同样在预算内结束；只对成功的应答读正文，错误应答直接按状态码报告，无正文的状态码原样返回）；仅当剩余预算至少 5 秒（或配置总预算不足 10 秒时至少剩余一半）才发回退探测，探测在自己那份预算内未获答复时报告主请求的结果，而不是探测的超时。
- `@nullius/shared` 的 `SerialIntervalGate.acquire(signal, onAbort)` 与 `SerialTaskQueue.run(fn, signal, onAbort)`：带信号时，排队中和轮到后等待时都能中止，轮到时会复查是否已中止；已中止的调用不占名额；排队中中止的调用把位置让给后继的时机不早于其前驱结束，队列保持串行。不带信号的调用行为不变。
- 数字类型的 `identifier`（如 `123`）对这两个模式都应返回 `INVALID_PARAMS`，编号须以字符串传入。

### 3.3 `inspire_topic_analysis`

**调用**

```json
{ "mode": "timeline", "topic": "<topic>", "time_range": { "start": 2020, "end": 2025 } }
```

**预期**

- 只接受 `timeline`、`evolution`、`all`；`emerging` 和其评分参数已移除。
- 返回有界元数据摘要，样本及查询状态应按 [source-access 契约](../packages/hep-mcp/README.md#research-judgment-and-source-access) 核对。论文数量、样本引用数和按引用排序的记录不构成科学质量、新颖性或优先权判断。

### 3.4 stateful literature workflow consumers

这部分不是 MCP 工具，而是当前真实存在的高层 workflow consumers：

```bash
nullius workflow-plan \
  --recipe literature_landscape \
  --phase prework \
  --run-id 20260502-m0-r001-bootstrap-prework-r1 \
  --query "bootstrap amplitudes" \
  --topic "bootstrap amplitudes"
```
先在目标外部 project root 执行 `nullius init`，然后在该 root 内或通过 `--project-root` 调用。这个推荐的公开 stateful front door 会直接通过 `@nullius/literature-workflows` 解析 checked-in workflow authority，并写入 `.nullius/state.json#/plan` / `.nullius/plan.md`。有意义的外部研究运行应显式传入 safe、sortable、readable 的 `--run-id`；如果省略，派生的 `<recipe>-<phase>` 只作为 planning placeholder。

轻量研究头脑风暴/收敛入口使用同一 front door：

```bash
nullius workflow-plan \
  --recipe research_brainstorm \
  --run-id 20260502-m0-r001-bootstrap-r1 \
  --topic "bootstrap amplitudes"
```

`research_brainstorm` durable harness 持久化上述内容的步骤和 artifact hints；brainstorm context、candidate angles、screening matrix、single recommendation 与 `next_contract` 正文由宿主撰写。`.nullius/state.json#/plan` 是机器 SSOT，`.nullius/plan.md` 只是派生 read model；`next_contract` 可以建议后续 recipe，但不会自动启动重流程，也不依赖 host-native thinking process。它是 planning-only harness：持久化的 `research_brainstorm.*` step tools 是 handoff authority，不是内置 runnable tool chain。它不是 idea-engine、不是 full research-team、不是新的 root front door。

> Maintainer / eval / regression only:
>
> 旧的 provider-local Python parser 已删除；maintainer/eval/regression proof 现在改由 lower-level checked-in coverage 提供：
>
> `pnpm --filter @nullius/literature-workflows test -- tests/resolve.test.ts`
>
> `pnpm --filter @nullius/orchestrator test -- tests/nullius-cli.test.ts`

**预期**

- `nullius workflow-plan` 仍是唯一 installable public high-level literature entrypoint
- 三个 checked-in recipe 必须同时通过 runtime Zod 与完整 Draft 2020-12 JSON Schema 校验；`task_kind` 为真实 step 契约的一部分。`workflowRecipes.test.ts` 使用 Ajv 校验完整对象，不能只通过 `anyOf` 分支后跳过父级约束。
- 解析只证明固定步骤、参数替换和 capability/tool 映射。`research_brainstorm` 的五步均为 planning-only；plan/artifact hints 的存在不证明研究内容已生成，也不证明 provider 已配置、来源已阅读或后续 record IDs 已从搜索结果接入。
- lower-level checked-in runner / resolver / front-door coverage 仍能证明 `literature_gap_analysis` recipe、seed-search 解析、analyze-step wiring 与 live CLI truth
- literature saturation contract 还应保留覆盖每个 declared query 的有界 provider request/page-or-cursor/continuation 账本（known total 完整、末次 continuation exhausted）、逐候选 discovery/disposition、逐 core source bibliography reconciliation、exact-SHA archived canonical-identity provenance 与 coverage-debt 语义、每个 reconciliation candidate 的 source-text method-screening disposition，以及 source-grounded method-family audit/citation-graph coverage；展示 URL 只有在同时是已归档 canonical id/alias 时才参与 identity join；两个 summary receipt 必须绑定同一个 project-root-bounded exact-SHA ledger，并由 writeback 从详细内容重算，缺少任一项时不得把 bounded traversal 的停止状态提升为 `saturated`
- `research_brainstorm` durable harness 通过同一个 entrypoint 验证 harness-step 解析、artifact hints、state plan 与 read-model 恢复；它记录后续 handoff 的步骤和产物提示，contract 正文由宿主撰写，但不自动启动重流程

---

## 4. 本地 reference providers

### 4.1 `zotero_local`

**调用**

```json
{ "mode": "list_collections", "limit": 5 }
```

**预期**

- 若 Zotero Local API 可用，应返回本地 collections

### 4.2 `pdg_info`

**调用**

```json
{}
```

**预期**

- 若 `PDG_DB_PATH` 已设置，应返回本地 DB 与 artifacts 目录信息

### 4.3 `pdg_find_particle`

**调用**

```json
{ "name": "electron", "limit": 5 }
```

**预期**

- 返回候选粒子列表

---

## 5. 常见排障

- 工具看不到：先做 `pnpm -r build`，再跑上面的 `listTools` sanity check
- 找不到输出文件：先确认 tool call 是否传入 `project_root`（写文件的工具还需 `output_dir`）。有 `project_root` 时，下载与缓存在 `<project_root>/artifacts/hep-mcp`，写文件的工具输出在 `output_dir`；没有时检查本轮 `HEP_DATA_DIR` 或默认 scratch 根。`HEP_DOWNLOAD_DIR` 只对非 `project_root` scratch/override 模式生效，且必须位于 HEP data root 之内
- GUI 客户端找不到 Node：把 `command` 换成 Node 的绝对路径
- 想看 generic lifecycle state：不要从 `hep-mcp` 猜，直接使用 `nullius status --project-root ...`

---

## 6. 相关文档

- [`README.md`](../README.md)
- [`docs/PROJECT_STATUS.md`](./PROJECT_STATUS.md)
- [`docs/ARCHITECTURE.md`](./ARCHITECTURE.md)
- [`docs/TOOL_CATEGORIES.md`](./TOOL_CATEGORIES.md)
- [`docs/URI_REGISTRY.md`](./URI_REGISTRY.md)

新项目运行统一位于 `artifacts/runs/<run_id>/`，team/draft 执行记录放在其 `research_team/` 子目录，来源记录盖章在父 run 上。旧 `team/runs` 保留为只读证据，状态、列表、索引和导出使用其原位置，不改写来源、有效性或结果引用；`init --runtime-only` 可重新连接而不移动证据。同名编号明确报告歧义，不可读历史位置报告为不可用，不阻断无关的可读记录。`inventory_run_relocation.py --fixture-root <匿名fixture> --source-manifest <哈希清单>` 只盘点已固定输入的引用、冲突与未解决绑定，没有 apply 模式。独立 reviewer 快照排除所有轮次的执行 payload 和工作区树，保留生产输入；读取仅允许自己的声明输出前缀。历史报告与裁决保留给协调者。`team/LATEST*.md` 与 `artifacts/LATEST.md` 只提供导航。

Carrier ownership checks must cover direct and reverse pointer aliases before any navigation write. Existing `PROJECT_INDEX_AUTO` blocks are unmaintained historical observations; test that helper execution preserves their exact bytes. Live `init --help` must match preserve-existing refresh behavior.

Historical run admission is covered by `packages/orchestrator/tests/run-history-reading.test.ts`: original paths and bytes, origin/validity/result selection, both run export/list surfaces, runtime-only reconnect, scoped unavailable paths, duplicate IDs, and refusal of historical execution writes. Python research-team tests cover historical round discovery and canonical write admission.

Notebook integration regression checks:

```bash
pnpm --filter @nullius/orchestrator exec vitest run tests/notebook-result-links.test.ts tests/notebook-run-links.test.ts tests/notebook-current-state.test.ts
python3 -m pytest -q skills/research-team/tests/test_convergence_registration_gate.py
```

These include adopted results with only an automatic table, unclosed comments,
raw HTML inside quotes/lists, visible links at paragraph/heading boundaries,
literal artifact filenames containing `%` or `?`, wrong-file URI matches, and
headline convergence without a human rewrite. These link tests establish
structural navigation only.

The notebook guidance drift checks compare generated project instructions, active
team inputs, rendered adjudication guidance, public budget descriptions and CLI
help against executable review defaults. They
include controlled outdated-limit and incomplete-original-review regressions.
Public init, refresh preview, refresh and runtime-only refresh must preserve
custom `AGENTS.md` and host instructions byte-for-byte, including modes and CRLF.
The [existing-project update](QUICKSTART.md#updating-existing-project-guidance)
uses a separate template preview and explicit merging.

```bash
pnpm --filter @nullius/orchestrator exec vitest run tests/notebook-review-guidance.test.ts tests/notebook-review-batches.test.ts
python3 -m pytest -q packages/project-contracts/tests/test_scaffold_contract.py packages/project-contracts/tests/test_scaffold_preserves_user_contract.py
python3 -m pytest -q skills/research-team/tests/test_notebook_capacity_prompt_drift.py skills/research-team/tests/test_build_adjudication_response.py
```

Content-review acceptance checks must additionally cover real reviewer dispatch,
bounded original-text calls under one hard budget and no automatic retry, full UTF-8 notebook
snapshot identity for all original content, declared dependency hashes,
and edits not represented by a commit. A report needs complete per-section
coverage and source-anchored reasons on derivations, logic, notation, definitions,
assumptions and conventions. Include missing, partial, failed, unavailable,
invalid and stale reports as negative controls; changing either the notebook
or a dependency must invalidate current acceptance while keeping history readable.

User-notebook regression coverage must execute real init, reconnect, stamp,
result adoption and validity commands while checking that user bytes and modes
are unchanged. Historical blocks never supply authored evidence links. Confirm
Chinese and dated scientific notes need no hidden stamps or English tokens, while
missing current artifacts, invalid current results and stale or incomplete reviews
still prevent closeout. Void a referenced auxiliary run after an accepted review:
check and fold must refuse its old acceptance. A fresh review can assess historical
failure discussion, and an unrelated run event must not force another review.
Cover single-call, batched and resumed paths; controlled reviewer fixtures establish
transport and acceptance boundaries, not real-model scientific judgment.

Include notebooks individually above 1 MiB, recursively linked text files
individually below that size with a larger total closure, UTF-8/formula boundaries,
late missing derivations, distant conflicting definitions, omitted original
intervals or joint coverage, and changes during or after execution. Verify whole
raw stdin delivery and the complete-original joint packet separately from actual
model recognition. Test small and batched capacity/compaction refusal, storage
and call shortfalls, honest pending scopes and immutable resume. For independent
verification, execute the runner and final consumer: same/similar sound methods
with genuine independent construction can count, while contaminated different
methods, original-code reruns, relevant defects and checkbox-only evidence cannot.
An explicit different-method risk condition needs source-grounded risk evidence,
not different hint labels. Keep the minimum two-independent-evidence floor.

Default `notebook check` must report `structure` and `content_review` separately
and fail unless both pass for the current version. `--result` may only narrow
links, never full-text coverage; `--structure-only` may succeed for navigation
without granting closeout. File/engine convergence must consume the same current
review. Status/current reads must not launch a reviewer or fail merely because
content acceptance is absent. Fixtures and mocked dispatch test these contracts;
they do not establish scientific correctness or substitute for executing a real
reviewer on a research notebook.

In the default recursive profile: Valid UTF-8 text remains text regardless of size; ordinary Markdown evidence links are discovered
recursively; explicit `"nullius-navigation"` link titles declare navigation only. Binary or invalid UTF-8 linked files are immutable `opaque_links`
snapshots and hash locators, not read evidence. Every opaque path/hash needs a
specific `opaque_sources` assessment; a required unread source prevents acceptance.
Notebook and explicit dependencies require strict UTF-8 and LF or CRLF endings.

The complete material is frozen before review. Storage (`--snapshot-bytes`,
default 512 MiB; `--max-files`, default 256) is separate from each request's
`--context-bytes` and configured backend `--context-tokens` window (default
200,000 tokens, with instruction/output reserves). Default request bytes use a
conservative token upper bound. A larger explicit byte packet requires captured
backend token usage when that bound exceeds the window; missing capacity evidence,
observed backend compaction or delivery failure supplies no acceptance.

In that recursive profile, larger materials use original UTF-8 intervals with adjacent original context,
followed by a joint audit receiving the COMPLETE original notebook and text
dependencies. All intervals and the joint audit must be complete and fresh;
selected quotations or summaries cannot replace this original input. The default
execution budget is 1200 seconds and 64 calls (`--timeout-secs`, `--max-batches`),
with one attempt per call and no automatic retry. Shortfalls expose total frozen
material, pending intervals and joint scope, the reason and a resumable command.
An unfinished intake reports discovered material and incomplete dependency
enumeration. `--resume <run-id>` creates a new run, revalidates original receipts
and material identity, retains explicit dependencies and storage budgets, and
never rewrites old evidence. If the full joint input does not fit the backend,
raise an available backend's request budget or leave the review incomplete.
Only tool mode `none` is accepted. Multiple batches are one semantic review;
they do not establish independent confirmations or a cross-family quorum.

With `--evidence-manifest <project-relative JSON>`, declared evidence uses a different material organization: the complete notebook and every declared primary text original are read, reference candidates remain explicit unread provenance until adjudicated, and the final integration receives the complete notebook plus canonical source-review evidence and byte-checked original excerpts. Every notebook section and primary interval must be covered. Every discovered reference is re-adjudicated; a necessary unread source or additional-context request prevents acceptance. This profile never claims the entire recursive history was read. Real tool-mode-none execution, capacity evidence, freshness and immutable history requirements still apply.


Converged folds invoke the same unscoped `nullius notebook check --json` required
for final file closeout. `none` declarations and a missing launcher grant no
exception. `--result` is a scoped structural diagnostic; it cannot substitute for
the full default check, whose structural scope includes every current result.

Negative controls must cover a converged fold with `none` declarations, a missing
launcher, and an otherwise linked selected result with an unlinked current result
outside the selector. Opaque-source controls must cover missing assessments,
path/hash mismatches, required unread sources, manifest staleness and both size
limits; pinned binary bytes alone must never count as semantic coverage.

Exercise the real audited `files_written` path: accepted source must match the member's complete original output, and arbitrary preseeded code must reject. Test neutral packet selection in ordinary team modes, missing-packet refusal, exact original bytes in both member stages and contamination through a later allowed read. A route label supplies no blindness judgment. Multi-judge tests must use independently worded, source-valid complete assessments and reject approvals assembled from partial axes or different lane sets. Unconverged results retain diagnostics but publish no agreed answer. Reproduction assessments must be newly executed by the gate, with capacity bound to the same successful original request and report; imported or foreign failed receipts cannot pass.

Capacity evidence requires an adjacent runtime observation of the actual successful invocation, including requests that fit the conservative byte bound. The local runtime binds the complete original request, actual report locator, working directory and captured bytes using its host authority; recalculating project artifact hashes cannot create that observation. Verification trusts the runtime and owning OS account, and does not authenticate provider truth or scientific correctness. Historical unsigned records remain readable, but cannot supply new capacity acceptance; they are never retrospectively signed.

Interrupted notebook reviews resume in a fresh run from immutable intake and batch checkpoints, retaining original bytes and rechecking current material. Only completed, fresh, runtime-observed primary interval receipts can be reused; the selected profile’s final audit is always executed again. Missing closure, stale sources or incomplete operations remain unavailable or incomplete. Member reproduction evidence requires an authenticated actual producer episode and the complete source/data inputs bound to the executed command; declared inputs and bounded static discovery do not prove arbitrary filesystem activity.

Runtime observations bind the actual report location, so copying signed capture bytes cannot authenticate a new invocation elsewhere. Member episodes freeze every observed file into durable original storage before publication; successful workspace cleanup preserves subsequent verification. Records lacking these bindings remain readable and unavailable for new acceptance.

Member origin trusts the configured runner and owning host runtime: the complete runner bytes are recorded, but no runner allowlist or provider attestation is claimed. Offline or injected host execution establishes a local process/callable observation; actual provider capacity evidence requires the corresponding CLI capture. For an eligible full-access candidate, the canonical team cycle performs one fresh source assessment at final convergence with the configured assessor request/execution budgets. Postflight retains structural and isolation checks. The final consumer accepts only its current checker subprocess stdout and exit status, never a stored diagnostic verdict; each later eligible convergence check executes a fresh assessor again.

The owning account can read the authority key, including code executed by a member under that account; this authenticates against non-executing artifact tampering, not hostile same-account code. No OS sandbox or provider attestation is supplied.

The configured token window is frozen before the original reviewer subprocess starts and bound into its authenticated runtime observation. Changing historical window metadata cannot admit that receipt. Older observations without this policy remain readable and require a fresh execution for capacity acceptance.

Unmarked local directory links leave notebook dependency closure pending and prevent acceptance. A pure navigation link may use the Markdown title `"nullius-navigation"`: its local target must exist, but its content is not frozen or followed unless also linked as evidence or explicitly supplied with `--dependency`. The declaration stays visible in the complete original text and review inventory; a required unread source still prevents acceptance. The complete-original joint audit requires exact substantive original-byte anchors for every interval; a reasoning checkbox alone cannot supply coverage.

Research storage fixtures cover semantic classifications, aggregate admission, bundle content detection, duplicate index objects, zero-write inspection and byte-exact restoration. Run `python3 -m pytest skills/research-harness/tests/test_run_storage.py skills/research-harness/tests/test_storage_closeout.py` and `pnpm -C packages/orchestrator test tests/run-origin-foreign-paths.test.ts tests/validity-ledger.test.ts tests/traceability-stage3.test.ts`. See [Research output storage](RUN_STORAGE.md).

## Workflow evidence acceptance

Run the receipt/CLI tests, workflow policy tests and adapter tests when changing the execution-to-evidence boundary:

```bash
pnpm --filter @nullius/orchestrator exec vitest run tests/workflow-acceptance.test.ts tests/cli-run-workflow-acceptance.test.ts tests/cli-run-workflow.test.ts tests/cli-run-workflow-recovery.test.ts
pnpm --filter @nullius/literature-workflows test
python3 -m pytest skills/research-team/tests/test_workflow_literature_acceptance.py
```

These cases cover current committed-output identity, missing and unavailable evidence, explicit checker failures, partial/skipped execution, receipt substitution, changed plans/checkers/nested files and read-only freshness. A completed-plan recheck must issue zero provider calls. Fixture passes verify tooling mechanics; they establish no scientific result or semantic full-text reading.

## Instruction context checks

Research continuity and final-consumer assessment regressions:

```bash
pnpm --filter @nullius/orchestrator exec vitest run tests/task-brief-navigation.test.ts tests/notebook-run-links.test.ts tests/notebook-result-links.test.ts
python3 -m pytest -q skills/research-harness/tests/test_task_brief.py skills/research-harness/tests/test_task_brief_aliases.py skills/research-harness/tests/test_task_brief_restore.py packages/project-contracts/tests/test_research_continuity_guidance.py skills/research-team/tests/test_final_assessment_execution.py
python3 -m pytest -q skills/research-team/tests/test_check_project_charter.py
node scripts/check-independent-reproduction-anti-drift.mjs
```

These exercise explicit Current Status selection in file mode, hidden/history
exclusion, exact authored-body restoration, changed or missing inputs, path and
identity aliases, and read-only continuation without scientific acceptance.
Generated-guidance checks distinguish a scoped answer from project adoption,
result registration, notebook folding, report promotion and milestone closeout;
load-bearing claims retain their result-specific checks. The charter tests use
the actual canonical scaffold: meaningful reviewed goals pass without an optional
KB or commitments form, while missing goals and unreviewed status still fail.
Final-consumer fixtures require a fresh execution, reject stale or edited
diagnostics and preserve two independent confirmations. A later eligible check
must execute again. These are offline implementation checks, not model-quality
benchmarks. Research evaluations should compare scientific correctness, error
detection, completed work, continuity and total resource use on the same tasks.

Run `pnpm check:instruction-context-anti-drift` for the four compact skill entries
and scaffold `AGENTS.md`. Marked local references must exist inside their payload
root; missing, escaped, cyclic, symlink or invalid references fail. Unmarked dead
files cannot satisfy the science-contract locks. Entrypoint byte ceilings prevent
accidental re-expansion; they are maintenance limits, not universal model context
percentages. Notebook budget negative controls mutate the reachable guidance.

Run `python3 -m pytest skills/research-harness/tests/test_task_brief.py` for authored
body/mode preservation, explicit-source hashes, stale/missing sources, migration,
invalid metadata and path rejection. Byte freshness is distinct from content
verification. Scaffold refresh and public init tests preserve customized
`research_guidance.md` as well as `AGENTS.md` and host rules. The recovery read-order test checks both small startup navigation and preservation
of applicable constraints/original-source requirements. The brief helper help
requires an absolute project root. Copy-installed skills
must include referenced documents, the optional brief template and the standalone helper; symlink checks alone
do not verify this distribution surface.

### 阅读主报告和登记结果

从渲染后的报告打开验证证据、图表和根索引中的登记章节。当前指针和登记行须指向同一报告。
将结果路径分别换成带空格、字面百分号和井号的名称。在根索引点击相应结果，按路径分量解码一次，核对打开文件的 SHA-256。
把链接藏入代码示例、调换证据位置、给登记行添加第二个目标，应能区分不可用的记录。保留原件与历史版次，避免为了通过检查重写旧表。

## Idea selection and computation

After the workspace build, use `pnpm --filter @nullius/idea-engine test` for ranking, promotion and interruption recovery, then `pnpm --filter @nullius/orchestrator exec vitest run tests/idea-computation-contract.test.ts` and `pnpm --filter @nullius/project-mcp exec vitest run tests/research-loop.test.ts` for reviewed method execution. The latter includes a deliberately wrong result. These fixtures check admission and computation behavior. They cannot establish whether a scoring rule predicts research value.

## Run origin and archive regression

From `packages/orchestrator` run
`pnpm exec vitest run tests/result-origin.test.ts tests/export-evidence.test.ts tests/run-retry-preservation.test.ts tests/run-index.test.ts tests/traceability-stage3.test.ts`.
Check a directly recorded run without Git and an incomplete historical record,
changed and unrelated inputs, incomplete archives, and preservation of earlier
attempts. For transfer checks use a new destination and an empty extraction
directory as described in [Run storage](RUN_STORAGE.md).

For [A5 review](RUN_STORAGE.md#requesting-a5-review), run
`pnpm exec vitest run tests/final-conclusions.test.ts tests/a5-lifecycle.test.ts`
from the same package. Check that a complete sentence with linked evidence
can request review and that a missing original, an uncovered quantity or a
log from another check prevents approval. Rejecting a request must leave the
computation completed. A later failed check must preserve the decision and
remove its current support. Compare the exported `conclusion_events` and
matching integrity receipt with the recorded decision. A successful offline
check alone gives no evidence about later changes in the project.

### Reviewer dispatch and reproduction

From the source checkout, run `bash skills/research-team/scripts/validation/run_full_contract_validation.sh` and `python3 -m pytest skills/review-swarm/tests skills/derivation-verify/tests`. The shell scenarios use local stubs. Check report compatibility separately from independent execution. Exercise blocked routes and stale review inputs, agreement and dissent, approved upstream inputs, withheld answers, and both in-tolerance and mismatching sealed results. The plan and input format are documented in [member transport](../skills/research-team/references/member_transport.md).
