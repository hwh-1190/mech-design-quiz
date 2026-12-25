# 🤖 AI Agent 题目核查・打包・上传仓库操作指南与提示词

本文档用于指导主流 AI Coding / Autonomous Agent（**Antigravity**、**OpenAI Codex**、**Claude Code**、**DeepSeek Harness**）以标准化流水线完成新试题的 **提取 → 教材级核查 → 配图裁剪 → 脚本打包校验 → 提交并推送至 GitHub 仓库**，实现开源题库的自动化扩充与 GitHub Pages 自动上线。

---

## 一、仓库标准数据规范（所有 Agent 必须严格遵守）

### 1. 标准题目 JSON Schema

待导入的新题目文件须为 UTF-8 编码的 JSON 数组：

```json
[
  {
    "num": 1,
    "source": "2025-2026(2)机械设计-A卷",
    "chapter": "滚动轴承",
    "stem": "如图所示，安装有两个斜齿圆柱齿轮的转轴由一对代号为 7210AC 的轴承支承，f_p=1.0。\n轴承代号 7210AC 的含义是______。",
    "options": {
      "A": "宽度代号为2，接触角为15°",
      "B": "宽度代号为2，接触角为25°",
      "C": "直径代号为2，接触角为25°",
      "D": "直径代号为2，接触角为40°"
    },
    "answer": "C",
    "explanation": "7 表示角接触球轴承，2 为直径系列代号，10 表示内径 50mm，AC 表示接触角 α=25°。",
    "images": ["e2526_q01.png"]
  }
]
```

### 2. 硬性校验规则
- **题干与背景统一**：**禁止**使用单独的 `context` 字段！若多道题共用同一段背景条件，必须将完整背景与该题问题合并写在同一个 `stem` 字段中（中间用 `\n` 分段），严禁在小数点（如 `0.6`、`1.0`）或公式处截断。
- **章节严格枚举（12 选 1）**：
  `总论与疲劳强度` | `螺纹连接` | `键花键与销连接` | `带传动` | `链传动` | `齿轮传动` | `蜗杆传动` | `轴与联轴器` | `滚动轴承` | `滑动轴承` | `弹簧与其他` | `标准件标记`
- **选项与答案**：`options` 键仅允许 `A`、`B`、`C`、`D`（至少 2 项），`answer` 必须为对应有效键且经过机械设计教材（濮良贵《机械设计》）独立验算。
- **配图存放位置**：所有新配图裁剪后统一放至 `web/assets/images/`，文件名建议使用 `<前缀>_q<题号>.png`，`images` 字段仅填文件名（不要带路径前缀）。
- **禁止无关词汇**：不要在文档或界面文本中过度强调特定操作系统名称，保持多端通用的表述。

### 3. 一键校验・合并・打包命令

仓库内置自动化工具 `scripts/import_questions.py`：

```bash
# 导入新题目 JSON（自动校验、去重、合并到 web/questions.js、重建离线单文件版）
# 若为最新真题卷，可追加 --prepend 将其排在首页最前
python scripts/import_questions.py <new_questions.json> --prefix <短前缀> --prepend

# 仅执行全题库完整校验 + JS 语法检查
python scripts/import_questions.py --verify-only
```

---

## 二、主流 AI Agent 专用提示词（直接复制使用）

> 使用方法：在对应 Agent 中打开本仓库（`hwh-1190/mech-design-quiz`），附上新的试题文件（PDF / Word / 扫描图 / JSON），复制对应提示词发送即可。

---

### 1. Antigravity 专用提示词

```text
请帮我把新提供的机械设计试题文件完成「提取 → 核查 → 裁图 → 打包校验 → 上传 GitHub 仓库」全流程，当前仓库为 hwh-1190/mech-design-quiz。

请严格按以下步骤执行：
1. 先阅读 docs/AI_AGENT_IMPORT_GUIDE.md 和 scripts/import_questions.py，遵守全部数据规范。
2. 提取新文件中的所有选择题（跳过纯主观大题/画图改错题）：
   - 如为扫描 PDF 或图片，请渲染页面并用视觉读图逐题转录；
   - 共用背景条件与问题必须完整合并在同一个 stem 字段内（用 \n 分段），绝不使用单独 context 字段，绝不截断小数或公式；
   - 涉及机械简图、受力图或表格的题目，请精准裁剪清晰配图保存至 web/assets/images/，文件命名如 <前缀>_q<题号>.png。
3. 独立专业核查（可并行调用子 Agent 加速）：
   - 依据濮良贵《机械设计》逐题验算答案（特别是齿轮受力、螺栓预紧/总拉力、滚动轴承派生轴向力与当量动载荷计算）；
   - 若原卷手写答案或印刷有误，以教材正确结论为准，并在 explanation 末尾注明勘误原因；
   - 每题均须给出 1~2 句简明中文解析，并将 chapter 严格归类为规范中的 12 个章节之一。
4. 将新题写成临时 JSON，运行：
   python scripts/import_questions.py <临时文件.json> --prefix <前缀> --prepend
   随后删除临时 JSON 文件，并运行：
   python scripts/import_questions.py --verify-only
   确认返回码为 0（0 缺答案、0 缺选项、0 缺配图、JS 语法无误、离线单文件版重建完成）。
5. 全部本地验证无误后，执行 git add / git commit / git push origin main，并跟踪 GitHub Actions 的 Deploy GitHub Pages 工作流直至上线成功，最后汇报新增题数、配图数、纠错明细与在线验证结果。
```

---

### 2. OpenAI Codex（CLI / Cloud）专用提示词

