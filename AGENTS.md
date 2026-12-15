# Nullius Ecosystem — Agent Context

> 本文件是公开仓库中的根级 agent 规则 SSOT。更细的 maintainer 运营手册、tracker、review packet、执行 prompt 与并行排期材料仅保留在本地，不作为 GitHub 公开面的一部分。

## Read Order

1. 先读根级 `AGENTS.md`
2. 根级 `CLAUDE.md` 只是一个短说明加一行 `@AGENTS.md` 导入，不必单独读
3. 再按需要阅读对应 package 的 `README.md`、`docs/*`、源码与测试

## Stable Public Invariants

- `nullius` 是 generic front door 与长期 control plane；HEP 是当前最成熟的 domain pack，不是根产品身份。
- 项目尚未正式发布，默认允许 API、执行后端和新写入格式直接 breaking change；不要为旧 shell、旧 prompt 或旧执行后端保留 fallback、shim、compatibility backend。历史研究证据必须仍可在原位置读取、索引、引用和导出，保留原始字节、来源、有效性与替代关系；历史可读不授予重新执行或原地改写权限，不得仅因旧目录存在而拒绝整个项目。
- 已退役的 provider-local Python parser/package 不得重新获得 generic authority。
- 真实研究项目必须使用开发仓外部的绝对 `project root`；开发仓本身不是 real-project authority。
- 真实研究运行产物不得回流开发仓；repo 内 gitignored 工作区只能作为显式 maintainer fixture，不得伪装成 public 默认路径。
- Core 必须保持 domain-neutral。HEP 特定 prompts、heuristics、workflow 偏好、taxonomy、tool mapping 必须下沉到 domain/provider 层。
- 计算与验证能力按 task/capability-first 建模，不要把某个历史 backend、包名或工具链硬编码成唯一 authority。
- 禁止引入依赖历史上下文才能理解的长期命名，例如 `v2`、`new_*`、`legacy_*`、`W1/W2/...`。新抽象直接表达语义。
- 若获得人类授权执行 `git commit`，提交信息不要添加 AI co-author 标记。

## Public Repo Boundaries

- 公开仓只保留用户可消费的 front-door truth、稳定 contract、源码、测试和必要架构说明。
- maintainer-only 的 redesign plan、remediation tracker、implementation prompts、formal review packets、lane queue、local workflow notes，不应作为公开仓 surface。
- 当前公开根级文档以 `README.md`、`docs/README_zh.md`、`docs/QUICKSTART.md`、`docs/TESTING_GUIDE.md`、`docs/PROJECT_STATUS.md`、`docs/ARCHITECTURE.md`、`docs/URI_REGISTRY.md`、`meta/ECOSYSTEM_DEV_CONTRACT.md` 为主。
- `.serena/memories/architecture-decisions.md` 是仓库内允许跟踪的长期架构结论；其余 Serena memory 默认视为本地临时笔记。
- `CLAUDE.md` 在公开仓中只保留一个短说明加一行 `@AGENTS.md` 导入（Claude Code 的导入语法），给 Claude Code 与只识别 `CLAUDE.md` 的宿主用；规则一律写在 `AGENTS.md`，不得复制到 `CLAUDE.md`，也不得把 `CLAUDE.md` 做成符号链接。

## Working Norms

