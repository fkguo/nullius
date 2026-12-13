---
name: research-writer
description: 由当前宿主 agent 基于研究笔记、文献和结果撰写并审阅真实论文；提供空白 RevTeX 模板、外部 paper manifest 接入、文献/交叉引用检查、结果溯源和交付支持。研究笔记继续保存完整的人类科研记录。
---

# Research Writer（中文说明）

[SKILL.md](SKILL.md) 定义完整调用契约。本说明同步其主流程。

## 主流程

1. 阅读任务目标、`research_notebook.md`、`research_contract.md`、相关知识库、原始文献段落和运行产物；根据研究问题选择结构和材料。标题、摘要和自动摘录只用于定位材料。
2. 直接写入真实 `main.tex` 或被它包含的章节文件，核实修改进入构建。已有论文先比较版本；没有合适模板时才初始化空白 scaffold。
3. 文献性主张执行现有 `claim-grounding`：核对文献身份、阅读具体支持段落、记录并读取判定，对不支持或冲突的说法改写或限定。计算性结果读取推导和运行证据并执行适用验证，区分假设、引文陈述与独立检查结果。
4. 实质性论文按 [referee-review](../referee-review/SKILL.md) 的程序，委派独立宿主 agent 或现有 [review-swarm](../review-swarm/SKILL.md) launcher 审查真实稿件及原始证据。给审阅者能访问的材料，要求检查反例、逻辑缺口、遗漏验证；读取意见后修改实际文件，再按变化复核。packet 标题、报告 schema 或机械检查不能作出科学审稿结论。无需固定 provider 对、章节数量或审查轮数；无法独立审阅时明确保留该限制。
5. 对当前稿件执行适用的交叉引用、结果溯源、图表 display acceptance 与构建检查，并读取报告。机械通过不能证明科学正确；审阅者仍需核对覆盖范围、结果数值与论证。需要 PDF 时编译实际文件并检查最终页面；工具缺失或构建失败就是尚未完成。
6. 读取当前 `export_manifest.json`，使用已有 research-team export 的 `--writer-export` / `--include` 收集文件及必要依赖，检查导出后的可阅读成品，向用户提供链接、材料与未决问题。交付状态记入 `research_plan.md` / `project_index.md`；笔记保留科学结论和必要成果链接，不承载工具送达日志。只创建 manifest 不算交付。

`research_notebook.md` 保留完整推导、研究过程、实验、失败、解释与开放问题，是可供人阅读的科研笔记；`research_contract.md` 管理稳定契约和指针。论文只是针对具体读者的综合，不替代或缩减笔记。仅需笔记的阶段不要求论文或 arXiv 包。

## 工具

从 skill 目录运行，或使用已安装脚本绝对路径：

```bash
bash scripts/bin/research_writer_scaffold.sh \
  --project-root /path/to/project --tag M1-r1 --out /path/to/project/paper
```

scaffold 仅创建空白 RevTeX 格式、文献文件、图目录和初始化元数据。不抽取正文、公式、第一张图或结果字典；不调用模型或网络；不覆盖已有目录。可选 `--run-card` 原样复制合法 JSON，`--title` / `--authors` 接受纯文本。初始状态为 `blank_scaffold`、`not_run`。

外部生产者提供 `paper_manifest.json` 时：

```bash
bash scripts/bin/research_writer_consume_paper_manifest.sh \
  --paper-manifest /path/to/paper/paper_manifest.json --compile
```

用 `--dry-run` 可只读预览，即使同时请求编译也不构建、不写日志。需编辑时使用运行证据目录之外的稿件副本，主文件、手工文献库和输出使用独立的普通文件。主文件须有一条有效的 `\bibliography` 命令，注释中的命令无效。报告应使用新路径或更新同一清单原有的报告。

消费者保留外部契约，校验文件并记录构建。`--compile` 请求缺少 `latexmk` 或构建失败会失败；旧 PDF 不作当次成功证据。它不自动执行科学审阅。普通论文交付含结果图的 PDF 时可直接使用下方的编译核对入口。其他文稿按需编译。初始 export manifest 仍只记录初始化，导出时显式包括当前 PDF 及依赖。