```text
You are maintaining the open-source quiz repository `hwh-1190/mech-design-quiz`.
First read `docs/AI_AGENT_IMPORT_GUIDE.md` and `scripts/import_questions.py` to follow the exact repository schema and validation rules.

Goal: Extract, verify, package, test, and push the new Mechanical Design multiple-choice questions from the provided files.

Step-by-step instructions:
1. Inspect the provided source files (PDF / DOCX / images / JSON) and extract every multiple-choice question (skip pure essay/drawing problems).
2. Merge any shared background paragraph and the question sentence cleanly into a SINGLE `stem` string separated by `\n` (NEVER emit a separate `context` field, and NEVER split decimals like `0.6` or `1.0`).
3. Crop any referenced engineering diagrams/tables cleanly into `web/assets/images/<prefix>_q<num>.png` and reference only the basename in `images`.
4. Independently verify every single answer against standard Chinese university Mechanical Design principles (濮良贵《机械设计》). Write a concise 1-2 sentence Chinese `explanation` for every question (noting any original exam typo if found) and set `chapter` strictly to one of the 12 allowed values in `docs/AI_AGENT_IMPORT_GUIDE.md`.
5. Save the validated array to a temporary JSON file (e.g. `_tmp_import.json`) and run:
   python scripts/import_questions.py _tmp_import.json --prefix <prefix> --prepend
6. Remove the temporary JSON file, then run:
   python scripts/import_questions.py --verify-only
   Ensure exit code is 0 with zero schema, image, or JS syntax errors.
7. Review `git status` and `git diff --stat` to confirm only intended files changed (never commit `data/` or temp files). Commit with a clear Chinese message and push to `origin main` (or open a PR if direct push is restricted). Summarize added question count, cropped diagrams, and any corrected answers.
```

---

### 3. Claude Code 专用提示词

```text
请先读取 `docs/AI_AGENT_IMPORT_GUIDE.md` 与 `scripts/import_questions.py`，然后帮我将新提供的机械设计试题完成核查、打包校验并推送至当前 GitHub 仓库（`hwh-1190/mech-design-quiz`）：

1. **提取与配图处理**：
   - 解析新资料中的所有选择题（忽略非选择题）；
   - 将题干背景与具体提问完整合并在同一个 `stem` 字段中（禁止拆分成独立 `context`，禁止截断小数与公式）；
   - 将所有题目配图清晰裁剪并保存到 `web/assets/images/`，在 `images` 中填写文件名。
2. **逐题教材核验**：
   - 对照濮良贵《机械设计》逐题核对选项与答案，必要时拆分并行子任务完成公式验算（齿轮受力、螺栓连接、滚动轴承寿命与当量动载荷等）；
   - 为每题补全简明中文 `explanation`（若原卷有误请注明勘误），`chapter` 严格从 12 个标准章节中选择。
3. **脚本校验与打包**：
   - 输出临时 JSON 后运行：
     `python scripts/import_questions.py _tmp_new.json --prefix <前缀> --prepend`
   - 删除 `_tmp_new.json` 后运行：
     `python scripts/import_questions.py --verify-only`
   - 确保题库结构、去重标记、配图存在性、JS 语法及离线单文件版全部校验通过。
4. **本地确认后提交上传**：
   - 检查 `git status` 确保工作区干净、未包含个人 `data/` 或临时文件；
   - 执行 `git add`、`git commit`、`git push origin main`（如受分支保护则新建分支并提 PR）；
   - 输出最终变更摘要：新增题量、配图数量、纠错清单及在线页面更新状态。
```

---

### 4. DeepSeek Harness / Autonomous Agent 专用提示词

```text
# Task
你现在是开源题库仓库 `hwh-1190/mech-design-quiz` 的自动化维护 Agent。请将用户新提供的机械设计试题完成「提取 → 力学与教材深度核验 → 裁图 → 打包校验 → 上传 GitHub 仓库」。

# Constraints
- 严禁修改无关业务代码；严禁提交 `data/` 目录或临时脚本。
- 背景条件与问题必须合并在单一 `stem` 字符串中（使用 `\n` 换行），绝对禁止单独输出 `context` 字段或截断小数/公式。
- `chapter` 必须严格属于以下 12 项之一：
  总论与疲劳强度、螺纹连接、键花键与销连接、带传动、链传动、齿轮传动、蜗杆传动、轴与联轴器、滚动轴承、滑动轴承、弹簧与其他、标准件标记。

# Execution Plan
1. **Read Spec**: 读取 `docs/AI_AGENT_IMPORT_GUIDE.md` 与 `scripts/import_questions.py`。
2. **Extract & Crop**: 从提供的文件中提取全部选择题；将含图题的简图/表格裁剪至 `web/assets/images/<前缀>_q<题号>.png`。
3. **Verify Answers**: 对每道选择题（尤其是计算题与三维受力分析题）进行分步推理验算，确保 `answer` 100% 准确；原卷答案若有误需在 `explanation` 中说明依据。
4. **Import & Test Locally**:
   - 将新题写入临时文件 `_tmp_import.json`；
   - 运行 `python scripts/import_questions.py _tmp_import.json --prefix <前缀> --prepend`；
   - 删除 `_tmp_import.json`；
   - 运行 `python scripts/import_questions.py --verify-only`，若返回非 0 必须全部修复并重新测试直到通过。
5. **Commit & Push**:
   - 执行 `git status` 复核变更文件列表；
   - 提交 commit（说明新增试卷名称与题量）并推送至 `origin main`；
   - 汇总输出：新增题数、配图数、核验纠错列表、GitHub Commit SHA 与 Pages 访问地址 `https://hwh-1190.github.io/mech-design-quiz/`。
```
