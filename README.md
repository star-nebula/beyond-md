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
bmd watch                   # 常驻监听（前台），默认去抖 2s，Ctrl-C 退出
bmd watch --detach          # 后台常驻：立刻返回，索引持续保鲜
bmd watch --status          # 守护是否在跑（JSON；running=false 时退出码 1）
bmd watch --stop            # 停掉后台守护
bmd serve                   # 起本地查询服务（后台，立刻返回）
bmd serve --status          # 服务是否在跑（JSON；running=false 时退出码 1）
bmd serve --stop            # 停掉查询服务
```

## 演示（Demo）

一个**最小演示 HTTP 层**（`demo/`），把 CLI 包成一个本机浏览器可访问的搜索页，方便一键体验，也可容器化后临时放到公网。它只是演示：无鉴权、无 TLS，**不要当作生产服务直接暴露**。

### 容器一键起（推荐）

```bash
docker compose up --build      # 构建镜像并起 demo，监听 http://localhost:8080
```

镜像基于 `node:22-bookworm-slim`，构建期会自动：`npm ci` → `npm run build` → 把 `test/fixtures/vault` 复制成可写的 `/data/vault` → 跑一次真实查询预热（下载约 130 MB 的 `Xenova/multilingual-e5-small` 嵌入模型并把 `.bmd.db` 建好）。容器起来即有模型、有索引。

### 本机直接起（不用 Docker）

```bash
npm run build                                          # 先构建 dist/src/cli.js
# 把示例语料复制成可写副本（CLI 会把 .bmd.db 写进 vault 目录）
cp -r test/fixtures/vault "$TEMP/bmd-demo-vault"
OBSIDIAN_VAULT_PATH="$TEMP/bmd-demo-vault" node dist/src/cli.js reindex  # 首次必须建索引，否则搜索为空
DEMO_VAULT="$TEMP/bmd-demo-vault" node demo/server.mjs   # 默认 http://localhost:8080
```

- 服务本身不建索引；首次不跑 reindex，`/search` 会返回空数组。容器路径在 Dockerfile 构建期已自动跑过这一步。
- 端口：`DEMO_PORT`（默认 `8080`）。
- 语料：`DEMO_VAULT`（**必填**，启动即校验存在、是目录、可写；只会读取 `.md` 等文件，索引写在其中的 `.bmd.db*`）。
- CLI 路径：`DEMO_CLI`（默认 `dist/src/cli.js`，相对仓库根）。
- 示例语料来自仓库内 `test/fixtures/vault`（12 篇小笔记，24 KB），容器里位于 `/data/vault`。

### 路由

| 路由                           | 说明                                                            |
| ------------------------------ | --------------------------------------------------------------- |
| `GET /`                        | 中文搜索页（`demo/public/`，原生 JS，无 CDN / 框架 / 外链字体） |
| `GET /search?q=<词>&limit=<n>` | 返回 `application/json`，body 直接是 CLI 的 JSON 数组           |
| `GET /healthz`                 | 返回 `{"ok":true,"corpus":"<语料路径>"}`                        |
| `GET /app.js`、`/style.css`    | 静态资源                                                        |
| 其它                           | 404 JSON                                                        |

参数校验：`q` 为空或超过 200 字符 → `400`；`limit` 不是 1..50 的整数 → `400`；单次查询超时 60s 或 CLI 非零退出 → `502`（JSON `error` 带 stderr 前 2000 字）。同一时刻最多 2 个 CLI 子进程，超出排队。

**字段裁剪说明**：CLI 的 `--json` 原本字段很多（tags / aliases / scores / anchors / links …）。演示层只保留 `path / title / snippet / score / source` 五个字段并**保留原始 `rank`**，响应头 `X-Bmd-Trimmed-Fields` 也会标出裁剪范围。排序与分数完全来自 CLI，未改检索逻辑。

### 示例查询

```bash
curl -s localhost:8080/healthz
curl -s "localhost:8080/search?q=笔记&limit=3" | node -e "let s='';process.stdin.on('data',d=>s+=d).on('end',()=>console.log(JSON.parse(s).length,'条'))"
curl -s "localhost:8080/search?q=知识管理&limit=5"
```

### 发布到公网

见 [`demo/DEPLOY.md`](demo/DEPLOY.md)（**仅步骤，需用户点头后再执行**，不得擅自发布）。

## 本地查询服务（`serve`）

搜索默认走一个常驻进程，省掉每次查询的启动与模型加载：

- 传输只走 Windows 命名管道 `\.\pipe\bmd-<vault 哈希>`，**不监听 TCP**、不实现 MCP、不注册开机自启。
- **自动冷启动**：没有服务时，第一次查询会在后台拉起 `bmd serve --run` 并等它接客，总耗时仍在 4 秒内；之后单次查询约 0.15–0.3 秒。
- **自动回退**：服务没起、管道断了、响应超时、响应报错——任一步失败都回退到当前进程内检索，输出、`--json` 与退出码（0/1/2）与以前完全一致。`BMD_SERVE_DISABLED=1` 可强制走进程内路径。
- **空闲 30 分钟退出**，下次查询自动拉起；`BMD_SERVE_IDLE_MINUTES` 可改，`BMD_SERVE_IDLE_SECONDS` 供测试用。
- 服务**不写索引**：每次查询前比对 `.bmd.db`/WAL 与 `db_version`，有变化就重开连接，所以 `reindex` / `watch` 之后的新结果立刻可见；它也能与 `watch --detach` 同时运行。
- 状态记在系统临时目录 `bmd-serve/<哈希>.json`，不写库、不写 vault。
- 用了 `--rerank` 的查询留在进程内（交叉编码器会话属于这个进程）。

替代 `vault_read.py`：

```bash
bmd projects
bmd project knowledge-vault
bmd "原串" --probe          # 命中 + phrase_notes / corpus_notes 判断
bmd read <path>             # 层放行：Wiki/Rules/Templates/Inbox；Resources/Output/Archive/.raw_sessions 单文件；AboutMe/Interview/Attachments 等拒绝
```

退出码：搜索 有结果 `0` / 无匹配 `1` / 异常 `2`；`reindex` 成功 `0` / 有失败文件 `1`。

## 索引覆盖与类型开关（`report` / `types`）

```bash
bmd report                       # 每类文件：磁盘数 / 已索引 / 无文本 / 解析失败，另附失败清单
bmd report --failures 5          # 失败清单只列前 5 条
bmd types                        # 当前开关状态 + 每个类型对应的扩展名
bmd types --disable video,audio  # 停止索引这些类型
bmd types --enable pdf           # 重新索引
bmd types --reset                # 全部打开
```

- 开关写在库根 `.bmd.db-settings.json`（`{ "disabledTypes": [...] }`，随 `.bmd.db*` 一起被忽略），不写环境变量、也不改 `OBSIDIAN_IGNORE_PATTERNS`。
- 改完要跑 `bmd reindex`：新打开的类型才会进来，被关掉的类型会在同一轮扫描的 stale-note 清理里删掉。
- `report` 的 `on_disk` 是真实磁盘数（不受开关影响），所以能看出「关闭了 71 个视频」而不是显示 0。
- 无文本（`empty`）不算失败：没有音轨的视频、空模板、无文本层 PDF 都落在这里。

## 检查型子命令：outline / find / grep

三者都直接读 `.bmd.db` 的索引正文，不重新解析源文件，因此 PDF 书签、Office 抽取文本、音视频转写都能直接查。

```bash
# 标题结构：层级 标题 L起-L止；PDF 用书签转出的 ## 标题；音视频输出 mm:ss 首 60 字
bmd outline "Wiki/deliverables/beyond-md-功能范围与取舍-方案.md"
bmd outline "Archive/SCHOOL/大三/大三上/assets/Bishop-Pattern-Recognition-and-20250107231923-98fdkru.pdf" --limit 10
bmd outline "Archive/SCHOOL/大一/数据结构/assets/p232平衡二叉树的构造-20250107223434-yhboybt.mp4" --limit 3

