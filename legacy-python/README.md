# 第一版实现（已废弃，仅存档）

这一版是外挂式 Python 管线：把非 md 抽成 `.md` 副本铺进镜像 vault，再用未改动的 `ohs` 建索引。

**为什么废弃**：镜像库里没有原始 4068 篇 md，`search "RRF 融合排名"` 第 1 名会返回一份无关简历 PDF；`--tag`、`--related`、watcher 全部失效。junction 也走不通（Node 的 `readdirSync` 对 junction 返回 `isDirectory() = false`）。

现行方案是 fork `obsidian-hybrid-search`，把非 md 做成索引器里的一种文档源，见
`E:\knowledge\Wiki\deliverables\beyond-md-功能范围与取舍-方案.md`。

**这份代码仍然有价值的三个原因**：

- 抽取器的**行为**（PDF 书签按层转 `##`、媒体按 20 s 窗口切、空文本不落占位、blake2b 内容去重）是实测过的正确语义，Node 版照此重实现；
- `extract/pdf.py` 的书签层级算法可直接对照；
- 实测数字（87 PDF / 85 Office / 68 媒体 / 10 组重复复用）在方案页「跨语言缺口」里被引用。

**不要在这里继续开发**。两个目录也别当源码看：`../.venv/`（旧 Python 虚拟环境，324 MB）、`../.data/`（旧镜像库与抽取产物，103 MB，含 46 分钟 ASR 的结果）。两者都没进 git。
