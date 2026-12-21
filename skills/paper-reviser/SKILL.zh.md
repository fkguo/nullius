---
name: paper-reviser
description: 面向学术论文（LaTeX 草稿）的内容优先逐句修订（通读理解 -> 逐句修订 -> 输出干净稿 + diff + tracked delivery 合同 -> 审核与查证清单）。
metadata:
  short-description: 论文逐句修订（LaTeX；干净稿 + diff + tracked）
---

# Paper Reviser（LaTeX；内容优先修订）

适用场景：
- 你希望像导师改论文一样，优先关注**表述是否正确/精确**（内容第一），
- 在尽可能保持原意与写作风格的前提下，改进逻辑结构与英文表达，
- 同时产出**干净稿**与**可审计的修订产物**（diff + tracked delivery 合同），
- 并生成需要**文献查证/进一步确认**的清单。

`research-writer` 由宿主 agent 负责科学阅读、选材、写作与交付，其 scaffold
只是空白格式模板。`paper-reviser` 面向已有草稿，在任何 LaTeX 模板下做内容优先
修订，保留 tracked changes 并实际调用 auditor。需要单独的论文评审时，按
[referee-review](../referee-review/SKILL.md) 委派独立宿主 agent 或使用
[review-swarm](../review-swarm/SKILL.md)。文档结构检查和 `--stub-models`
产生的 smoke 输出不能作为科学审稿证据。

## 输出内容

对 `draft.tex`，会写入一个输出目录（run dir），常见文件包括：
- `clean.tex`：干净稿（若是完整文档，会保留原 preamble，只修改正文）
- `changes.diff`：统一 diff（original → clean）
- `tracked.tex`：仅限完整文档，且只有真实 `latexdiff` 成功时才会生成
- `tracked_fragment_audit.tex`：仅限片段输入的审计视图，不能冒充有效 tracked delivery
- `changes.md`：逐条修改点 + 为什么改（rationale）
- `open_questions.md`：需要作者确认/外部查证的问题
- `audit.md`：独立审稿人视角的意见（含 READY/NOT_READY）
- `response_revision_audit.md`：简短审计产物，记录作者回复修改声明对应位置、tracked delivery 状态、clean/latexdiff PDF 是否验证，以及 correction-convergence 备注
- `verification_requests.md`：简单但重要 statement 的查证请求（含建议检索词）
- `verification_requests.json`：机器可读的查证任务清单（便于工作流编排；schema_version=1）
- `deep_verification.md`：由 `verification_requests.md` 驱动的“逐步不跳步”推导/数学核验（使用本地 `codex` CLI）
- `deep_verification_secondary.md`：可选：第二个独立推导/数学核验（`--secondary-deep-verify-*`；用于冗余交叉检查）
- 以及 `readthrough.md` / `risk_flags.md` / `run.json` / `trace.jsonl` 等辅助与可追溯文件

## 工作流（模拟人类导师）

1) **整体通读**（不重写）：先理解文章在讲什么、核心 claims、结构、符号与定义。
2) **逐句修改**：在全局一致性的约束下做 evidence-calibrated 修订（内容正确性优先，其次是英文，再其次是 LaTeX 排版）。
3) **独立审核**：指出过度断言、证据不足、缺引用、LaTeX 安全风险，执行 claim-strength audit、literature/novelty gate 与 response localization 检查，并产出查证清单。
4) **深度核验（Codex）**：根据 `verification_requests.md` 对关键推导/数学步骤做逐步检查（不跳步）。
   - 可用 `--secondary-deep-verify-*` 增加第二次检查。两个核验者都会看到候选稿的摘录。需要盲推导时，请把中性问题和原始输入交给 [derivation-verify](../derivation-verify/SKILL.md)。
5) **可选修复回合**：根据审核意见（audit + deep verification）小步修补并复审（由 `--max-rounds` 控制）。

## 输入模式：完整文档 vs 片段