- 框架实现、工程规范与研究流程均服务于正确、可靠、高质量、高效率地完成科研任务。具体实现、阈值、检查时机和流程应依据实际问题、预期收益与适用的验证证据修订，并同步文档、实现和测试；不为遵守形式而增加无益拆分或重复流程。科研正确性、原始证据完整性、独立验证与适用的结果验收要求仍须满足，具体检查方式可以改进。
- 若本轮使用 Serena MCP，先在当前 worktree `activate_project`，随后 `check_onboarding_performed`；未激活前不要把 Serena 输出当 authority。
- 新开 lane 或进入已有 lane 时，先确认当前 `cwd`、worktree 与分支符合该 lane 指定目标；若不一致，先切换到正确 worktree/branch，再开始阅读、测试或编辑。
- 架构、LLM 能力、retrieval/reranking/evidence 策略或“某功能是否仍值得保留”的判断，应优先基于最新论文、benchmark、最佳实践和竞品实现，而不是旧记忆。
- 若需要参考外部 agent/assistant 的真实实现，可审查相邻本地仓，如 `../codex`、`../claude-code-sourcemap`，但只吸收与当前架构判断直接相关的源码级结论。
- 不要给非最佳建议。若存在多个可行动路径，默认只推荐当前阶段最收敛、最小风险、最符合既定约束的一条主路径；其余方案仅在最佳路径被证据阻塞、或用户明确要求比较时，才作为降级备选简短说明。
- 如果给出多于一个选项，必须同时分析各选项的适用条件、主要优点、主要缺点，以及为什么它不是当前最佳建议；不要把多个解释不充分的选项并列为等价路线。
- 对 public/front-door surface 的改动，必须同步检查根 README、中文 README、Quickstart、Testing Guide、Architecture、Project Status、URI registry、相关 package README，以及对应 drift/CLI tests。
- review 必须 source-grounded。可以使用多模型/多 reviewer，但 verdict 必须基于真实源码、调用链与验收证据，而不是 packet 摘要或 diff-only 判断。

## Minimum Acceptance Expectations

- 任何会影响 public/front-door truth、package authority 或 shared contracts 的改动，至少应补齐对应测试与 anti-drift 锁。
- 常用验收包括：
  - `git diff --check`
  - `node scripts/check-shell-boundary-anti-drift.mjs`
  - 受影响包的 targeted `pytest` / `vitest`
  - `pnpm -r build`
  - 若改动触及 `meta/schemas/`，必须运行 `pnpm codegen:check` 验证 `packages/shared/src/generated/` 与 `meta/generated/` 没有 drift；该检查需要本地已通过 `python3 -m pip install -r meta/scripts/codegen-requirements.txt` 安装 pinned `datamodel-code-generator` 与 `ruff`，加上 `pnpm install` 完成的 TS 依赖；CI 由 `.github/workflows/ci.yml` 装同一个 requirements 文件确保版本一致，否则不同 datamodel-codegen 版本会对同一 schema 产生 drift 的 Python
  - 若改动触及 `AGENTS.md` 或 `CLAUDE.md`，必须运行 `pnpm check:governance-sync`（或 `node scripts/check-governance-sync.mjs`）确认 `CLAUDE.md` 仍只是一个含单行 `@AGENTS.md` 导入的普通文件、没有复制任何 governance 内容
- 若改动触及 public CLI/help/docs truth，默认还要检查：
  - `packages/orchestrator/tests/nullius-cli.test.ts`
  - `packages/hep-mcp/tests/docs/docToolDrift.test.ts`

## Developer Runtime Refresh Rules

- 每个开发阶段完成后都必须至少重新构建并验证当前 CLI 入口：`pnpm -r build`，然后运行 `nullius --help`。本仓当前的常见本机安装形态是 `~/.local/bin/nullius` 指向 `packages/orchestrator/dist/cli.js`；只要 wrapper 目标未变，重新 build 后即可生效，不需要重新安装。
- 若改动影响 CLI 源码、CLI help、status/read-model、workflow-plan、orchestrator runtime 或 public front-door 行为，closeout 还必须用一个开发仓外的临时 project root 跑 `nullius init` 与 `nullius status --json` 烟测，并确认 `.nullius/HARNESS` 与 `.nullius/bin/nullius` 仍可用。
- 若改动影响 `~/.local/bin/nullius` wrapper 目标、repo 路径、Node 路径、package `bin`、或安装说明，必须刷新本机 wrapper 并重新运行 `nullius --help`；不要假设旧 PATH 入口仍指向当前 checkout。
- 若改动影响 `research-harness`、`research-team`、`markdown-hygiene`、`hep-mcp` 等 agent-facing skill source 或 skill metadata，必须区分安装方式：symlink 安装通常只需 `readlink` 验证仍指向本仓源文件；copy 安装必须重新安装/复制后再验证。不要把 Codex/Claude/OpenCode/Kimi/Cursor 中的旧 skill copy 当作已更新。
- 若改动影响 project-local launcher、`.nullius/HARNESS`、runtime-only init、或外部项目 reconnect 语义，必须在一个已有外部项目或临时 fixture 中运行 `nullius init --runtime-only`，再运行 `./.nullius/bin/nullius status --json` 验证接续路径。
- 若改动影响 scaffold templates，记住已生成的外部项目不会自动更新 `AGENTS.md`、`project_index.md`、`research_plan.md` 或 `research_contract.md`；需要迁移既有项目时，必须显式说明或执行迁移/refresh 步骤，不能只依赖新模板。