成功编译在同一 export manifest 的 `input_hashes` / `output_hashes` 中绑定当前源文件和产物；本次 TeX `.fls` 记录补充实际项目内输入。export 会复核这些绑定；源文件或产物变化后应重新构建。缺少绑定的旧编译凭据需要重建才能作为当前成功证据；历史文件仍可显式包括并说明其历史状态。

## 定量比较

新预测无需先复现文献。有定量文献对照时，用图或表呈现已核结果，保留尚未解释的差异。先核定义、单位、条件及不确定度。少量数值列出文献值、本次值、有符号差、作差方向和可分辨范围。原始输入与更新输入分别列明。可比曲线用相同横坐标叠画参考点和计算曲线，必要时附差值图。条件不同时分栏或分图，读图取值需计入读图误差。

逐项核验展示量，按 `figure-hygiene` 检查最终排版的表格或图件，通过后再入稿。仅改版式时复用已核数据，重查显示。输入或计算确有变化时，只重算受影响的量。

## 检查与接收

- 文献性主张：执行并读取 claim-grounding 报告中的支持段落、身份和 verdict。
- LaTeX 交叉引用：`check_latex_xrefs.py --root paper`。
- 采用本项目结果的稿件：维护真实 `traceability_manifest.json`，运行 `check_result_traceability.py --root paper --report paper/result_traceability_report.md` 并处理报告。
- 科学图表：执行现有 figure-hygiene 的数值/单位/显示语义检查和最后的 display acceptance，读取并处理输出。
- Markdown：用现有 markdown-hygiene 检查目标显示环境，检查修改；合法 TeX 换行不能批量折叠。
- 文献兼容：`fix_bibtex_revtex4_2.py` 仅处理格式，不证明元数据或主张。
- 可移植提交包：使用已有 `research_writer_package_arxiv.py`；按任务需要保留验证证据。

图名相对稿件根目录书写。文件名中的普通换行与空格等效，未转义的行末 `%` 会接续下一行。同名候选多于一个时写明目录和扩展名。静态检查的 `READY` 只表示已声明的绑定通过，编译图件仍为 `pending`。只交源文件或无结果图时不要求额外构建。

交付有结果图的 PDF 时，逐图记录校验和。普通稿用第一条命令直接编译并核对。已有外部清单的稿件在消费者成功编译后运行第二条命令，只读核对收据。按实际路径和主文件名替换示例。

```bash
python3 scripts/bin/check_result_traceability.py --root paper \
  --compile main.tex --report paper/result_traceability_report.md
python3 scripts/bin/check_result_traceability.py --root paper \
  --build-receipt paper/export_manifest.json --report paper/result_traceability_report.md
```

只有退出 0 且显示 `compiled figures: verified` 才表示本次编译读取的图件路径和摘要与清单一致。源文件、构建配置、记录或 PDF 变化后需重建。孤立的 `.fls`、缺少绑定的旧收据和豁免不能据此确认实物。仍需查看成品页面，核实图的位置、比例和科学含义。

结果溯源要求图和标注数值绑定真实 run id、代码版本、环境指纹。数字使用邻近 `% origin: <id>` 注释，图复制为目录内真实文件并记录校验和。checker 检查已声明绑定，不发现所有漏标数值，也不判断相邻数字是否等于来源值；这些要由写作 agent 和审阅者核实。完整 schema、失败语义和例子见英文契约。

## 可选写作与语料辅助

物理写作风格和 discussion guidance 是辅助思考，不是固定论文结构或自动判定标准。现有 corpus downloader、reading-pack generator、共享语义 curator 和通用模型 runners 保留。阅读包和可选模型 argument map 只作为分析输入；归纳时阅读原文、比较论证和反例，不从词频或模型同词判断科学共识。操作示例见 [RUNBOOK.md](RUNBOOK.md)。