工具会自动判断输入是否为完整 LaTeX 文档：
- **完整文档**：存在首个未注释的 `\\begin{document}`。
  - preamble 视为**只读**，只修改正文；
  - `clean.tex = 原 preamble + 修改后的正文`。
  - `tracked.tex` 只有在真实 `latexdiff` 成功时才算有效；若 `latexdiff` 缺失、失败或输出为空，必须 fail-closed / NOT_READY，不能退回 comment-only success。
- **片段**：没有 `\\begin{document}`。
  - 直接对片段全文进行修改。
  - 工具可以生成 `tracked_fragment_audit.tex` 作为审计视图，但它不是 `tracked.tex`，也不是有效 latexdiff delivery。

## 快速开始

先在 shell 里设置路径变量：

```bash
SKILLS_DIR="${SKILLS_DIR:-$(for r in "${CLAUDE_CONFIG_DIR:-$HOME/.claude}" "${CODEX_HOME:-$HOME/.codex}" "$HOME/.config/opencode" "$HOME/.kimi-code"; do [ -d "$r/skills" ] && echo "$r/skills" && break; done || true)}"
PAPER_REVISER="$SKILLS_DIR/paper-reviser"
RESEARCH_TEAM="$SKILLS_DIR/research-team"
```

### 1) 冒烟测试（不调用模型）

```bash
python3 "$PAPER_REVISER/scripts/bin/paper_reviser_edit.py" \
  --in /path/to/draft.tex \
  --out-dir /tmp/paper_reviser_out \
  --stub-models
```

冒烟测试无需安装模型运行器。`run.json` 以 `execution_mode=stub`、`stub=true` 标明模拟运行。模拟成功时写入 `simulation_passed=true`，模拟检查记为 `SIMULATED`，同时保留 `converged=false` 和 `scientific_review_eligible=false`。仅预检的 `execution_mode=dry_run` 也不产生审核证据。

### 2) 实际运行

先把下列变量设为项目允许的后端和模型。

```bash
python3 "$PAPER_REVISER/scripts/bin/paper_reviser_edit.py" \
  --in /path/to/draft.tex \
  --out-dir /tmp/paper_reviser_out \
  --run-models \
  --writer-backend "$WRITER_BACKEND" --writer-model "$WRITER_MODEL" \
  --auditor-backend "$AUDITOR_BACKEND" --auditor-model "$AUDITOR_MODEL" \
  --codex-model "$DEEP_MODEL"
```

每个启用的角色都须显式指定模型。写手和审核者的后端可选 `claude`、`gemini`、`codex`、`opencode` 或 `kimi`。安装 [review-swarm](../review-swarm/SKILL.md) 和所选后端的运行器。模型可直接使用 ID，也可使用解析到指定后端的 `family:<name>[:<tier>]`。脚本在派发前和每次调用时检查项目及用户 `agents.json` 的限制，默认从输入文件所在目录查找，也可指定 `--project-root`。重试与备用审核同样受限。

请为写手和复核者选择不同的模型。模型家族、方法和输入是否独立均须另行核实。可查看 `audit_routes` 了解实际调用的审核者。`converged` 只表示修订流程收敛。只有真实运行收敛且主要深度核验完成并通过，才会标记 `scientific_review_eligible=true`。仍须检查证据、适用范围和独立性。

