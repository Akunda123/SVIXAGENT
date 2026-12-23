---
name: sv-year-summary
description: AKDAgent 年度总结彩蛋页（年度报告）。用户说「打开年度总结 / 年度报告页 / 看年度总结」时就照做：确认端口 34600 应答（不应答就后台起 node dshworkspace\_year-summary-serve.cjs），然后 Start-Process http://127.0.0.1:34600/ 在默认浏览器打开。含重新扫描（页面 /api/scan 或 tools\year-summary\build-year-summary.cjs <目录>）、数据/立绘/歌手名翻译（zh-cn.txt）位置。触发：年度总结、年度报告、年度总结页、year summary、打开年度报告、年度总结启动、年度彩蛋页。
version: 1.0.0
---

# sv-year-summary —— 年度总结页

## 用户说「打开年度总结 / 年度报告页」时（对话打开）

1. **先看 34600 是否已在应答**（只读）：
   ```powershell
   node -e "require('http').get('http://127.0.0.1:34600/',r=>console.log('status',r.statusCode))"
   ```
   有 `status 200` → 直接跳到第 3 步。
2. **没应答** → 后台起只读静态服务（`run_in_background: true`，别阻塞等它）：
   ```
   node C:\Users\wujichao\Documents\dshworkspace\_year-summary-serve.cjs
   ```
   它会打印 `year-summary on http://127.0.0.1:34600/ …`。端口默认 34600，可传 `node … 34600` 改。
3. **打开**：`Start-Process 'http://127.0.0.1:34600/'`（默认浏览器），并把链接给用户：
   **http://127.0.0.1:34600/**

- 服务根目录：`C:\Users\wujichao\Documents\SVAgent\electron\src\year-summary`
- 只读静态 + `POST /api/scan {folders:[...]}`：页面上的「填工程目录 → 开始分析」走这个，跑 builder 重写 data + images。
- 不要用 `npm start` / 不要起 AKDAgent；这个服务是纯 node 静态 server。
- 服务不需要时：停掉那个后台 job 即可（端口 34600 的 node）。

## 重新生成数据（不打开页面也能做）

```powershell
cd C:\Users\wujichao\Documents\SVAgent
node tools\year-summary\build-year-summary.cjs "<工程目录>" ["<目录2>" ...]
```
- 输出：`electron\src\year-summary\year-summary-data.json`；立绘 `…\images\singer-<sha1(原名)前12>.png`
- 只扫 2026 年 mtime 的 `.svp` / `.acep`（`.bak` 跳过）。
- 页面读的就是这份 JSON；改完刷新页面即可（`cache-control: no-store`）。

## 立绘（preview）与歌手名

- 立绘候选：SV1/SV2 `…\Documents\Dreamtonics\Synthesizer V Studio\databases\<dir>\profile.png`（没有就 background.png）；
  SV2 另有 `…\AppData\Roaming\Dreamtonics\Synthesizer V Studio 2\databases\meta\<uuid>.json{name}+<uuid>.png`。
  匹配用**归一化原名**：`keyOf(name)` 去空格/`·`/`_`/`.`/`-`/括号、去尾部 `PLUS`。
- **歌手显示名**在 `grabPreviews` 之后用 SV1 的 `translations\zh-cn.txt` 翻译（逐行 `"原名" = "中文"`）：
  `MEDIUM5·Minus`→`五维介质·永夜`、`Stardust Minus PLUS`→`星尘 Minus PLUS`、`MEDIUM5·Stardust`→`五维介质·星尘` 等；
  `XXX PLUS` 查原名去 `PLUS` 的翻译 + ` PLUS`。翻完 `s.name` 变中文（preview 已经算好，不受影响）。
- 撞图修过：文件名用 `sha1(原名)` 前 12 位（旧的是 name hex 前 16 位 → `MEDIUM5·*` 全撞）；每轮清掉没用到的 `singer-*`。
- 改名/换图后：重跑 builder → 刷新页面。

## 文件

- `tools\year-summary\build-year-summary.cjs` —— 数据 + 立绘 + 歌手名翻译
- `electron\src\year-summary\index.html` —— 4 页：目录（输入/添加/开始分析）→ 歌手 → 歌词 → 工程，左右翻页
- `electron\src\year-summary\year-summary-data.json` —— 数据（`v/generatedAt/year/folders/overview/projects/singers/partners/rankings/lyrics/warnings`）
- `electron\src\year-summary-preload.cjs` + main.js 的 `akdagent-ys-pick-folders` / `akdagent-ys-scan` —— AKDAgent 窗口里的同一页
- `dshworkspace\_year-summary-serve.cjs` —— 浏览器验收用静态 server（本 skill 的入口）
