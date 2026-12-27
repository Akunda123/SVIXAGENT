# SVDaw · 骨架（里程碑 2）

> **做到哪一步**：启动 → 扫描 VST 目录 → 筛出 **Synthesizer V / Instrument X** 的插件 → **选一个 SV 版本** → **载入并显示 SV 自己的界面**。
> **还没做**：多实例宿主、16 路人声分轨、MIDI 驱动乐器、混音台、力度面板、工程读写。这些是 `01-开工前清单` 里的 L0/L1，后续再加。

---

## 目录

```
app/
  CMakeLists.txt        复用 SVMultiCollab/host/build/_deps/juce-src（不再拉一份 JUCE）
  build.cmd             配置 + 编译（Ninja / Release / VS18 BuildTools）
  run.cmd               启动（透传参数）
  Source/Main.cpp       全部代码（约 700 行，一个文件）
  fix-encoding.cjs      开发工具：把源码里的中文 UI 字符串批量包成 U8(u8"…")
  build/SVDaw_artefacts/Release/SVDaw.exe   产物
```

## 用法

```powershell
cd C:\Users\wujichao\Documents\sv-daw-shell\app
.\build.cmd          # 首次编译 ~2–3 分钟（JUCE 全量）
.\run.cmd            # 启动
```

- **首次启动**：扫描 `C:\Program Files\Common Files\VST3`（可改），把命中项写进 `plugin-cache.json`；第二次启动直接读缓存。
- **选版本**：列表按「SV Studio 2 → SV Studio(SV1) → SV Flat → Instrument X」排，普通版在 ARA 版前，并显示文件版本（如 `v2.3.0.0`）。
- **载入**：选中后点「载入」（或双击）。载入成功会记住 `settings.json`，下次自动选中同一项。

### 扫描目录

三种来源，优先级从高到低：

1. 命令行：`SVDaw.exe --dir "D:\VST3" --dir "E:\Plugins"`
2. exe 同目录 `scan-dirs.json`：`{"dirs": ["C:\\Program Files\\Common Files\\VST3"]}`
3. 默认：`C:\Program Files\Common Files\VST3`

### 冒烟测试参数

`SVDaw.exe --load "Synthesizer V Studio 2 Plugin"` —— 命中路径/名字就自动载入（跳过手点）。


### ARA 变体默认隐藏

我们不实现 ARA 宿主，SV 的 ARA 变体对我们没有额外意义，列表里只会多 4 行干扰项 ⇒ **默认只列普通 VST3**。要看全部：`SVDaw.exe --show-ara`。

## 里程碑 2：16 路输出 + 电平表 + 播放（2026-11-14）

**做完了什么**：载入 SV 后，壳会自己开音频设备、把 SV 的**全部 16 条输出总线**打开、逐路测电平，并带一个能驱动 SV 的 transport。

### 实测证据（`--debug` 打出来的日志）

```text
20:46:30  audio start: sr=48000 bs=480 buses=16 totalOut=32
20:46:30  after layout: buses=16 totalOut=32
20:46:30  resize: es=1616x749 ... -> 1616x840
20:46:41  ui: playVis=1 playBounds=8 739 92 24 meters=0 766 1616 74 host=0 0 1616 736 win=0 0 1616 840
```

- `buses=16 totalOut=32` —— **在壳里**（不是探针）拿到了 16×2 通道；
- 设备跑起来：48 kHz / 480 采样；
- 播放时日志逐秒打 16 路峰值：`play t=1.32 peaks(db)=-60 … -60`（全 -60 是因为**当前载入的 SV 里没有工程**，属正常；载入工程后就会看到哪路有信号）。

### 关键实现

| 点 | 做法 |
|---|---|
| 总线协商 | **不用 `AudioProcessorPlayer`**（它会压成 2 路），自己实现 `AudioIODeviceCallback`；载入后先 `forceAllStereo()`（每总线 = stereo）再 `prepareToPlay` |
| transport | 自己继承 `AudioPlayHead`，把 `isPlaying/bpm/ppq/timeInSamples` 逐块报给插件，SV 才会跟着宿主走 |
| 电平 | 音频线程算每总线峰值（带 0.85 回落），UI 30 Hz 重绘；绿→黄→红 |
| 预览 | 前两路直接送到声卡，能听到 SV 的 Out 1/2 |
| DPI | **JUCE 的 `userArea` 是逻辑像素**（本机 2560×1440@150% → 1707×920），别再除以 `scale`，否则窗口只剩 2/3 |