常用参数：
- `--max-rounds 2`：初审后最多允许两轮修复和复审
- `--context-file evidence.md`：把外部查证的结论/引用以“只读上下文”提供给写手（见下一节）
- `--context-dir evidence/`：追加多个证据文件（*.md/*.txt，按文件名排序；便于编排/自动化）
- `--mode fast`：快速修订模式（跳过推导/数学深度核验；仍会跑写手+审稿人；并关闭 secondary deep verification）
- `--no-codex-verify`：跳过推导/数学深度核验（如果你在意物理/数学正确性，不建议）
- 用 `--fallback-auditor BACKEND --fallback-auditor-model MODEL` 指定备用审核者。
- 用 `--secondary-deep-verify-backend BACKEND --secondary-deep-verify-model MODEL` 增加一次逐步检查。
- `--codex-timeout-seconds 900`：`codex exec` 深度核验硬超时（秒）
- `--codex-timeout-policy stub|allow-secondary|fail`：超时处理策略
- `--force`：覆盖已存在的输出目录

稳健性说明：
- 审核器 END-only 容错：若 `AUDIT_MD` 只有 END 缺 BEGIN，工具会按隐式 BEGIN 尝试修复解析。
- 审核调用失败、无输出或无法解析时，先用同一模型重试一次。仍失败时只可启用显式指定的备用审核者。OpenCode、Kimi 和 Gemini 使用 `--no-fallback`。机器可读的核验清单缺失或无效时，修订不能收敛。没有待查事项时须显式给出空列表。
- 当全文长度和去注释后字节数的保留比例都低于 `--min-clean-size-ratio`，审核者须核查删节，给出 `CONTENT_PRESERVED: PASS` 和具体的 `REMOVAL_REVIEW`。空稿、缺失正文边界或擅改受保护代码块仍直接失败。
- deep verifier 超时可审计：超时且策略为 `stub` / `allow-secondary` 时，`deep_verification.md` 会写入 `VERDICT: NOT_READY` 和超时原因。
- full document 的 latexdiff delivery 采用 fail-closed：若 `latexdiff` 缺失、失败或空输出，run metadata 会写出 `tracked_delivery.status = not_ready`，`audit.md` 会被强制为 `NOT_READY`，且不会再伪造 `tracked.tex`。
- latexdiff repair/verification contract：这个 repo 内的脚本只会在 `run.json` 里记录 `tracked_delivery`、`repair_loop` 和 compile verification 审计状态；它不是通用 TeX 编译/修复 runtime。clean / latexdiff PDF 的实际编译、log 读取与有界修复，属于 use-time agent 在具体论文项目中的执行责任。
- 如果 use-time agent 没有真正跑 clean / latexdiff PDF 验证，`run.json` 就必须诚实保留为未验证（`not_run` / `not_ready`），不能假装成功。

## 查证闭环（推荐）

1) 先看 `verification_requests.md`，挑出关键 statement 做快速文献核验；
   - 若用于编排/自动化，优先使用机器可读的 `verification_requests.json`。
2) 把核验结果写成一个上下文文件（例如 `evidence.md`），包括：
   - 找到的参考文献（或 DOI/arXiv/链接信息），
   - 1-2 句说明为何支持/不支持该 statement，
   - 你希望在正文里采用的措辞边界（保守/强断言等）。
3) 重新运行并带上 `--context-file evidence.md`：

```bash
python3 "$PAPER_REVISER/scripts/bin/paper_reviser_edit.py" \
  --in /path/to/draft.tex \
  --out-dir /tmp/paper_reviser_out_r2 \
  --run-models \
  --writer-backend "$WRITER_BACKEND" --writer-model "$WRITER_MODEL" \
  --auditor-backend "$AUDITOR_BACKEND" --auditor-model "$AUDITOR_MODEL" \
  --codex-model "$DEEP_MODEL" \
  --context-file /path/to/evidence.md \
  --max-rounds 1
```

### 生成 research-team 查证计划（JSON）

为了让研究工作流更容易编排“文献查证”步骤，可以把
`verification_requests.json` 转成一个确定性的 `literature_fetch.py` 任务计划：

```bash
python3 "$PAPER_REVISER/scripts/bin/build_verification_plan.py" \
  --in /tmp/paper_reviser_out/verification_requests.json \
  --out /tmp/paper_reviser_out/verification_plan.json \
  --kb-dir verification/knowledge_base/literature \
  --trace-path verification/knowledge_base/methodology_traces/literature_queries.md \
  --arxiv-src-dir verification/references/arxiv_src
```

随后（通常在一个 approval gate 下）执行计划中的任务，把核验结论写成证据文件。
最后用 `--context-file evidence.md` 或 `--context-dir evidence/` 回灌再跑一轮修订。

## 关键合同

- Evidence-calibrated revision contract：不是默认保守，更不是默认加 hedge。证据支持时保留强表述；原文偏弱但证据足够时允许加强；只有证据不足、逻辑过头或文献不符时才削弱。
- 初读者根据原文和上下文判断 `DOCUMENT_MODE`。说话人身份不清时暂停修订。回复审稿人的文件中，审稿意见只读。审核者逐条对照修改声明、原稿改动及正文，填写 `RESPONSE_LOCALIZATION` 和 `LOCALIZATION_EVIDENCE`，给出各项声明的最短充分定位，或说明为何没有修改声明。交付前须核对这些依据。
- 每份审核只接受首行唯一明确的判词。失败调用不计通过。快速模式下未执行的推导检查记为 `SKIPPED`。
- Claim-strength audit + literature/novelty gate：novelty claim 需要 full-text 级别证据，不能拿 title/abstract/metadata-only 充数。
- Author color vs latexdiff color contract：作者颜色保留为独立语义层，diff 颜色必须区分，彩色段落中的新增/删除必须仍然可见。
- Correction-convergence contract：bounded repair 回合必须以最小充分改动消除 blocker，不能靠 silent fallback success 伪装收敛。

### HEP 文献核验（INSPIRE/arXiv）

对于高能物理及相关方向，推荐的实践闭环是：

1) 用 `research-team` 里已经实现的 `literature_fetch.py` 做 INSPIRE/arXiv 检索，并在需要时下载 arXiv LaTeX 源码：

```bash
# INSPIRE 检索（返回候选记录）
python3 "$RESEARCH_TEAM/scripts/bin/literature_fetch.py" \
  inspire-search --query "t:your topic AND date:2020->2026" -n 5

# 拉取某条 INSPIRE 记录（可选：写入 knowledge_base/ 下的笔记）
python3 "$RESEARCH_TEAM/scripts/bin/literature_fetch.py" \
  inspire-get --recid 1234567 --write-note

# 下载 arXiv LaTeX 源码（保存到 references/arxiv_src/<arxiv_id>/）
python3 "$RESEARCH_TEAM/scripts/bin/literature_fetch.py" \
  arxiv-source --arxiv-id 2101.01234 --out-dir references/arxiv_src
```

2) 快速阅读下载到本地的源文件（或 PDF），把核验结论写成一个 `evidence.md`（支持/不支持、为何、推荐措辞边界）。
3) 重新运行 `paper-reviser` 并带上 `--context-file evidence.md`，让写手在正文中落实这些核验结论。

如果你所在的代理环境里也提供了 `hep-mcp` / `@nullius/hep-mcp`，同样可以用它的 INSPIRE/arXiv 检索与源码下载能力来做查证；建议把“检索/下载”和“文本修改”分开，以便审计与复现。

## 范围与安全说明

- 工具**允许强化/新增 claim**，但前提是证据足够；这是 evidence-calibrated workflow，不是默认保守或默认加 caveat 的 workflow。
- 复杂计算的复现与验证**不在本 skill 范畴**；会以问题/查证请求的方式输出。
- LaTeX 安全属于 best-effort：工具尽量避免修改 verbatim 类环境（verbatim/lstlisting/minted/comment），但仍建议你最终编译检查。
- 这个 repo **不是**通用 TeX 编译/修复引擎。把 skill 用在真实论文项目时，agent 应该在该项目里实际跑 LaTeX 编译、阅读真实 log，并只做最小且可审计的修补（latexdiff options、preamble/macros、或最小后处理）。
- 工具一次只处理**单个 `.tex` 文件**。如果工程使用 `\\input{}`/`\\include{}` 多文件结构，建议逐个文件跑（或先拼接后再跑）；跨文件 label/引用会导致“孤儿引用”警告出现误报。
- 默认参数（按需覆盖）：`--encoding utf-8`、`--min-clean-size-ratio 0.85`、`--max-rounds 1`、`--codex-timeout-seconds 900`、`--codex-timeout-policy stub`。
- 对完整文档，`tracked.tex` 只有在真实 `latexdiff` 成功时才有效；否则整个 run 必须保持 `NOT_READY`，而不是退化成 comment-only fallback success。
- 对完整文档，如果 `clean.tex` 能编译，use-time agent 应尽力继续编译 latexdiff PDF；若 diff 编译失败，就读 log 并尝试最小、可审计的修复，不能拿 clean PDF 冒充 diff PDF。
