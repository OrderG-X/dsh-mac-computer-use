# Mac 桌面操作 · dsh-mac-computer-use

> **已停止维护并归档 / Archived & Unmaintained**
> DeepSeek Harness `0.3.0` 起已提供官方桌面操作插件（`@deepseek-ai/dsh-cua-bundle`），建议直接切换至官方插件。本仓库停留在 `v2.2.1` 设为只读归档，不再更新或受理新 Issue。
>
> DeepSeek Harness `0.3.0+` now ships with an official computer-use plugin (`@deepseek-ai/dsh-cua-bundle`). This repository is archived at `v2.2.1` and no longer maintained.

让 DeepSeek Harness（DSH）用纯文字读取 Mac 应用里的控件、填写表单、点击按钮和执行菜单。DeepSeek V4 等纯文本模型可以直接使用 AX 观察结果。默认操作发给目标应用，真实鼠标可以继续使用。

## 开始使用

在 DSH 插件页添加包名 `dsh-mac-computer-use`，重启 DSH。在「系统设置 → 隐私与安全性 → 辅助功能」中开启 DeepSeek Harness，解锁 Mac，即可观察和操作支持无障碍的桌面应用。插件包自带 macOS 11 起的 Apple 芯片与 Intel 通用程序。

**屏幕录制是可选权限。** 识别画面中的文字、截图和生成标注图时才需要。开启后请重启 DSH。设置页和 `desktop_status` 都可以查看权限与锁屏状态。

