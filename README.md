# beyondmd

> **状态：方向已改，代码待重写（2026-11-25）。**
> 下方描述的是第一版实现——外挂镜像 vault，实测不可用（镜像里没有原始 md，`--tag`/`--related`/watcher 全部失效）。
> 现行方案改为 **fork `obsidian-hybrid-search`，把非 md 做成索引器里的一种新文档源**，与 md 同库同检索。
> 功能范围见 `E:\knowledge\Wiki\deliverables\beyond-md-功能范围与取舍-方案.md`。

把 Obsidian 库里 **非 markdown 的内容**（PDF、Office、HTML、音视频）抽成可检索的 markdown 旁路文档，交给 `obsidian-hybrid-search`（CLI 名 `ohs`）建索引，让 agent 用一句话就能搜到 PDF 里的知识点、PPT 里的排版、课程视频里的讲解。

原生 `ohs` 只索引 `.md`（源码里 `walkDir` 只 yield `*.md`），PDF、Office、音视频一律看不见。beyondmd 不 fork 引擎，而是**在库外生成一个镜像 vault**：`.data/vault/` 里按源文件相对路径铺满抽取出的 `.md`，再让未改动的 `ohs` 索引这个镜像。

## 三条硬边界

- **只读源库**：beyondmd 从不往源库写文件，产物全部落在 `.data/`。
- **不覆盖原生 ohs**：引擎是独立安装的 `D:\AIPrograms\beyond-md\engine\ohs.cmd`，与 `D:\AIPrograms\obsidian-hybrid-search` 互不影响；镜像索引自己的 DB 在 `.data/vault/`。
- **不碰全局环境变量**：`OBSIDIAN_VAULT_PATH` / `OBSIDIAN_IGNORE_PATTERNS` 只在子进程 env 里注入。

## 安装

```powershell
uv pip install --python .venv\Scripts\python.exe -e . python-pptx faster-whisper
```

引擎（只装 CLI，装到独立目录，不动原有 ohs）：

```powershell
npm install -g --prefix D:\AIPrograms\beyond-md obsidian-hybrid-search
```

## 用法

仓库外有一个入口（不占 PATH，按需全路径调用）：

```powershell
D:\AIPrograms\beyond-md\beyondmd.cmd status
```

```powershell
# 抽取（按扩展名分组跑，产物增量复用）
beyondmd build --vault E:\knowledge --kinds pdf
beyondmd build --vault E:\knowledge --kinds docx pptx xlsx html
beyondmd build --vault E:\knowledge --kinds media

# 建/更新索引
beyondmd reindex            # 增量
beyondmd reindex --full     # 全量重建（改了分块参数才需要）

# 检索
beyondmd search "决策树 信息增益"
beyondmd search "HTTP 缓存" --mode fulltext      # 精确串
beyondmd search "规则台账" --mode title          # 只匹配标题
beyondmd search --folder "Archive/SCHOOL"        # 纯目录枚举
beyondmd similar "Archive/.../机器学习-分类与决策树.pdf.md"
beyondmd read "Archive/.../某文件.pdf.md"
beyondmd status / doctor
```

输出里的路径是**源文件路径**（`engine.source_of()` 去掉尾部 `.md`），可直接喂给 `read`/编辑器。

## 抽取策略

| 类型 | 做法 | 说明 |
|---|---|---|
| PDF | pypdf 取文本层 + 书签转 `##`~`####` 标题 | 87 个库内 PDF 中 82 个有文本层；无文本页整页丢弃，扫描件只剩书签目录 |
| DOCX/XLSX | python-docx / openpyxl 按段落、按表 | |
| PPTX | python-pptx 按幻灯片序号分节 | |
| HTML | BeautifulSoup 去脚本样式后取正文 | SPA 空壳会产出 200 B 级空文档，属正常 |
| 音视频 | ffprobe 查音轨 → faster-whisper（CPU int8，small）转写 | 无音轨直接跳过；同一内容多份拷贝按 blake2b 去重，只转写一次 |

## 已知边界

- 扫描版 PDF 无 OCR（本机没有 tesseract）；只有书签能进索引。
- ASR 约 0.11× 实时：700 秒课程视频约 88 秒。全量 2703 MB 媒体约 6.4 小时音频，去重后约 42 分钟。
- 内容相同的多份拷贝只保留一份产物，其余记成 `alias_of`；同一段课程存三份时不会连占搜索结果前几名。
- 抽不出文本的文件不落产物（只记 `empty: true`），避免占位文本造成假命中。
- 镜像 vault 在项目目录下，项目 `.gitignore` 忽略 `.data/` 会被引擎上溯发现，故引擎子进程固定 `OBSIDIAN_RESPECT_GITIGNORE=false`。
- `--graph`（wikilink 图遍历）在镜像 vault 里几乎没有边，实际用途是 `--path` 语义相似。

## 目录

```
beyondmd/            config manifest index engine cli
beyondmd/extract/    pdf office web media registry
.data/vault/         镜像 vault（产物 md + 索引 DB）
.data/manifest.json  指纹、内容哈希、产物映射
```
