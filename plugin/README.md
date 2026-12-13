# Mac 桌面操作

> **已停止维护并归档 / Archived**：DeepSeek Harness `0.3.0` 起已提供官方桌面操作插件（`@deepseek-ai/dsh-cua-bundle`），建议直接使用官方插件。本包停留在 `v2.2.1` 不再更新。

DeepSeek Harness 的 Mac 桌面插件。开启辅助功能后，DeepSeek V4 等纯文本模型可以用 `desktop_windows` 找窗口、用 `desktop_observe` 读取控件，再用 `desktop_click`、`desktop_fill` 和 `desktop_menu` 操作。默认后台投递。

在 DSH 插件页添加 `dsh-mac-computer-use` 并重启。支持 macOS 11 起的 Apple 芯片和 Intel Mac。屏幕录制可选，仅用于截图与 OCR 补盲，授权后请重启 DSH。

Accessibility-first Mac desktop control for DeepSeek Harness. The 16 desktop tools support text-only observations, verified controls, background menus and optional window OCR or screenshots.

[使用说明与工具列表](https://github.com/OrderG-X/dsh-mac-computer-use)

## 2.2.1

修复 `desktop_observe` 默认丢掉非交互 `AXStaticText` 读数的问题（#3）：默认采用「控件优先 + 剩余预算附带独立只读文本」，可直接读到计算器显示屏和状态文字且不挤占按钮配额；新增可选 `captions` 三态参数（省略/true/false，`captions-v1`）；只读文本 ref 禁止点击/填写但支持 `desktop_wait` 监听值变化；自动清理 `U+200E` 等不可见双向控制符并强化局部跨容器敏感近邻保护。

## 2.2.0

常驻输入与事件驱动动作验真（返回 `verification`、`delivery`、`activated` 与滚动位回执）；默认拦截 `⌘Q`、`⌥⌘⎋`、`⌘H`/`⌥⌘H`、Finder `⇧⌘⌫` 及 Apple 菜单等系统危险操作（`allowSystemShortcut: true` 覆盖）；`desktop_batch` 遇到点击疑似无效、填字回滚或滚动反向时立即停步；`desktop_observe` 截断时支持 `rootRef` 容器下钻，`desktop_windows` 支持 `includeHidden: true` 查看最小化/隐藏窗口。

## 2.1.0

用 `desktop_wait` 等待 AX 文字、标题、新窗口或控件状态。用 `desktop_batch` 连续执行 1–12 步，提交前统一校验，默认只在最后返回一次差异。设置页面板的 `demo` 接口实测计算器的纯文字操作耗时和 AX 条目数；已打开的计算器只读，截图数为零。