更新已安装的插件，可在 DSH 插件页点开「Mac 桌面操作」，选择「更新」。也支持在添加插件时填写发布包地址。[下载发布包](https://github.com/OrderG-X/dsh-mac-computer-use/releases/latest/download/dsh-mac-computer-use.tgz)

## 一次桌面操作

1. 用 `desktop_windows` 查找目标应用的 `pid` 和 `windowId`。同一应用有多个窗口时，后续调用带上窗口号。
2. 用 `desktop_observe` 读取窗口。每行给出控件引用、名称和状态。例如 `[r3] AXButton «存储»`。用 `query` 搜索，或用 `scope: "focused"` 只看当前焦点。普通 AX 窗口无需取图。
3. 把实际返回的 `ref` 和 `snapshotId` 交给 `desktop_click` 或 `desktop_fill`。动作回执中的 `[+]`、`[~]`、`[-]` 表示新增、变化、消失。行号 `index` 只在显式完整观察中提供，可配合同一次的 `snapshotId` 使用。OCR 引用点击前会重新核对文字和位置。遇到 `STALE_REF`，重新观察后再操作。
4. 后台菜单可直接用 `desktop_menu`，例如 `{"pid":123,"path":["文件","存储为…"]}`。具体菜单名称取决于应用和语言。

网页内容交给 dsh-chrome-bridge 的 `browser_*` 工具。访达、原生表单和系统对话框使用本插件。[dsh-chrome-bridge](https://github.com/OrderG-X/dsh-chrome-bridge)

## 16 个工具

| 用途 | 工具 |
| --- | --- |
| 状态、应用与窗口 | `desktop_status`、`desktop_apps`、`desktop_launch`、`desktop_windows` |
| 纯文字观察 | `desktop_observe`，支持窗口、焦点、菜单、查询和快照差异 |
| 控件与菜单 | `desktop_click`、`desktop_fill`、`desktop_menu` |
| 条件等待与批处理 | `desktop_wait`、`desktop_batch`（2.1.0 起） |
| 键盘与手势 | `desktop_type`、`desktop_key`、`desktop_scroll`、`desktop_drag` |
| 画面与文字定位 | `desktop_find_text`、`desktop_screenshot` |

- `desktop_type` 和 `desktop_key` 的 `windowId` 须为该应用当前主窗；`desktop_type`、`desktop_key`、`desktop_scroll` 优先经由常驻服务执行并返回验证回执（`verification`、`delivery`、`activated` 及滚动位 `scroll`），旧引擎自动回退命令行。
- 系统快捷键与菜单护栏默认拦截 `⌘Q`（含组合）、`⌥⌘⎋`、`⌘H`/`⌥⌘H`、Finder `⇧⌘⌫`、Apple 菜单及等价危险菜单项（报 `SYSTEM_SHORTCUT_BLOCKED`），显式传入 `allowSystemShortcut: true` 才放行；`⌘W`/`⌘M` 和常用编辑键照常放行。
- 可交互 AX 元素少于三个时，`desktop_observe` 的窗口观察会在有录屏权限时读取该窗口的内存图像，通过 Apple Vision 返回 `[oN]` 文字和坐标。缺少权限时仍返回已有的 AX 内容和提示。显式 `mode: "marks"` 可生成附图。
- `desktop_observe` 默认最多返回 60 个条目、4000 个正文字符，上限为 200 和 16000。默认（省略 `captions`）先完整列出可交互控件并编号，再在剩余预算内附带不与控件重合的独立只读 `AXStaticText` 读数（标记 `readonly=true`，无 `index=`，不可直接点击/填写，可用 `desktop_wait` 配合 `ref` 与 `state.value` 读值）；传 `captions: true` 返回全部静态文本，`captions: false` 仅返回控件。遇到 `partial` 时会额外列出最多 6 个可下钻大容器，可用 `rootRef` + `snapshotId` 局部下钻（不污染整窗 `diff`，容器 ref 不可直接点击或等待）；也可按名称或读数 `query` 搜索。
- `desktop_windows` 传 `includeHidden: true` 可同时列出最小化/隐藏窗口（只读）并提示其他桌面空间数量；对最小化、隐藏或跨空间窗口执行操作会返回 `WINDOW_OFFSCREEN`。
- `desktop_fill` 使用 `value` 替换文本，传 `clear: true` 可清空。受控输入框回滚时会返回 `text_mismatch` 提示，无法确认焦点或写入时返回错误。无障碍密码字段和疑似敏感字段显示为 `••••` 且仅按字符数验真，绝不输出明文；坐标点击命中禁用控件直接报 `DISABLED`。
- 显式窗口截图只取该窗口。窗口关闭、最小化或无法单独捕获时，请重新列窗口。`desktop_screenshot` 可通过 `output` 保存 PNG。大图或连续截图超过附件额度时返回本地文件路径。临时 PNG 最多保留 12 张，闲置 15 分钟后自动清理。需要长期保存时请指定 `output`。
- 浮层光标可在插件设置页关闭。显式坐标点击的 `global: true` 会使用真实鼠标。

## 等待和批处理

`desktop_wait` 接受 `pid`、可选 `windowId` 和一项条件。用 `text` 或 `query` 查 AX 文字，`windowTitle` 查标题，`newWindow: true` 等待新窗口，或使用 `ref`、可选 `snapshotId` 和 `state`。状态可指定 `checked`、`enabled`、`focused`、`expanded`、`selected`、`value`。`gone: true` 等待文字、标题或状态消失。默认 10 秒，`timeoutMs` 可设为 0–60000。回执给出触发方式、耗时及可用的窗口号和快照号；超时返回 `WAIT_TIMEOUT`。等待过程只读 AX，敏感值比较会被拒绝。

`desktop_batch` 使用同一会话依序执行 1–12 步。步骤可用 `click`、`fill`、`type`、`key`、`menu`、`scroll`、`wait` 或 `observe`，默认继承批次目标。以下引用仅示意，调用时使用实际观察返回的值。

```json
{"pid":123,"windowId":456,"steps":[{"op":"fill","ref":"r2","value":"会议记录"},{"op":"click","ref":"r5"},{"op":"wait","text":"已保存"}]}
```

提交前检查全部参数（含系统快捷键与菜单护栏）。每个动作默认省略中间观察，批末默认返回一次 `diff`；`observe: "full"` 返回完整观察，`"none"` 省略尾随观察。已完成的步骤保留。出错、取消、断线、意外出现窗口，或命中三类强失效（点击疑似无效 `suspected_noop`、填值/打字内容不符 `text_mismatch`、滚动方向相反 `scroll_direction_mismatch`）时会立刻停步并给出提示；菜单和显式等待新窗允许产生窗口。断线后重新观察，再决定是否继续。

## 设置页演示接口

2.1.0 的后端接受 `POST /dsh-mac-computer-use/panel`，同源 JSON 请求体为 `{"action":"demo"}`，沿用面板的宿主鉴权。已有计算器进程只观察。新启动的计算器在后台运行，四个按键均能唯一识别后才用 AX 按下 7、+、8、=。窗口保留在原处。整个演示最多 30 秒。

成功返回 HTTP 200，JSON 字段如下。数字均来自本次运行，两个 token 字段为估算；不附带窗口正文、计算历史或图像。

```ts
type DemoSuccess = { demo: {
  ok: true
  mode: "readonly" | "interactive"
  app: "Calculator"
  windowId: number
  windowSize: { width: number, height: number } // 窗口尺寸，单位为点
  elements: number       // 首次 AX 扫描的条目数
  textChars: number      // 该次纯文字观察的 Unicode 码点数
  approxAxTokens: number // ceil(textChars / 4)
  approxVisionTokens: number
  elapsedMs: number
  screenshots: 0
  steps: { action: string, elapsedMs: number, result: string }[]
  resultText: string
} }
type DemoFailure = { demo: { ok: false, code: string, error: string } }
```

`approxVisionTokens` 用窗口点数乘显示器缩放倍率，按最长边 2048、最短边 768 的上限等比缩小，再以 512 像素切片估算 `85 + 170 × 切片数`。这里估算的是一次视觉输入，实际截图数恒为零。步骤按实际执行顺序返回，可含 `status`、`apps`、`launch`、`window`、`observe`、`press 7`、`press +`、`press 8`、`press =`、`observe result`。按钮投递与结果回读分别记录。

锁屏、无辅助功能、窗口不可用等业务错误返回 HTTP 200 和 `DemoFailure`。重复触发返回 HTTP 409 和 `code: "DEMO_BUSY"`。鉴权失败保留原路由的 HTTP 401/403 和 `{error: string}`。

## 命令行和验证

DSH 会按需启动一个私有的 `dsh-cu serve` 子进程。快照按会话隔离，包含进程启动时间和窗口号。子进程退出后，重新观察以获取新引用。命令行协议号为 `2`，插件通过 `features` 检查 `serve-v3`。

```sh
node tools/build-bin.mjs
plugin/bin/dsh-cu status
plugin/bin/dsh-cu winlist
plugin/bin/dsh-cu observe <pid> --text
npm --prefix plugin test
```

在解锁、已授予辅助功能及录屏权限的 Mac 上，运行 `DSH_CU_NATIVE_UI=1 npm --prefix plugin test` 可在专用测试窗口验证填值、菜单、失效引用、OCR 和标注图。开发者也可用 `./install.sh` 编译到 `~/.dsh/bin`，或用 `DSH_CU_BIN` 指定引擎。源代码构建需要 Xcode Command Line Tools。

浮层用 NSPanel 绘制，点击可以穿透。空闲 6 秒后光标变淡，60 秒后浮层退出。自建浮层可用 `DSH_CU_OVERLAY` 指定。[锁屏行为记录](docs/locked-session-and-ax.md)

![桌面光标演示](assets/cursor-demo.gif)

[问题反馈](https://github.com/OrderG-X/dsh-mac-computer-use/issues/new/choose) · [MIT 许可证](LICENSE)