## Key Checked-in Authority

- `packages/orchestrator/`: generic lifecycle、bounded computation、workflow-plan front door
- `packages/shared/`: provider-neutral contracts / types / helpers
- `packages/*-mcp/`: domain/provider MCP surfaces
- `packages/idea-*`: idea-engine / idea-side runtime surfaces
- `meta/ECOSYSTEM_DEV_CONTRACT.md`: checked-in development contract SSOT
- `.serena/memories/architecture-decisions.md`: checked-in long-lived architecture decisions

## Review Guidance

- 按受影响源码与调用链评估职责边界、依赖及数据/控制流是否可追踪、关键不变量与失败路径是否可测试。文件行数只提供规模和变更上下文，不设硬上限、自动豁免或强制拆分；拆分应有降低耦合、澄清职责或改善测试的具体收益。行数报告成功不构成代码或科研验收。
- 对 substantive implementation lane，默认分配一个 source-grounded reviewer 与一个 verifier 作为独立质量保障；docs-only、纯机械改名、或显然微小且可由本地验证充分覆盖的改动除外。主实现责任仍由当前主 agent 持有，不得把判断与整合外包给 reviewer/verifier。
- 高风险 cross-package 或不可逆 public-surface 变更，优先按 [agents.json](docs/AGENTS_FILE.md) 选用可用的独立模型家族。派发前先核对用户禁用项，显式选型、重试、直接 runner 和 fallback 均不得绕过用户禁用项。模型名称取自当前配置，不照搬示例中的版本。
- 单席 review_one.py 使用配置中的 family 选择器时需加 `--use-project-config`，先核对项目覆盖与用户配置。仅对可恢复故障在预算内同模型重试。指定模型不可用时如实报告，不静默替换。
- `OpenCode workspace` 适合做 discovery；若需要可归档 gate verdict，可在 discovery 之后补 same-model embedded-source rerun。
- formal review packet 若触及 public/package/CLI/workflow/default-entry surface，必须带 front-door surface audit，并覆盖仍在陈述该 truth 的 live docs / locks / acceptance tests。

## Local-only Maintainer Materials

- 本仓的本地 maintainer 材料可以存在于 gitignored 目录或仓外备份，但不要把它们重新纳入公开 Git 跟踪。
- 若某项工作需要更细粒度的 lane plan、formal review packet、closeout tracker 或 branch/worktree queue，请在本地维护，不要把这些材料重新当作 public product docs。
- 从 public repo 移除的开发过程文件，默认迁到 `~/.nullius-dev/`，优先按 `trackers/`、`plans/`、`reviews/`、`prompts/`、`closeouts/`、`archives/` 分区维护。
- 开发过程暂存与验收运行的存储纪律：
  - 要保留的证据不得放在 `/tmp` 或 `$TMPDIR`；验收运行若用临时根，判词落盘后把要保留的部分转入 `~/.nullius-dev/` 并删除临时根，不留两份。
  - 隔离副本用 `git clone --shared --no-checkout` 或 `git worktree add --detach`，依赖目录用写时复制（APFS `cp -c -R`，Linux `cp --reflink=auto`）；不用 `--no-hardlinks` 全量克隆加整棵复制依赖目录。
  - 新一次重试只引用上一次的结果（路径 + 哈希），不整目录复制上一次；被观测的文件同一内容只存一份、各用例只记哈希，前后对比只在不同时记录差异，不做逐次的全量清单。
  - 测试临时文件由每次 vitest 运行的临时根管理（`<系统临时目录>/ntest-<uid>/`；通过即删，失败或中断保留，未中断且退出状态干净、一个测试都没跑而临时根为空的命令（如 `vitest list`）静默删除，其余保留的 7 天无改动、创建它的进程已结束、且带有本模块的来源标记时才清除；`NULLIUS_KEEP_TEST_TMP=1` 一律保留）；测试通过 `os.tmpdir()` 取临时目录，不把临时目录硬写到这个根之外。