### 怎么验（用你真实的工程）

1. `cd app && .\run.cmd`（或带 `--debug` 让日志落在 `build\SVDaw_artefacts\Release\svdaw-log.txt`）；
2. 选 SV2 → 载入；
3. 在 SV 自己的界面里 `文件 → 打开...` 打开你的 `.svp`；
4. 点底部 **▶ 播放**；
5. 看 16 格电平表：哪几路在动 = 哪几路真在出声；`Output 1` 是总混音还是轨 1，一眼能看出来。

> 这一步同时回答了两个悬案：`01 §5.3` 的"16 路能不能在壳里开出来"（能）和 `docs/42 §16.1` 的多轨静音（有工程素材就能直接看电平）。

### 已知限制

- SV 编辑器在 150% DPI 下会比可用高度高 ~13 px（被截掉一点点），因为播放条 + 电平表占了 104 px；要全显示可以把窗口拉大或临时隐藏电平表；
- 目前只收**不发给**插件 MIDI（乐器跟随是里程碑 4 的事）；
- 停止会回零，还没做循环/定位。

## 宿主侧路由面板（复刻 FL 的 Processing → Connections，2026-11-14）

FL 那个页面不是插件给的，是**宿主画的**：左边 `1. Output 1 … 16` 是插件的输出总线，右边数字是"映射到第几轨"。我们在壳里做了同一件事：

| 项 | 实现 |
|---|---|
| 总线 → 轨 | `busToTrack[16]`，默认 1:1 |
| 界面 | 底部「连接」按钮 → 右侧面板，16 行 `N. Output N  [轨 ▾]  ▮电平` |
| 按钮 | `自动映射`（1:1）、`重置`（全指轨 1） |
| 混音 | 引擎按映射把 bus 的左右两路加进对应轨；每轨 gain/mute/solo 引擎已就位，UI 暂只露映射与电平 |

验证：UIA 里能看到 `连接` 按钮；面板展开后 **19 个下拉**（16 个我们 + 3 个 SV 的）+ `自动映射` 按钮。

⚠️ ~~已知：SV2 目前只往 Output 1 写音频~~ —— **2026-11-15 傍晚已解决，见下节**。

## 🎉 设置页白屏已解决（WebView2 profile，2026-11-15 晚）

**结论**：白屏**不是**"非白名单宿主的限制"，是 **WebView2 的 user data folder 建不出来**。

- 我们这种宿主，WebView2 退化到 `%TEMP%\webview2_temp_Unknown\EBWebView`（`Unknown` = 宿主没被识别）；
- 实测那个目录**从来没被创建**（父目录手动建出来也没用），浏览器进程只有 `browser` 一个进程，
  **没有 gpu-process / renderer** ⇒ 环境没起来 ⇒ SV 的 webview 窗口一直 **0×0 + 隐藏**
  ⇒ 设置页那块只剩 SV 自己画的**白底**；
- 用 `WEBVIEW2_USER_DATA_FOLDER` 指到我们自己的目录后：profile 生成（200+ 文件）、
  renderer/gpu 起来、SV 立刻把 webview 摆到设置页位置（**800×463**，浏览器那边还多出一个
  `[Settings Panel]` 内容窗口），页面正常渲染。

**壳里的做法（默认开启，不用传参数）**

| 点 | 做法 |
|---|---|
| profile 目录 | `<exe 同目录>\webview-profile`，启动时 `CreateDirectory` + 设 `WEBVIEW2_USER_DATA_FOLDER` |
| **首趟自动预热** | profile 还是空的时候，先让 `msedgewebview2.exe` 在这个 profile 上跑几秒把结构长出来，再加载 SV —— 否则**第一次白、第二次才正常**（实测） |
| `--wv-profile <dir>` | 换到别处 |
| `--no-wv-profile` | 关掉（回到 SV 自己的 temp 目录，用来复现白屏） |
| `--wv-args "<参数>"` | 透传 `WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS`（诊断用） |

**排障要点**

