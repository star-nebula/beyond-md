# beyondmd

> **状态：待重写（2026-11-25）。** 目录里现在只有第一版 Python 实现的存档（`legacy-python/`）。
> 现行方案是 **fork `obsidian-hybrid-search`（TypeScript），把非 md 做成索引器里的一种文档源**，与 md 同库同检索。
> 功能范围、取舍、验收与实现契约见 `E:\knowledge\Wiki\deliverables\beyond-md-功能范围与取舍-方案.md`（`status: final`）。

## 目标

一个 CLI（`bmd`），替代 Linkly 与 `vault_read.py`：同样一套索引同时覆盖
md（4068 篇）与 PDF / DOCX / DOC / PPTX / XLSX / HTML / 音视频 / txt / ipynb / xmind，
提供 `search` / `reindex` / `status` / `read` / `watch` / `projects` / `project`。

## 目录

- `upstream/` — 上游 `obsidian-hybrid-search` 的 clone（`--depth 1`，不加子模块），改造在这里进行
- `legacy-python/` — 第一版外挂式实现，已废弃，只作行为与实测数字的参考

## 硬边界

- **不覆盖原生 ohs**：`D:\AIPrograms\obsidian-hybrid-search` 保持原样，bmd 装在自己的目录。
- **DB 与 ohs 分开**：bmd 的索引落库根 `.bmd.db`，不与 `.obsidian-hybrid-search.db` 共用（两边 ignore 策略不同）。
- **不改库内文件**：bmd 只读 vault，不往里写任何东西。

## 待办

按方案页的 P0 清单执行。`legacy-python/` 里的 `.venv` 与 `.data` 是旧环境的残留（均未进 git），可随时删除。