# 候选目录：只从索引里已知的路径推导，不扫盘；不带 */? 时按 *pattern* 处理
bmd find knowledge-vault
bmd find vault --patterns "Memory/facts,Archive" --json
bmd find identity --files          # 同时匹配文件名

# 全库正文正则：PDF / Office / 转写都能命中
bmd grep "notes_without_chunks"
bmd grep "target|缓存" -i -C 2 --limit 20
bmd grep "缓存" Wiki/ --only-paths
```

- `outline`：找不到文件 / 无正文 → `2`；正文里没有任何标题 → `1`。音频/视频按 `[mm:ss]` 行输出。
- `find`：去重后按「层级浅→深、同层按名字」排序；没匹配 → `1`。
- `grep`：输出 `path:line: text`，`-C/-A/-B` 的上下文行用 `path-line- text`，不同命中块之间以 `--` 分隔；非法正则 → `2`，无命中 → `1`。`--limit 0`（默认）不限，`--limit N` 达到即停。
- 三者都跳过正文为空的 note（`status` 里 `notes_without_chunks` 那部分），`bmd search` 行为不变。

## 索引范围

- **md**：原有能力全保留（tag、aliases、wikilink、markdown 链接、frontmatter、增量、watch）。

## 后台保鲜（`watch --detach`）

`bmd watch --detach` 起一个脱离当前终端的子进程，自身记在库根 `.bmd.db-watch.json`（含 pid 与启动时间，每 15 秒 touch 一次心跳），所以：

- 前台不阻塞，命令立刻返回；`bmd status` 的 `watcher` 块给出 `running` / `pid` / `heartbeat_age_seconds`。
- 同一库只允许一个守护；再跑一次 `--detach` 会说 already running，跑前台 `bmd watch` 会退 2 让你先 `--stop`。
- 心跳超过 60 秒或 pid 已不存在即视为没在跑，`--status` 退 1，可安全重起。
- 不注册开机自启、不写计划任务；需要时由人或 agent 显式拉起。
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

- **只支持 Windows**：产品、测试与 CI 只承诺 Windows。CI 的 `test` 矩阵只跑 `windows-latest`；posix 上 detached serve 从未注册成功，`test/serve-cli.test.ts` 的冷启动比值判据也按 Windows 的进程启动成本标定。要支持 macOS/Linux 需要另立单，先补 posix 服务启动与平台无关的判据。
- **不覆盖原生 ohs**：`D:\AIPrograms\obsidian-hybrid-search` 保持原样，bmd 装在自己的目录。
- **DB 与 ohs 分开**：bmd 的索引落库根 `.bmd.db`。
- **不改库内文件**：bmd 只读 vault，运行时只写 `.bmd.db*`（含 `.bmd.db-cache/`）。