- **别用 `PrintWindow` 判内容**：Chromium 内容一律返回**黑图**，必须真实屏幕截屏（`tools/shot-screen.ps1`）；
- 判 "webview 到底有没有起来"看两件事：窗口树里 `Chrome_WidgetWin_*` 是 **0×0** 还是**有真实矩形**、
  以及浏览器进程有没有 `gpu-process` / `renderer` 子进程；
- 首趟多花几秒（预热）属正常；`webview-profile` 删掉后下一次启动会自动重建。

## 🎉 16 路分轨打通（SV2，2026-11-15）

**结论**：SV2 的"合并 / 分轨"就是**插件状态 JSON 里的一个字段**，改掉它、并且**在正确的时点灌两次状态**，SV2 就会「第 N 轨 → 第 N 条总线」地输出。实测 6 轨工程 → **ch0…ch11 全部有电平**。

### 怎么用（命令行）

```powershell
cd app
.\run.cmd --show-sv2 --sv-layout separate --load "Synthesizer V Studio 2 Plugin"
```

| 参数 | 作用 |
|---|---|
| `--sv-layout separate` | 还原状态前把 `sessionConfiguration.channelLayout` 改成 `0x20000012`（输出各音轨） |
| `--sv-layout merge` | 改回 `0x20000011`（全部并到 Output 1） |
| `--sv-layout 0x…` | 直接给常量 |

壳**默认两段式还原**（`--restore-early` + `--restore-late` 都开）：早于总线协商灌一次、设备跑起来再灌一次。
**只灌一次不行**（实测：只早 / 只晚都只有 ch0/ch1）。`--restore-once` 可退回旧行为。

### 什么时候会"没声"

1. **SV 还没渲染完就起播** —— SV 载入工程后要先把整首合成一遍（钢琴窗里出现波形才算完）。
   起播早于它 ⇒ 那一段**永远静音**。做法：等波形出来，或 **回零 → 再播放**（测试用 `--play-restart <ms>`）；
2. **SV2 启动时的模态框**（「欢迎/登录」「自动恢复：检测到异常退出记录」）会挡死引擎 —— 点掉即可；
3. ⚠️ **合唱声库工程**（如 `Choir Voices #2` 的 13 轨 `gaiya.svp`）渲染极慢，几分钟都渲染不完 ⇒
   测总线一律用 `tools/make-light-svp.cjs` 造的**独唱轻量工程**。

### 关键实现（都在 `Source/Main.cpp`）

| 点 | 做法 |
|---|---|
| 状态块格式 | `"VC2!" + u32(xmlLen) + XML + 0x00`；`<IComponent>` 里是 **JUCE 旋转字母表 base64**（`".ABC…Zabc…z012…9+"`，`.`=0、`+`=63，无 `/`、无 `=`，前面带 `<字节数>.`） |
| 解开后 | **SV 自己的 JSON**：`{"projectPath","projectContent","sessionConfiguration":{"channelLayout":N},"araBridgeEnabled"}` + NUL + `JUCEPrivateData` 尾巴 |
| 改开关 | `patchStateChannelLayout()`：解开 → 改数字 → 原样封回去（长度可变） |
| 顺带修的 bug | `AudioPlayHead` 一直没 `setPlayHead()` 交给插件 ⇒ SV 收不到"宿主在播放"，全程静音。补上后 SV 走带跟着壳走 |

### 排障参数

`--state <file>` 指定还原状态 · `--save-state <file>` 存到别处 · `--quit-after <ms>` 到点存盘退出 ·
`--play-delay <ms>` 延迟起播 · `--play-restart <ms>` 到点回零重播 · `--playhead-trace` 记录插件是否来问时间 ·
`--host-name <name>` 假冒宿主名。

工具：`tools/decode-state.cjs`（解状态）· `tools/make-state.cjs`（造/改状态，带回环自检）·
`tools/make-light-svp.cjs`（造轻量多轨工程）· `tools/run-probe.ps1` + `tools/shot.ps1`（无人值守跑一轮 + 截图）。


## 做法 1：DAW 轨 = SV 人声轨 + 乐器轨（2026-11-14）

用户选了做法 1：**乐器轨插在 SV 轨之间**，SV 的 16 条总线按需接到 DAW 的任意轨。

规则：

