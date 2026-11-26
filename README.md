# beyondmd (`bmd`)

`bmd` 是一个本地 CLI：同一套索引同时覆盖 Markdown 与 PDF / DOCX / DOC / PPTX / XLSX / HTML / 音视频 / txt / ipynb / xmind，替代 Linkly 与 `vault_read.py`。

它是 [`obsidian-hybrid-search`](https://github.com/flowing-abyss/obsidian-hybrid-search) 的 fork（MIT）。上游能力（混合检索、tag / scope / frontmatter 过滤、wikilink 图、增量索引、watch）原样保留；非 md 文档作为**索引器里的一种新文档源**进入同一个 SQLite 库、同一套检索，而不是外挂镜像库。

功能范围、取舍、验收与实现契约见 `E:\knowledge\Wiki\deliverables\beyond-md-功能范围与取舍-方案.md`（`status: final`）。

## 使用

```bash
# 在库根执行，或设置 OBSIDIAN_VAULT_PATH
bmd reindex                 # 全量/增量索引
bmd "RRF 融合排名"          # 默认子命令 = search
bmd "HTTP 缓存" --mode fulltext  # 只保留正文真含该串的笔记（忽略抽取产生的空白差异）
bmd --tag pdf --limit 0     # 过滤
bmd read Archive/xxx.pdf    # 读索引正文（非 md 输出抽取后的文本）
bmd status
bmd watch                   # 常驻监听，默认去抖 2s，Ctrl-C 退出
```

替代 `vault_read.py`：

```bash
bmd projects
bmd project knowledge-vault
bmd "原串" --probe          # 命中 + phrase_notes / corpus_notes 判断
bmd read <path>             # 层放行：Wiki/Rules/Templates/Inbox；Resources/Output/Archive/.raw_sessions 单文件；AboutMe/Interview/Attachments 等拒绝
```

退出码：搜索 有结果 `0` / 无匹配 `1` / 异常 `2`；`reindex` 成功 `0` / 有失败文件 `1`。

## 索引范围

- **md**：原有能力全保留（tag、aliases、wikilink、markdown 链接、frontmatter、增量、watch）。
- **非 md**：`pdf` `docx` `doc` `pptx` `xlsx` `html/htm` `txt` `ipynb` `xmind` `mp3/wav/m4a/mp4/...`。
  - 标题取源文件名（去掉已知扩展名）；不生成 `.md` 影子文件，`notes.path` 就是源路径。
  - tag 由扩展名与顶层目录合成：`#pdf`、`#source/Resources`。
  - `--frontmatter` 只对 md 生效；`--extended` 表格多一列 `SOURCE`。
  - PDF 书签转 `##`~`####` 标题；音视频按固定 20 s 窗口转写，行首 `[mm:ss]`。
  - 抽取产物按内容哈希缓存到库根 `.bmd.db-cache/`，同一内容多份拷贝只抽一次。

## 默认值

| 项          | 值                                                                                                                |
| ----------- | ----------------------------------------------------------------------------------------------------------------- |
| DB          | 库根 `.bmd.db`（与 ohs 的 `.obsidian-hybrid-search.db` 分开）                                                     |
| 内置 ignore | `.obsidian/**`、`.trash/**`、`.raw_sessions/**`、`.sync_temp_dir/**`、`**/__pycache__/**`、`*.canvas`、`.bmd.db*` |
| 模型        | `Xenova/multilingual-e5-small`（384 维，离线）                                                                    |
| 媒体模型    | sherpa-onnx SenseVoice int8（约 228 MB，默认 `~/.cache/bmd-models/sense-voice/`，`BMD_ASR_MODEL_DIR` 可改目录）   |
| 媒体解码    | 需要 `ffmpeg` / `ffprobe` 在 PATH；可用 `BMD_FFMPEG_PATH` / `BMD_FFPROBE_PATH` 指定                               |

`Resources/` 与 `Attachments/` **不排除**（与 Linkly 对等；噪声用 `--scope -目录`、`--threshold` 抑制）。

### Ignore patterns

内置默认（`OBSIDIAN_IGNORE_PATTERNS` 可覆盖，`OBSIDIAN_RESPECT_GITIGNORE=false` 关闭 .gitignore）：

- Use `.obsidian/**` to ignore Obsidian 的内部状态目录。
- Use `.trash/**` to ignore 回收站。
- Use `.raw_sessions/**` to ignore 原始会话归档。
- Use `.sync_temp_dir/**` to ignore 同步临时目录。
- Use `**/__pycache__/**` to ignore Python 缓存目录（任意深度）。
- Use `*.canvas` to ignore Canvas 画布文件。
- Use `.bmd.db*` to ignore bmd 自己的索引与抽取缓存。

用户追加的写法与上游一致：

- Use `folder/**` to ignore 一个目录及其全部内容。
- Use `*.canvas` to ignore 按后缀忽略文件（内置已含）。
- Use `exact/path.md` to ignore 一个确切文件。
- Use `**/node_modules/**` to ignore 任意深度的目录。

## 开发

```bash
npm install --force --ignore-scripts   # 本机 npm 11 会被 devEngines 拦下
node node_modules/typescript/bin/tsc   # npx tsc 同样会被拦下
node dist/src/cli.js --version
```

## 目录

- 仓库根 — fork 后的 `obsidian-hybrid-search` 本体（上游通过 `upstream` remote 合入，不嵌套子仓库）
- `legacy-python/` — 第一版外挂式 Python 实现，已废弃，只作行为与实测数字的参考

## 硬边界

- **不覆盖原生 ohs**：`D:\AIPrograms\obsidian-hybrid-search` 保持原样，bmd 装在自己的目录。
- **DB 与 ohs 分开**：bmd 的索引落库根 `.bmd.db`。
- **不改库内文件**：bmd 只读 vault，运行时只写 `.bmd.db*`（含 `.bmd.db-cache/`）。
