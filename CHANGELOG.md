# 更新日志 / Changelog

本文件汇总 `dsh-mac-computer-use` 历次正式发布记录，完整安装包与附件见 [GitHub Releases](https://github.com/OrderG-X/dsh-mac-computer-use/releases)。

## 2.2.1

- **默认保留独立只读文本（#3，`captions-v1`）**：`desktop_observe` 默认（省略 `captions`）在控件优先用完预算后，于剩余额度内附带不与按钮/标签重合的独立 `AXStaticText` 读数（如计算器显示屏 `128×37`、`4,736` 与状态栏文字），并同步剔除系统插入的不可见双向控制符（`U+200E` 等），使观察输出、`query` 搜索与 `desktop_wait(ref, state.value)` 均稳定命中。
- **新增 `captions` 三态参数**：`desktop_observe`（及 `desktop_batch` 的 `observe` 步骤）支持可选 `captions` 布尔参数——省略为「控件优先 + 独立只读文本」、`true` 返回全部非敏感静态文本（缺 `captions-v1` 的旧引擎报 `ENGINE_OUTDATED`）、`false` 恢复仅返回控件；控件顺序、`index` 编号、稀疏 OCR 触发及 `marks` 蓝框均与旧版完全一致。
- **只读引用安全与隐私加固**：只读静态文本行标记 `readonly=true` 且无 `index=`，传入 `desktop_click` / `desktop_fill` 直接报 `INVALID_REQUEST`（不再降级坐标点击）；支持 `desktop_wait(ref, state.value)` 读取变化；局部/整窗扫描残缺时默认阻断只读文本（`texts=blocked`），跨容器局部观察与动作回执自动做全窗敏感近邻核验，只读文本变动不计入动作验真证据 `ax_diff`，并按元素过滤动作前闲时噪声通知。

## 2.2.0

- **常驻输入与动作验真（`input-v1`、`verify-v1`）**：`desktop_type`、`desktop_key`、`desktop_scroll` 迁入常驻 `serve`（缺特性自动回退命令行），6 个动作工具统一返回结构化 `verification`、`delivery`（`background`/`foreground`）、`activated` 和滚动位回执（`scroll`），以 AXObserver 事件沉降替换固定等待，敏感密码框通过字符数安全验真且零明文泄漏。
- **系统快捷键与菜单护栏**：默认拦截退出（`⌘Q` 及其组合）、强制退出（`⌥⌘⎋`）、隐藏应用（`⌘H`/`⌥⌘H`）、Finder 清倒废纸篓（`⇧⌘⌫`）、Apple 菜单（含 `scope: "menu"` 引用点击与等价快捷键菜单项），统一返回 `SYSTEM_SHORTCUT_BLOCKED`；显式传入 `allowSystemShortcut: true` 才放行，`⌘W`/`⌘M`/常规编辑键不受影响。
- **批处理强失效停步**：`desktop_batch` 遇到点击疑似无效（`suspected_noop`）、输入/填值回滚不符（`text_mismatch`）或滚动反向（`scroll_direction_mismatch`）时立刻停步并附排查提示；保留 100ms 模态观察窗，拦截延迟弹窗。
- **截断容器下钻与离屏窗口识别（`drill-v1`、`winstate-v1`）**：`desktop_observe` 触发 `partial` 时额外列出最多 6 个未读大容器，支持 `rootRef` + `snapshotId` 局部下钻且不污染整窗 `diff`；`desktop_windows` 支持 `includeHidden: true` 列出最小化/隐藏窗口与其他桌面空间计数，操作最小化/隐藏/跨空间窗口精准报 `WINDOW_OFFSCREEN`，坐标点击命中禁用控件报 `DISABLED`。

## 2.1.0

- 新增 `desktop_wait`。AX 通知可即时唤醒等待，不发通知的应用通过有界轮询复查。文字和状态条件遵守敏感字段脱敏。
- 新增 `desktop_batch`。预校验 1–12 步，支持快照接力、意外窗口停步、协作取消和一次尾随差异。
- 设置页面板新增已鉴权的 `demo` API。计算器已运行时只读，后台新启动时可尝试 AX 按键。返回实测耗时、条目数和文字量，视觉与文字 token 均为估算。演示全程零截图。

## 2.0.0

- 新增纯文字 AX 快照、控件引用、差分回执、表单填值和后台菜单。OCR 引用会在点击前再次核对文字和位置。
- `desktop_observe` 可在稀疏窗口内自动补充 OCR。密码和敏感标签在观察与文字查找中脱敏。
- 锁屏时拦截桌面操作。CLI 写操作支持取消，窗口截图和 OCR 保留对协议 2 的 `window-shot` 引擎的兼容。

## [v1.5.6](https://github.com/OrderG-X/dsh-mac-computer-use/releases/tag/v1.5.6) — 进程安全加固与 DSH 0.2.2 / 0.2.3 双代宿主鉴权（2026-12-05）

### 安全与稳定性
- 彻底移除 `pkill`/`pgrep` 按名称模糊查杀，光标浮层改用 Swift 独占 `O_EXLOCK` PID 锁 + FIFO `quit` 优雅退出 + 核对 UID/路径/PID 精准信号兜底，并处理旧实例退出瞬间的锁交接重试。
- 设置页路由 `/dsh-mac-computer-use/panel` 接入 DSH 0.2.2（`connection.requestRejection`）与 0.2.3+（`auth: 'required'` / `owner` peer）双代宿主鉴权及桌面壳来源校验。

### 测试与工具
- 修复 `tools/selftest.sh` 自动查找 `dsh-cu` 与 README 自检命令，补齐 `npm test` 与 17 项核心单测。
- 补全 `package.json` 元信息、`.gitignore` 与根目录 `llms.txt`。

## [v1.5.5](https://github.com/OrderG-X/dsh-mac-computer-use/releases/tag/v1.5.5) — 说明里写上新版 DSH 怎么更新（2026-11-06）

- DSH 0.2.2 起，「插件」页点开插件就能「更新到」新版，说明里改成这样写（老版本 DSH 仍然卸载再添加）。
- 代码没有改动，已经装好的不用更新。

The README now explains updating on DSH 0.2.2+: open the plugin on the Plugins page and click "Update to …" (older DSH: uninstall and add again). No code changes.

安装 / 更新：DSH 0.2.2 起在「插件」页点开它，点「更新到 …」；更老的 DSH 先卸载，再按包名添加一次（新版发布大约一天后才装得到）。包名 `dsh-mac-computer-use`。

## [v1.5.4](https://github.com/OrderG-X/dsh-mac-computer-use/releases/tag/v1.5.4) — npm 页补上说明（2026-10-31）

- npm 上以前没有说明（包里没带 README），现在有了：能做什么、怎么装、怎么更新。
- 代码没有改动。

The npm page now has a README. No code changes.

## [v1.5.3](https://github.com/OrderG-X/dsh-mac-computer-use/releases/tag/v1.5.3) — 安装说明更新（2026-10-31）

- 安装改成：DSH「插件」页 →「添加插件」，填 `dsh-mac-computer-use`。新版 DSH 的 `dsh plugin add` 要带 `--profile`，桌面版的 profile 又不让命令行装，以前 README 里的写法照着做会报错。
- 按包名装时，DSH 连不上 npm 官方源会自动改用国内镜像（npmmirror），不用连 GitHub。
- 代码没有改动，已经装好的不用更新。

Install instructions now say: DSH Plugins page → Add plugin → enter `dsh-mac-computer-use`. The old `dsh plugin add` line fails on current DSH (it needs `--profile`, and the desktop profile is app-managed). By package name, DSH falls back to the npmmirror mirror when npm is unreachable. No code changes.

## [v1.5.2](https://github.com/OrderG-X/dsh-mac-computer-use/releases/tag/v1.5.2) — 操作时不再冻住你的鼠标（2026-10-31）

- 插件点击、按键、打字、滚动、拖拽时，你自己的鼠标和键盘不再被冻住。以前每发一下系统就冻 0.25 秒，逐字打字时整段都动不了，看起来像在抢鼠标（#2）。`global=true` 的系统点击照旧。
- README 安装改成先写 npm 包名：DSH「插件」页 →「添加插件」，填 `dsh-mac-computer-use`。连不上 npm 会自动换国内镜像。

Clicks, keys, typing, scrolling and dragging no longer freeze your own mouse and keyboard. Before, macOS froze local input for 0.25 s after every posted event, so typing into Chromium blocked the mouse the whole time (#2). Clicks with `global=true` are unchanged.

更新：插件页卸载后重新添加 `dsh-mac-computer-use`。

## [v1.5.1](https://github.com/OrderG-X/dsh-mac-computer-use/releases/tag/v1.5.1) — 不再把 Chrome 网址条误报成弹窗（2026-10-26）

- 点完回报窗口变化时，Chrome 左下角一闪而过的网址条（没标题的小条）不再被说成「Chrome 弹出了窗口」。没标题但够大的窗口照样报。

The window-change note after a click no longer reports Chrome's brief status bubble (a small untitled strip) as a new popup.

更新：`dsh plugin add https://github.com/OrderG-X/dsh-mac-computer-use/releases/latest/download/dsh-mac-computer-use.tgz`

## [v1.5.0](https://github.com/OrderG-X/dsh-mac-computer-use/releases/tag/v1.5.0) — 点完会说窗口变了什么（2026-10-25）

- 点击、输入、按键、拖拽之后，顺带回报窗口变化：「新开了窗口「存储」」「标题变了」「窗口不见了」「别的应用弹出了窗口」或「窗口没变化」。模型不用每次再截图确认点上没有。
- 只看窗口清单，不靠辅助功能权限，每次多花不到半秒。

After a click, typing, key press or drag, the tool result now says what changed in the windows (new window, title change, window gone, another app popped up, or nothing).

更新：`dsh plugin add https://github.com/OrderG-X/dsh-mac-computer-use/releases/latest/download/dsh-mac-computer-use.tgz`

## [v1.4.0](https://github.com/OrderG-X/dsh-mac-computer-use/releases/tag/v1.4.0) — 装上就能用，不用再自己编译（2026-10-25）

- 安装包里自带编好的命令行引擎和光标浮层（Apple 芯片和 Intel 都能用，macOS 11 起）。不用再 clone 仓库、装 Xcode、跑 install.sh。
- 第一次用只要在系统设置里给 DeepSeek Harness 开「屏幕录制」和「辅助功能」，设置卡里有按钮直达。
- 以前用 install.sh 装过的也不用管：插件会改用自带的这份。想继续用自己编的，设环境变量 DSH_CU_BIN。

Works out of the box: the package now ships prebuilt universal binaries (Apple silicon and Intel, macOS 11+), so there is nothing to clone or compile.

更新：`dsh plugin add https://github.com/OrderG-X/dsh-mac-computer-use/releases/latest/download/dsh-mac-computer-use.tgz`（`dsh-cu.tgz` 是同一个包，留给旧链接用。）

## [v1.3.2](https://github.com/OrderG-X/dsh-mac-computer-use/releases/tag/v1.3.2) — 在 Windows / Linux 上不再拖垮 DSH（2026-10-24）

- 这个插件只支持 macOS。之前在 Windows / Linux 的 DSH 里装上，加载时会直接报错；现在会安静地跳过桌面工具，其余照常。
- macOS 上没有任何变化，不用更新引擎。

更新：`dsh plugin add https://github.com/OrderG-X/dsh-mac-computer-use/releases/latest/download/dsh-mac-computer-use.tgz`（`dsh-cu.tgz` 是同一个包，留给旧链接用。）

## [v1.3.1](https://github.com/OrderG-X/dsh-mac-computer-use/releases/tag/v1.3.1) — 被挡住的窗口也看得清（2026-10-21）

- **被挡住的窗口也看得清**：给了 pid 时，截图、给元素编号（`desktop_observe`）、按文字找（`desktop_find_text` / `desktop_click` 按文字点）都按窗口号截窗口本身。目标窗口被别的窗口挡着、在后台，看到的也是它自己，不再是挡在前面的那个；截不到时自动退回按屏幕区域截。截图这部分来自 @Golden-Pigeon 的 PR #1，谢谢！
- **设置页提示引擎可以更新**：引擎旧了不拦着用，只在「命令行工具」那一行给一条更新命令，一键复制。
- 窗口最小化或在别的桌面空间时，报错会直接说明原因。

更新：命令行引擎是在你电脑上编译的。要让编号和按文字找也用上新截法，在「终端」里运行（设置页里也能一键复制）：

`cd ~ && { [ -d dsh-mac-computer-use ] || git clone https://github.com/OrderG-X/dsh-mac-computer-use.git; } && cd dsh-mac-computer-use && git pull --ff-only && ./install.sh`

再在 DSH 里更新插件：

`dsh plugin add https://github.com/OrderG-X/dsh-mac-computer-use/releases/latest/download/dsh-mac-computer-use.tgz`

不更新引擎也能用：截图已经能截到被挡住的窗口。（`dsh-cu.tgz` 是同一个包，留给旧链接用。）

## [v1.3.0](https://github.com/OrderG-X/dsh-mac-computer-use/releases/tag/v1.3.0) — 后台窗口也能点、能打字（2026-10-21）

- **后台也能点、能打字**：DSH 自己、Electron 应用、普通 Mac 应用的窗口在后台时，点击、滚动、拖拽、打字（含中文和表情）、按键都能送到，不抢前台、不动你的鼠标。
- **Retina 和副屏**：截图和元素编号的坐标按屏幕缩放换算，副屏、负坐标的窗口也对。
- **滚动**：方向修正，单位改成「行」。
- **不谎报成功**：目标应用已经退出、没给辅助功能权限时直接报错；后台应用收不到 ⌘A / ⌘C / ⌘V 这类菜单快捷键，会照实说。
- 截图临时文件用完就删；找字失败时说清原因；光标浮层不再卡住 DSH。

更新：命令行引擎是在你电脑上编译的。要用上后台点击和打字，在仓库目录里 `git pull && ./install.sh` 重装一次，再在 DSH 里更新插件：

`dsh plugin add https://github.com/OrderG-X/dsh-mac-computer-use/releases/latest/download/dsh-mac-computer-use.tgz`

（`dsh-cu.tgz` 是同一个包，留给旧链接用。）

## [v1.2.0](https://github.com/OrderG-X/dsh-mac-computer-use/releases/tag/v1.2.0) — 桌面光标重做：跟浏览器光标统一样式（2026-10-18）

- **新光标**：实心蓝箭头 + 名牌「🖥 DSH」，干活时名牌展开写当前动作（点击 xx、向下滚动、拖拽）。跟 [dsh-chrome-bridge](https://github.com/OrderG-X/dsh-chrome-bridge) 的浏览器光标同一套样式（那边是半透明 + 地球图标）。
- **动效**：沿浅弧线移动、到点轻轻回弹；点击缩放 + 涟漪；拖拽时有按住的光圈；滚动有滚轮提示。系统开了「减少动态效果」就不做按压动画。
- **更稳**：第一次拉起光标不再丢动作；光标浮层坏了也不会拖慢操作；闲置时几乎不占 CPU。
- **安装更简单**：不再需要 Pillow 生成光标图片。

更新：光标浮层和命令行引擎是在你电脑上编译的。要用上新光标，在仓库目录里 `git pull && ./install.sh` 重装一次，再在 DSH 里更新插件：

`dsh plugin add https://github.com/OrderG-X/dsh-mac-computer-use/releases/latest/download/dsh-mac-computer-use.tgz`

只更新插件、不重装也能用，只是光标还是旧样子。（`dsh-cu.tgz` 是同一个包，留给旧链接用。）

## [v1.1.0](https://github.com/OrderG-X/dsh-mac-computer-use/releases/tag/v1.1.0) — 改名 dsh-mac-computer-use，DSH 里的中文卡片和设置页（2026-10-18）

**改名**：`dsh-cu` → `dsh-mac-computer-use`。「cu」看不出是什么，还容易跟别人的 dsh-computer-use 混。旧仓库地址会自动跳到这里；底层命令行引擎仍叫 `dsh-cu`，不用重装。

- **插件卡片换成中文**：DSH「插件」页里显示「Mac 桌面操作」、一句说明和新图标（英文环境显示 Mac Desktop Control）。
- **新的设置页**（点进插件就有）：
  - 能不能用、看得到几个窗口。
  - 逐项检查：命令行引擎、屏幕录制权限、辅助功能权限、光标浮层。缺哪个给哪个的按钮：复制安装命令 / 打开系统设置。
  - 开关：屏幕上显示操作光标（关掉只是不画光标，操作照做）。
- **安全**：设置页的数据路由只收本机请求、拒绝跨站。

从旧版升级：包名变了，DSH 会把它当成新插件。先在插件页卸载旧的 `dsh-cu-desktop`，再装这个。

安装 / 更新：`dsh plugin add https://github.com/OrderG-X/dsh-mac-computer-use/releases/latest/download/dsh-mac-computer-use.tgz`

（`dsh-cu.tgz` 是同一个包，留给旧链接用。）

## [v0.1.1](https://github.com/OrderG-X/dsh-mac-computer-use/releases/tag/v0.1.1) — 未装前置时的报错自带安装步骤（2026-10-17）

目录收录反馈（awesome-dsh-plugin #7598）的配套修正：

- 找不到 `dsh-cu` 时，插件报错现在自带完整公开步骤：`xcode-select --install` → `git clone … && ./install.sh` → 重试；并说明 `DSH_CU_BIN` 可指定二进制位置
- tarball 资产名不变（`dsh-cu.tgz`），目录条目用的 `releases/latest/download` 现在指向本版
- `install.sh` 原本就会在缺 `swiftc` / 非 macOS 时给出清晰提示，已复核

## [v0.1.0](https://github.com/OrderG-X/dsh-mac-computer-use/releases/tag/v0.1.0)（2026-10-16）

首个公开版本。

**命令行工具**：视觉优先的 macOS 桌面操作 —— 窗口枚举、OCR 找文字、坐标点击、输入、滚动、拖拽。
**DSH 插件**：11 个 `desktop_*` 工具。
**光标**：Codex 风格浮层光标 + 网页页内光标，带弹簧动效。

```sh
tar -xzf dsh-cu-source.tar.gz && cd . && ./install.sh   # 编译命令行工具
# 然后 DSH 插件页加这个仓库地址
```

需要 macOS + Xcode Command Line Tools。