- **DAW 轨上限 32**（`kMaxTracks = 32`）：16 条 SV 总线 + 乐器/空轨的位置；
- 「连接」面板每行下拉 = `— 不接入` / `轨 1 … 轨 32`；
- `— 不接入` 表示该总线**完全不参与混音**（映射存 −1）；
- 引擎按映射把 bus 的左右两路加进目标轨；映射到同一轨的多条总线会自然相加（合并）。

示例（第 3 轨挂乐器 VST）：

| 总线 | 接到 |
|---|---|
| Output 1 | 轨 1 |
| Output 2 | 轨 2 |
| Output 3 | 轨 4 |
| Output 4 | 轨 5 |
| … | …（整体后移一格） |
| 乐器 VST | 轨 3（不接任何总线） |

对应操作：面板里把 `3. Output 3` 选成 `轨 4`、`4. Output 4` 选成 `轨 5`……依次后移。

## 配色（跟着 SV 走，2026-11-14）

全部颜色**从 SV2 自己的界面采样**得来（截图直方图 + 取点），不是自创的：

| 用途 | 色值 | 采样依据 |
|---|---|---|
| 窗口底 / 顶栏 | `#181818` | 出现率 21% |
| 输入框 / 列表底 | `#202020` | 出现率 9% |
| 面板 | `#282828` | 出现率 **52%**（SV 的主底色） |
| 选中 / 悬停 | `#383838` | 出现率 2% |
| 边框 | `#45454a` | 取点 |
| 正文 / 次要文字 | `#E4E4E6` / `#9A9AA2` | 取点 |
| **强调色** | **`#79D825`** | SV 的绿（播放键 / 主按钮 / 参数线） |

落地方式：一个 `SvLookAndFeel`（继承 `LookAndFeel_V4`，在 `initialise()` 里设为全局默认）+ 组件级显式设色。

- 主按钮（载入）用**绿底深字**；
- 列表选中行 = `#383838` + 左侧 3px 绿条（SV 的强调手法）；
- 状态行用绿色、日志用次要灰、列表底比窗口底亮一档。

修配色时只要改 `Source/Main.cpp` 里的 `SvColours` 命名空间；**别再往组件里写死颜色**。

## 这一版踩过的坑（都在代码里做了处理）

| 坑 | 处理 |
|---|---|
| **中文全变方块/乱码** | JUCE 的 `String(const char*)` **按 ASCII 解释**（>127 会坏）⇒ 所有中文 UI 字符串必须 `U8(u8"…")`（`fix-encoding.cjs` 可批量改）；另把默认字体换成 `Microsoft YaHei UI` |
| **窗口比屏幕大 / 按钮跑到看不见的地方** | 本机 150% DPI：编辑器尺寸是**逻辑像素**、`userArea` 是**物理像素** ⇒ 判断上限前先除以 `scale` |
| **忘了 `addDefaultFormatsToManager`** | 异步建实例会直接失败且没有提示 ⇒ 现在在构造时初始化成员 `formatManager` |
| **同名插件两行一样** | `SVflat.vst3` / `synthv-flat.vst3` 这类并列时，行尾追加文件名区分 |
| **SV 会弹「自动恢复」** | 是我们反复 `Stop-Process` 杀它造成的；正常关窗口不会出现 |
| **`.cmd` 里写中文 → 运行时报「不是内部或外部命令」** | cmd.exe 按 OEM 代码页读批处理；UTF-8 中文会把后面的字符一起吞掉 ⇒ **`.cmd` 只写纯 ASCII + CRLF**（`run.cmd` / `build.cmd` 已改） |
| **点「← 重新选」闪退** | 销毁顺序反了：先 `instance.reset()` 再删编辑器 ⇒ 编辑器已被插件析构、再 delete 一次 = double-free。**先 `clearPlugin()`（删编辑器）再 reset 实例**，已修并验证 |

## 下一步（按 `01`/`02` 的路线）

1. 把这条载入路径改成 **`AudioProcessorGraph` 多实例**（SV + N 个乐器）；
2. SV 的 **16 路输出**接到 16 条 DAW 轨（`setBusesLayout` 全 stereo，别用 `AudioProcessorPlayer` 的默认协商）；
3. 读 notes（桥 `get_group_notes`）→ MIDI 事件表 → 驱动乐器；
4. 混音台 + 导出。