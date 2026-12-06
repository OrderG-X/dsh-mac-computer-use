/**
 * dsh-mac-computer-use 的网页端：DSH「插件」页里我们这张卡的设置页。
 *
 *   状态：能不能用、看得到几个窗口
 *   清单：命令行工具、屏幕录制权限、辅助功能权限、光标浮层 —— 缺哪个就给哪个的按钮
 *   开关：屏幕上显示操作光标
 *   试一下：引擎就绪时，一键在后台操作计算器（0 截图），展示结论、实测指标、步骤和一句可复制的提示词
 *
 * 数据全走插件自己挂在 DSH webServer 上的路由（plugin/panel.js），每 2.5 秒刷一次。
 * 走官方客户端插件机制：window.__ModuleLoader__.load({ id, factory })，factory 里 apply(ctx)
 * → 注册到 plugins.bundle.config（包详情页）和 plugins.row.config（行详情页）两个 keyed slot。
 * 拿不到 react 或 DSH 的组件就安静退出 / 用最朴素的替身，别把宿主页面搞崩。
 */
window.__ModuleLoader__.load({
  id: 'dsh-mac-computer-use',
  factory: (require) => {
    var module = { exports: {} }
    var exports = module.exports

    const opt = (id) => { try { return require(id) } catch (_) { return null } }
    const React = opt('react')
    if (!React) {
      exports.apply = () => {}
      exports.inject = ['slots', 'locale']
      return module.exports
    }
    const UI = opt('@deepseek-ai/dsh-client-ui-primitives') || {}
    const h = React.createElement
    const { useState, useEffect, useCallback, useRef } = React

    const PKG = 'dsh-mac-computer-use'
    const ROW = 'mac-computer-use'
    const NS = 'dsh-mac-computer-use'
    const ROUTE = '/dsh-mac-computer-use/panel'
    const REPO = 'https://github.com/OrderG-X/dsh-mac-computer-use'

    // 占位符用 %x：不跟 DSH 自己的 {name} 插值撞
    const zh = {
      checking: '正在检查…',
      ready: '可以用了',
      locked: 'Mac 已锁屏，请先解锁',
      engine: '请检查或更新命令行引擎',
      needsPerm: '请检查辅助功能权限',
      notInstalled: '还没装好',
      unsupported: '只支持 macOS',
      windows: '能看到 %n 个窗口',
      windowsUnknown: '命令行工具跑不起来，看不到窗口',
      summaryOn: '可以用了 · 能看到 %n 个窗口',
      summaryPerm: '辅助功能未开启或状态未知，点开查看',
      summaryOff: '找不到命令行工具，点开看怎么办',
      binTitle: '命令行工具 dsh-cu',
      binOk: '已装好',
      binMissing: '找不到插件自带的程序。先在 DSH 里把插件更新到最新版或重装一次；还不行，就在「终端」里运行下面这条自己编译（要先装 Xcode 命令行工具：xcode-select --install）：',
      srcBundled: '插件自带',
      srcInstalled: '~/.dsh/bin',
      srcDev: '开发目录',
      srcEnv: 'DSH_CU_BIN',
      copyInstall: '复制安装命令',
      copied: '安装命令已复制，到「终端」里粘贴回车，装完回来这里会自动更新',
      binOld: '可以更新',
      binOutdated: '纯文字观察和安全引用需要新版引擎。可在终端运行下方命令更新。',
      copyUpdate: '复制更新命令',
      updateCopied: '更新命令已复制，到「终端」里粘贴回车，装完回来这里会自动更新',
      screenTitle: '屏幕录制（可选）',
      screenHint: '仅截图与 OCR 补盲需要。授权后请重启 DSH。',
      axTitle: '辅助功能权限',
      axHint: '辅助功能用于读取控件、点击、输入和执行菜单。请解锁 Mac，并允许 DeepSeek Harness 使用辅助功能。',
      permOk: '已开',
      permMissing: '没开',
      permUnknown: '查不出来',
      openSettings: '打开系统设置',
      settingsOpened: '已打开系统设置：在列表里打开 DeepSeek Harness 的开关。屏幕录制改完要重启 DSH 才生效。',
      overlayTitle: '光标浮层',
      overlayRunning: '正在显示',
      overlayIdle: '已装，操作时自动出现',
      overlayMissing: '没装：看不到光标，不影响操作（装命令行工具时会一起装）',
      showCursor: '屏幕上显示操作光标',
      showCursorHint: '关掉只是不画光标，点击、输入照做。',
      plugin: '插件 v%v',
      guide: '使用说明',
      failed: '操作没成功：%e',
      unreachable: '读不到插件状态，重启 DSH 后再试',
      demoTitle: '30 秒试一下',
      demoTag: '0 截图',
      demoIntro: '在后台打开计算器，用纯文字读控件并按 7 + 8 =；计算器已开着就只看不按。全程不截图，不抢鼠标。',
      demoNeedsAx: '先在下方开启辅助功能权限，就能在这里 30 秒体验。',
      demoTry: '试一下',
      demoRunning: '运行中…',
      demoRunningHint: '正在后台操作计算器，你的鼠标和键盘照常可用…',
      demoRetry: '再试一次',
      demoCollapse: '收起',
      demoModeInteractive: '后台实操',
      demoModeReadonly: '只读观察',
      demoHintInteractive: '在后台逐键按下，没有动你的鼠标和键盘。',
      demoHintReadonly: '只看不按，计算器里原有的计算原样保留。',
      demoResReadonly: '已只读观察计算器，原有计算原样保留。',
      demoResInteractive: '已在后台操作计算器。',
      demoResPressed15: '已在后台按下 7 + 8 =，窗口回读到 15。',
      demoResUnconfirmed: '已在后台按下 7 + 8 =，但没能确认显示结果。',
      demoResAmbiguous: '没能逐个认准计算器按钮，改为只读观察，没按任何键。',
      demoShots: '截图',
      demoElapsed: '实测耗时',
      demoElements: '识别控件',
      demoAxTokens: '文字 Token（估算）',
      demoVisionTokens: '同窗口截图 ≈%n',
      demoMs: '%n ms',
      demoApprox: '≈%n',
      demoTokenNote: 'Token 均为估算：文字约 4 字符算 1 个，截图按同尺寸窗口的高清图计。小窗口截图本就便宜，窗口越大文字越省；全程 0 截图，纯文字模型也能用。',
      demoTokenNoteText: 'Token 为估算：文字约 4 字符算 1 个。全程 0 截图，纯文字模型也能用。',
      demoSteps: '逐步明细 · %n 步',
      demoActStatus: '检查引擎与权限',
      demoActApps: '查找计算器',
      demoActLaunch: '后台启动计算器',
      demoActWindow: '定位窗口',
      demoActObserve: '纯文字读取控件',
      demoActPress: '按 %k',
      demoActReadback: '回读结果',
      demoStepDone: '完成',
      demoStepAlready: '已在运行，只读不碰',
      demoStepNotRunning: '未运行，改为后台启动',
      demoStepItems: '%n 个控件',
      demoStepPressed: '已按下',
      demoStepSaw15: '读到 15',
      demoStepUnconfirmed: '显示值未确认',
      demoPromptLabel: '接下来，把这句贴进 DSH 对话：',
      demoPrompt: '用 Mac 桌面操作打开计算器，算 128 × 37，读出结果告诉我，不要截图。',
      demoCopy: '复制',
      demoCopied: '已复制',
      demoCopyFailed: '复制失败，请手动选中',
      demoErrLocked: 'Mac 已锁屏。解锁后点「再试一次」即可。',
      demoErrAx: '还没拿到辅助功能权限。在系统设置里允许 DeepSeek Harness 后再试。',
      demoErrEngine: '桌面引擎缺失或需要更新，按下方「命令行工具」一栏处理后再试。',
      demoErrBusy: '演示正在进行，稍等几秒再试。',
      demoErrTimeout: '这次等得太久（超过 30 秒）。确认 Mac 不卡后再试一次。',
      demoErrCalc: '计算器这次没配合好（窗口或按钮没读到），再试一次通常就好。',
      demoErrNetwork: '连不上插件。确认 DSH 正在运行，必要时重启后再试。',
      demoErrForbidden: '当前宿主版本不支持安全鉴权，升级 DSH 后即可使用「30 秒试一下」。',
      demoErrGeneric: '演示没能跑完。再试一次；反复出现就重启 DSH。',
    }
    const en = {
      checking: 'Checking…',
      ready: 'Ready',
      locked: 'Mac is locked. Unlock it to continue.',
      engine: 'Check or update the engine',
      needsPerm: 'Check Accessibility permission',
      notInstalled: 'Not installed yet',
      unsupported: 'macOS only',
      windows: 'Can see %n window(s)',
      windowsUnknown: 'The command-line tool did not run, so no windows are visible',
      summaryOn: 'Ready · can see %n window(s)',
      summaryPerm: 'Check Accessibility permission — open for steps',
      summaryOff: 'Command-line tool not found — open for what to do',
      binTitle: 'Command-line tool dsh-cu',
      binOk: 'Installed',
      binMissing: 'The program bundled with the plugin is missing. Update the plugin to the latest version in DSH, or reinstall it. If that does not help, build it yourself by running this in Terminal (needs Xcode Command Line Tools first: xcode-select --install):',
      srcBundled: 'bundled with the plugin',
      srcInstalled: '~/.dsh/bin',
      srcDev: 'dev folder',
      srcEnv: 'DSH_CU_BIN',
      copyInstall: 'Copy install command',
      copied: 'Install command copied. Paste it in Terminal; this page updates by itself once it is done',
      binOld: 'Update available',
      binOutdated: 'Text observations and verified references need the new engine. Run the command below in Terminal to update.',
      copyUpdate: 'Copy update command',
      updateCopied: 'Update command copied. Paste it in Terminal; this page updates by itself once it is done',
      screenTitle: 'Screen Recording (optional)',
      screenHint: 'Used only for screenshots and OCR. Restart DSH after granting permission.',
      axTitle: 'Accessibility permission',
      axHint: 'Accessibility lets DSH read controls, click, type and use menus. Unlock your Mac and allow DeepSeek Harness in Accessibility settings.',
      permOk: 'On',
      permMissing: 'Off',
      permUnknown: 'Unknown',
      openSettings: 'Open System Settings',
      settingsOpened: 'Opened System Settings: turn on DeepSeek Harness in the list. Screen Recording changes need a DSH restart.',
      overlayTitle: 'Cursor overlay',
      overlayRunning: 'Showing',
      overlayIdle: 'Installed, appears while working',
      overlayMissing: 'Not installed: no visible cursor, actions still work (installed together with the command-line tool)',
      showCursor: 'Show the action cursor on screen',
      showCursorHint: 'Off only hides the cursor; clicks and typing still happen.',
      plugin: 'Plugin v%v',
      guide: 'Guide',
      failed: 'That did not work: %e',
      unreachable: 'Could not read the plugin status; restart DSH and try again',
      demoTitle: 'Try it in 30 seconds',
      demoTag: '0 screenshots',
      demoIntro: 'Opens Calculator in the background, reads its controls as text and presses 7 + 8 =. If Calculator is already open, it only looks. No screenshots, no mouse takeover.',
      demoNeedsAx: 'Turn on Accessibility below to try the 30-second demo here.',
      demoTry: 'Try it',
      demoRunning: 'Running…',
      demoRunningHint: 'Working with Calculator in the background; your mouse and keyboard stay yours…',
      demoRetry: 'Try again',
      demoCollapse: 'Collapse',
      demoModeInteractive: 'Hands-on',
      demoModeReadonly: 'Read-only',
      demoHintInteractive: 'Keys were pressed in the background; your mouse and keyboard were never touched.',
      demoHintReadonly: 'Looked without pressing anything; whatever was in Calculator is left as it was.',
      demoResReadonly: 'Observed Calculator read-only; your calculation is untouched.',
      demoResInteractive: 'Worked Calculator in the background.',
      demoResPressed15: 'Pressed 7 + 8 = in the background; the window reads 15.',
      demoResUnconfirmed: 'Pressed 7 + 8 = in the background, but could not confirm the display.',
      demoResAmbiguous: 'Could not pin down every Calculator button, so it only observed and pressed nothing.',
      demoShots: 'screenshots',
      demoElapsed: 'measured time',
      demoElements: 'controls read',
      demoAxTokens: 'text tokens (est.)',
      demoVisionTokens: 'as an image ≈%n',
      demoMs: '%n ms',
      demoApprox: '≈%n',
      demoTokenNote: 'Token counts are estimates: text at about 4 characters each, images as a high-detail capture of the same window. Small windows are cheap as images; the bigger the window, the more text saves. Zero screenshots, so text-only models work too.',
      demoTokenNoteText: 'Token counts are estimates at about 4 characters each. Zero screenshots, so text-only models work too.',
      demoSteps: 'Step by step · %n steps',
      demoActStatus: 'Check engine and permissions',
      demoActApps: 'Look for Calculator',
      demoActLaunch: 'Launch Calculator in background',
      demoActWindow: 'Locate window',
      demoActObserve: 'Read controls as text',
      demoActPress: 'Press %k',
      demoActReadback: 'Read back result',
      demoStepDone: 'Done',
      demoStepAlready: 'Already open, read-only',
      demoStepNotRunning: 'Not open, launching in background',
      demoStepItems: '%n controls',
      demoStepPressed: 'Pressed',
      demoStepSaw15: 'Reads 15',
      demoStepUnconfirmed: 'Display not confirmed',
      demoPromptLabel: 'Next, paste this into a DSH chat:',
      demoPrompt: 'Use Mac desktop control to open Calculator, work out 128 × 37 and tell me the result, without screenshots.',
      demoCopy: 'Copy',
      demoCopied: 'Copied',
      demoCopyFailed: 'Could not copy; select it manually',
      demoErrLocked: 'Your Mac is locked. Unlock it, then choose Try again.',
      demoErrAx: 'Accessibility is not granted yet. Allow DeepSeek Harness in System Settings, then try again.',
      demoErrEngine: 'The desktop engine is missing or outdated. Follow the command-line tool row below, then try again.',
      demoErrBusy: 'A demo is already running. Give it a few seconds.',
      demoErrTimeout: 'That took too long (over 30 seconds). Make sure your Mac is responsive and try again.',
      demoErrCalc: 'Calculator did not cooperate this time (window or buttons not readable). Trying again usually works.',
      demoErrNetwork: 'Could not reach the plugin. Check that DSH is running; restart it if needed.',
      demoErrForbidden: 'This host version cannot verify owner permissions for the demo. Update DSH and try again.',
      demoErrGeneric: 'The demo did not finish. Try again, or restart DSH if it keeps happening.',
    }

    const fmt = (s, vars) => String(s).replace(/%([a-z])/g, (m, k) => (vars && k in vars ? String(vars[k]) : m))

    const CSS = `
.dcu{display:grid;gap:12px;color:var(--dsw-alias-label-primary);font-size:13px;line-height:1.5}
.dcu-card{border:1px solid var(--dsw-alias-settings-card-stroke,var(--dsw-alias-border-l));background:var(--dsw-alias-settings-card-fill,transparent);border-radius:12px;overflow:hidden}
.dcu-row{display:flex;align-items:flex-start;gap:12px;padding:12px 14px}
.dcu-row+.dcu-row{border-top:1px solid var(--dsw-alias-border-l)}
.dcu-main{flex:1;min-width:0;display:grid;gap:2px}
.dcu-title{font-weight:600;display:flex;align-items:center;gap:8px;flex-wrap:wrap}
.dcu-sub{color:var(--dsw-alias-label-secondary);font-size:12px}
.dcu-hint{color:var(--dsw-alias-label-tertiary);font-size:12px;margin:0}
.dcu-dot{width:9px;height:9px;border-radius:50%;flex:none;margin-top:6px;background:var(--dsw-alias-label-tertiary)}
.dcu-dot[data-s=on]{background:var(--dsw-alias-state-success-primary,#34c759);box-shadow:0 0 0 3px color-mix(in srgb,var(--dsw-alias-state-success-primary,#34c759) 22%,transparent)}
.dcu-dot[data-s=warn]{background:var(--dsw-alias-state-warn-primary,#ff9f0a)}
.dcu-dot[data-s=off]{background:var(--dsw-alias-state-error-primary,#ff453a)}
.dcu-dot[data-s=idle]{background:var(--dsw-alias-label-tertiary)}
.dcu-cmd{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:12px;padding:4px 8px;margin-top:4px;border-radius:6px;background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary);user-select:all;word-break:break-all}
.dcu-note{font-size:12px;padding:8px 12px;border-radius:10px;background:color-mix(in srgb,var(--dsw-alias-state-warn-primary,#ff9f0a) 12%,transparent);color:var(--dsw-alias-label-primary)}
.dcu-note[data-tone=ok]{background:color-mix(in srgb,var(--dsw-alias-state-success-primary,#34c759) 12%,transparent)}
.dcu-note[data-tone=err]{background:color-mix(in srgb,var(--dsw-alias-state-error-primary,#ff453a) 12%,transparent)}
.dcu-foot{display:flex;gap:10px;align-items:center;color:var(--dsw-alias-label-tertiary);font-size:12px}
.dcu-foot a{color:var(--dsw-alias-link);text-decoration:none}
.dcu-foot a:hover{text-decoration:underline}
.dcu-tag{font-size:11px;font-weight:500;padding:0 6px;border-radius:6px;border:1px solid var(--dsw-alias-border-l);color:var(--dsw-alias-label-secondary)}
.dcu-btn{font:inherit;font-size:12px;padding:4px 12px;border-radius:8px;border:1px solid var(--dsw-alias-border-l);background:transparent;color:var(--dsw-alias-label-primary);cursor:pointer;white-space:nowrap}
.dcu-btn:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover)}
.dcu-btn:disabled{opacity:.45;cursor:default}
.dcu-switch{flex:none;margin-top:2px}
.dcu-demo[data-state=hint]{opacity:.78}
.dcu-actions{display:flex;gap:6px;flex:none;flex-wrap:wrap;justify-content:flex-end}
.dcu-progress{height:2px;margin:0 14px 12px;border-radius:2px;overflow:hidden;background:var(--dsw-alias-border-l)}
.dcu-progress::after{content:"";display:block;width:40%;height:100%;border-radius:inherit;background:var(--dsw-alias-link,#0a84ff);animation:dcu-slide 1.1s cubic-bezier(.4,0,.2,1) infinite}
@keyframes dcu-slide{from{transform:translateX(-100%)}to{transform:translateX(260%)}}
.dcu-demo-body{display:grid;gap:10px;padding:0 14px 14px;animation:dcu-in .22s ease-out}
@keyframes dcu-in{from{opacity:0;transform:translateY(-3px)}}
.dcu-demo-headline{display:flex;align-items:center;gap:8px;flex-wrap:wrap;font-size:14px;font-weight:600}
.dcu-demo-headline+.dcu-hint{margin-top:-6px}
.dcu-badge{font-size:11px;font-weight:500;padding:1px 8px;border-radius:999px;white-space:nowrap;color:var(--dsw-alias-label-secondary);background:var(--dsw-alias-interactive-bg-hover)}
.dcu-badge[data-mode=interactive]{color:var(--dsw-alias-link,#0a84ff);background:color-mix(in srgb,var(--dsw-alias-link,#0a84ff) 12%,transparent)}
.dcu-metrics{display:grid;grid-template-columns:repeat(auto-fit,minmax(104px,1fr));gap:8px}
.dcu-metric{display:grid;align-content:start;gap:1px;padding:10px 12px;border-radius:10px;background:var(--dsw-alias-interactive-bg-hover)}
.dcu-metric b{font-size:18px;font-weight:600;line-height:1.25;font-variant-numeric:tabular-nums;letter-spacing:-.01em}
.dcu-metric[data-accent=ok] b{color:var(--dsw-alias-state-success-primary,#34c759)}
.dcu-metric span{font-size:11px;color:var(--dsw-alias-label-secondary)}
.dcu-metric small{font-size:11px;color:var(--dsw-alias-label-tertiary);font-variant-numeric:tabular-nums}
.dcu-steps summary{cursor:pointer;list-style:none;width:max-content;font-size:12px;color:var(--dsw-alias-label-secondary)}
.dcu-steps summary::-webkit-details-marker{display:none}
.dcu-steps summary::before{content:"›";display:inline-block;width:12px;transition:transform .15s}
.dcu-steps[open] summary::before{transform:rotate(90deg)}
.dcu-steps ol{list-style:none;margin:6px 0 0;padding:0}
.dcu-step{position:relative;display:grid;grid-template-columns:7px auto 1fr auto;gap:10px;align-items:center;padding:3px 0;font-size:12px}
.dcu-step::before{content:"";position:absolute;left:3px;top:50%;height:100%;width:1px;background:var(--dsw-alias-border-l)}
.dcu-step:last-child::before{display:none}
.dcu-step i{position:relative;width:7px;height:7px;border-radius:50%;background:var(--dsw-alias-label-tertiary)}
.dcu-step-result{min-width:0;color:var(--dsw-alias-label-secondary)}
.dcu-step-ms{color:var(--dsw-alias-label-tertiary);font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:11px;font-variant-numeric:tabular-nums}
.dcu-prompt{display:flex;align-items:center;gap:10px;padding:10px 12px;border-radius:10px;border:1px dashed var(--dsw-alias-border-l)}
.dcu-prompt-text{user-select:all;word-break:break-word}
.dcu-demo-err{display:flex;align-items:center;gap:10px}
.dcu-demo-err .dcu-note{flex:1}
@media (prefers-reduced-motion:reduce){.dcu-progress::after{animation:none;width:100%;opacity:.5}.dcu-demo-body{animation:none}.dcu-steps summary::before{transition:none}}`
    function ensureCss() {
      if (typeof document === 'undefined' || document.querySelector('style[data-plugin-css="dsh-mac-computer-use"]')) return
      const tag = document.createElement('style')
      tag.dataset.plugin = PKG
      tag.dataset.pluginCss = 'dsh-mac-computer-use'
      tag.textContent = CSS
      document.head.appendChild(tag)
    }

    // ── DSH 组件，拿不到就用朴素替身 ────────────────────────────────────────
    function Toggle({ checked, disabled, label, onChange }) {
      if (UI.Switch) return h('span', { className: 'dcu-switch' }, h(UI.Switch, { checked, disabled, label, onChange }))
      return h('input', { className: 'dcu-switch', type: 'checkbox', role: 'switch', 'aria-label': label, checked, disabled, onChange: (e) => onChange(e.target.checked) })
    }
    function Btn({ onClick, disabled, children, primary }) {
      if (UI.Button) return h(UI.Button, { variant: primary ? 'primary' : 'outline', size: 'sm', disabled, onClick }, children)
      return h('button', { type: 'button', className: 'dcu-btn', disabled, onClick }, children)
    }

    // ── 数据 ──────────────────────────────────────────────────────────────
    const postInit = (action) => ({ method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(action), credentials: 'same-origin' })
    async function fetchState(action) {
      const res = await fetch(ROUTE, action ? postInit(action) : { credentials: 'same-origin', cache: 'no-store' })
      if (!res.ok) throw new Error(`HTTP ${res.status}`)
      return res.json()
    }

    /** 演示单独请求、从不抛错：返回体只有 { demo }，不能经 act() 覆盖面板状态；409 是已有演示在跑。 */
    async function postDemo() {
      let res
      try { res = await fetch(ROUTE, postInit({ action: 'demo' })) } catch (_) { return { ok: false, code: 'NETWORK' } }
      if (res.status === 409) return { ok: false, code: 'DEMO_BUSY' }
      if (res.status === 403) return { ok: false, code: 'FORBIDDEN' }
      let body = null
      try { body = await res.json() } catch (_) {}
      const demo = body && body.demo && typeof body.demo === 'object' ? body.demo : null
      return res.ok && demo ? demo : { ok: false, code: 'NETWORK' }
    }

    async function copyText(text) {
      try {
        if (typeof navigator !== 'undefined' && navigator.clipboard && navigator.clipboard.writeText) {
          await navigator.clipboard.writeText(text)
          return true
        }
      } catch (_) {}
      // 剪贴板 API 不可用（权限或旧内核）时退回到只读文本框 + execCommand
      try {
        if (typeof document === 'undefined' || !document.body) return false
        const box = document.createElement('textarea')
        box.value = text
        box.setAttribute('readonly', '')
        box.style.position = 'fixed'
        box.style.opacity = '0'
        document.body.appendChild(box)
        box.select()
        const ok = document.execCommand('copy')
        box.remove()
        return !!ok
      } catch (_) {
        return false
      }
    }

    /** 2.5 秒刷一次；页面藏起来时不刷。 */
    function useDesktopState() {
      const [state, setState] = useState(null)
      const [error, setError] = useState('')
      const alive = useRef(true)
      const load = useCallback(async () => {
        try {
          const s = await fetchState()
          if (alive.current) { setState(s); setError('') }
        } catch (e) {
          if (alive.current) setError(String((e && e.message) || e))
        }
      }, [])
      useEffect(() => {
        alive.current = true
        load()
        const timer = setInterval(() => {
          if (typeof document === 'undefined' || document.visibilityState !== 'hidden') load()
        }, 2500)
        return () => { alive.current = false; clearInterval(timer) }
      }, [load])
      const act = useCallback(async (action) => {
        const s = await fetchState(action)
        if (alive.current) setState(s)
        return s
      }, [])
      return { state, error, act }
    }

    function phaseOf(s) {
      if (!s) return 'checking'
      if (s.platform && s.platform !== 'darwin') return 'unsupported'
      if (!s.bin) return 'off'
      const p = s.perms || {}
      if (p.sessionState === 'locked') return 'locked'
      if (s.bin.outdated || s.windows == null) return 'engine'
      if (p.ax !== true) return 'warn'
      return 'on'
    }

    // ── 概要（行卡片上的一句话）────────────────────────────────────────────
    function Summary({ t }) {
      const { state } = useDesktopState()
      const p = phaseOf(state)
      if (p === 'checking') return t('checking')
      if (p === 'unsupported') return t('unsupported')
      if (p === 'off') return t('summaryOff')
      if (p === 'locked' || p === 'engine') return t(p)
      if (p === 'warn') return t('summaryPerm')
      return fmt(t('summaryOn'), { n: state.windows })
    }

    // ── 30 秒试一下 ───────────────────────────────────────────────────────
    const DEMO_IDLE = { phase: 'idle' }
    const own = (map, k) => typeof k === 'string' && Object.prototype.hasOwnProperty.call(map, k)
    const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? Math.max(0, Math.round(v)) : null)

    // 后端（plugin/demo.js）只回中文原文；这里仅用来匹配到字典键，界面一律显示本地化文案
    const RESULT_KEYS = {
      '已只读观察计算器，保留当前计算。': 'demoResReadonly',
      '已按 7 + 8 =，窗口回读到 15。': 'demoResPressed15',
      '已按 7 + 8 =，AX 未确认显示结果。': 'demoResUnconfirmed',
      '计算器按钮未能全部唯一识别，已只读观察。': 'demoResAmbiguous',
    }
    const STEP_RESULT_KEYS = {
      '已完成': 'demoStepDone', '计算器已运行': 'demoStepAlready', '计算器未运行': 'demoStepNotRunning',
      'AX 已接受按键': 'demoStepPressed', '回读到 15': 'demoStepSaw15', '显示值未确认': 'demoStepUnconfirmed',
    }
    const STEP_ITEMS = /^(\d+) 个 AX 条目$/
    const STEP_ACTION_KEYS = {
      status: 'demoActStatus', apps: 'demoActApps', launch: 'demoActLaunch', window: 'demoActWindow',
      observe: 'demoActObserve', 'observe result': 'demoActReadback',
    }
    const DEMO_ERRORS = {
      SESSION_LOCKED: 'demoErrLocked', AX_DENIED: 'demoErrAx', ENGINE_OUTDATED: 'demoErrEngine', ENGINE_UNAVAILABLE: 'demoErrEngine',
      DEMO_BUSY: 'demoErrBusy', DEMO_TIMEOUT: 'demoErrTimeout', NETWORK: 'demoErrNetwork', FORBIDDEN: 'demoErrForbidden',
      WINDOW_UNAVAILABLE: 'demoErrCalc', AX_UNAVAILABLE: 'demoErrCalc', STALE_REF: 'demoErrCalc', PROCESS_EXITED: 'demoErrCalc',
      LAUNCH_FAILED: 'demoErrCalc', ACTION_FAILED: 'demoErrCalc', DISABLED: 'demoErrCalc',
    }
    const HARD_ERRORS = ['NETWORK', 'DEMO_FAILED']

    function resultLine(t, r) {
      const text = typeof r.resultText === 'string' ? r.resultText.trim() : ''
      if (own(RESULT_KEYS, text)) return t(RESULT_KEYS[text])
      return t(r.mode === 'interactive' ? 'demoResInteractive' : 'demoResReadonly')
    }
    function stepAction(t, action) {
      const a = typeof action === 'string' ? action : ''
      if (own(STEP_ACTION_KEYS, a)) return t(STEP_ACTION_KEYS[a])
      const press = /^press (.+)$/.exec(a)
      return press ? fmt(t('demoActPress'), { k: press[1] }) : a
    }
    function stepResult(t, result) {
      const r = typeof result === 'string' ? result.trim() : ''
      if (own(STEP_RESULT_KEYS, r)) return t(STEP_RESULT_KEYS[r])
      const items = STEP_ITEMS.exec(r)
      return items ? fmt(t('demoStepItems'), { n: items[1] }) : null
    }

    /** 演示状态：idle → running → done / error。用 ref 防连点，跟页面其它开关的 busy 互不影响。 */
    function useDemo() {
      const [demo, setDemo] = useState(DEMO_IDLE)
      const [copied, setCopied] = useState('')
      const inflight = useRef(false)
      const alive = useRef(true)
      const copyTimer = useRef(null)
      useEffect(() => {
        alive.current = true
        return () => { alive.current = false; if (copyTimer.current) clearTimeout(copyTimer.current) }
      }, [])
      const start = useCallback(async () => {
        if (inflight.current) return
        inflight.current = true
        setDemo({ phase: 'running' })
        setCopied('')
        let d
        try { d = await postDemo() } finally { inflight.current = false }
        if (!alive.current) return
        setDemo(d && d.ok === true ? { phase: 'done', result: d } : { phase: 'error', code: String((d && d.code) || 'DEMO_FAILED') })
      }, [])
      const collapse = useCallback(() => {
        if (inflight.current) return
        setDemo(DEMO_IDLE)
        setCopied('')
      }, [])
      const copy = useCallback(async (text) => {
        const ok = await copyText(text)
        if (!alive.current) return
        setCopied(ok ? 'ok' : 'fail')
        if (copyTimer.current) clearTimeout(copyTimer.current)
        copyTimer.current = setTimeout(() => { if (alive.current) setCopied('') }, 2000)
      }, [])
      return { demo, copied, start, collapse, copy }
    }

    function demoResult(t, r, copied, copy) {
      const interactive = r.mode === 'interactive'
      const shots = num(r.screenshots), elapsed = num(r.elapsedMs), elements = num(r.elements)
      const ax = num(r.approxAxTokens), vision = num(r.approxVisionTokens)
      // 只展示后端真实给出的数字；缺的格子不画，不补假值
      const tile = (value, label, sub, accent) => value == null ? null
        : h('div', { className: 'dcu-metric', 'data-accent': accent }, h('b', null, value), h('span', null, label), sub ? h('small', null, sub) : null)
      const steps = Array.isArray(r.steps) ? r.steps.filter((s) => s && typeof s === 'object') : []
      return [
        h('div', { key: 'headline', className: 'dcu-demo-headline' },
          h('span', null, resultLine(t, r)),
          h('span', { className: 'dcu-badge', 'data-mode': interactive ? 'interactive' : 'readonly' }, t(interactive ? 'demoModeInteractive' : 'demoModeReadonly'))),
        h('p', { key: 'mode', className: 'dcu-hint' }, t(interactive ? 'demoHintInteractive' : 'demoHintReadonly')),
        h('div', { key: 'metrics', className: 'dcu-metrics' },
          tile(shots == null ? null : String(shots), t('demoShots'), null, shots === 0 ? 'ok' : undefined),
          tile(elapsed == null ? null : fmt(t('demoMs'), { n: elapsed }), t('demoElapsed')),
          tile(elements == null ? null : String(elements), t('demoElements')),
          tile(ax == null ? null : fmt(t('demoApprox'), { n: ax }), t('demoAxTokens'), vision == null ? null : fmt(t('demoVisionTokens'), { n: vision }))),
        ax == null ? null : h('p', { key: 'note', className: 'dcu-hint' }, t(vision == null ? 'demoTokenNoteText' : 'demoTokenNote')),
        steps.length ? h('details', { key: 'steps', className: 'dcu-steps' },
          h('summary', null, fmt(t('demoSteps'), { n: steps.length })),
          h('ol', null, steps.map((s, i) => h('li', { key: i, className: 'dcu-step' },
            h('i', { 'aria-hidden': 'true' }),
            h('span', null, stepAction(t, s.action)),
            h('span', { className: 'dcu-step-result' }, stepResult(t, s.result)),
            num(s.elapsedMs) == null ? null : h('span', { className: 'dcu-step-ms' }, fmt(t('demoMs'), { n: num(s.elapsedMs) })))))) : null,
        h('div', { key: 'prompt', className: 'dcu-prompt' },
          h('div', { className: 'dcu-main' },
            h('span', { className: 'dcu-sub' }, t('demoPromptLabel')),
            h('span', { className: 'dcu-prompt-text' }, t('demoPrompt'))),
          h(Btn, { onClick: () => copy(t('demoPrompt')) }, t(copied === 'ok' ? 'demoCopied' : copied === 'fail' ? 'demoCopyFailed' : 'demoCopy'))),
      ]
    }

    function demoSection({ t, p, demo: d, busy, run }) {
      const { phase } = d.demo
      if (phase === 'idle' && p === 'warn') {
        return h('div', { className: 'dcu-card dcu-demo', 'data-state': 'hint' },
          h('div', { className: 'dcu-row' },
            h('div', { className: 'dcu-main' },
              h('div', { className: 'dcu-title' }, t('demoTitle')),
              h('p', { className: 'dcu-hint' }, t('demoNeedsAx')))))
      }
      if (phase === 'idle' && p !== 'on') return null
      const running = phase === 'running'
      const shown = phase === 'done' || phase === 'error'
      const code = d.demo.code
      const head = h('div', { className: 'dcu-row' },
        h('div', { className: 'dcu-main' },
          h('div', { className: 'dcu-title' }, t('demoTitle'), h('span', { className: 'dcu-tag' }, t('demoTag'))),
          h('p', { className: 'dcu-hint' }, t(running ? 'demoRunningHint' : 'demoIntro'))),
        shown
          ? h('div', { className: 'dcu-actions' },
            h(Btn, { onClick: d.start }, t('demoRetry')),
            h(Btn, { onClick: d.collapse }, t('demoCollapse')))
          : h(Btn, { primary: true, disabled: running, onClick: d.start }, t(running ? 'demoRunning' : 'demoTry')))
      const body = running
        ? h('div', { className: 'dcu-progress', role: 'progressbar', 'aria-label': t('demoRunning') })
        : phase === 'done'
        ? h('div', { className: 'dcu-demo-body', 'aria-live': 'polite' }, ...demoResult(t, d.demo.result, d.copied, d.copy))
        : phase === 'error'
        ? h('div', { className: 'dcu-demo-body', 'aria-live': 'polite' },
          h('div', { className: 'dcu-demo-err' },
            h('div', { className: 'dcu-note', role: 'status', 'data-tone': HARD_ERRORS.includes(code) || !own(DEMO_ERRORS, code) ? 'err' : undefined },
              t(own(DEMO_ERRORS, code) ? DEMO_ERRORS[code] : 'demoErrGeneric')),
            code === 'AX_DENIED'
              ? h(Btn, { disabled: busy, onClick: () => run({ action: 'openSettings', pane: 'ax' }, t('settingsOpened')) }, t('openSettings'))
              : null))
        : null
      return h('div', { className: 'dcu-card dcu-demo', 'data-state': phase, 'aria-busy': running ? 'true' : undefined }, head, body)
    }

    // ── 设置页 ────────────────────────────────────────────────────────────
    function Page({ t }) {
      const { state, error, act } = useDesktopState()
      const [busy, setBusy] = useState(false)
      const [note, setNote] = useState(null)
      const demo = useDemo()
      const p = phaseOf(state)

      const run = async (action, ok) => {
        setBusy(true)
        try {
          const s = await act(action)
          if (s.actionError) setNote({ tone: 'err', text: fmt(t('failed'), { e: s.actionError }) })
          else setNote(ok ? { tone: 'ok', text: ok } : null)
        } catch (e) {
          setNote({ tone: 'err', text: fmt(t('failed'), { e: String((e && e.message) || e) }) })
        } finally {
          setBusy(false)
        }
      }

      const statusTitle = { locked: t('locked'), engine: t('engine'), checking: t('checking'), on: t('ready'), warn: t('needsPerm'), off: t('notInstalled'), unsupported: t('unsupported') }[p]
      const status = h('div', { className: 'dcu-card' },
        h('div', { className: 'dcu-row' },
          h('span', { className: 'dcu-dot', 'data-s': p === 'unsupported' ? 'off' : p === 'checking' ? 'idle' : ['locked','engine'].includes(p) ? 'warn' : p }),
          h('div', { className: 'dcu-main' },
            h('div', { className: 'dcu-title' }, statusTitle),
            state && state.bin
              ? h('div', { className: 'dcu-sub' }, state.windows == null ? t('windowsUnknown') : fmt(t('windows'), { n: state.windows }))
              : null)))

      // 一行清单：状态点 + 标题 + 说明 + 右侧按钮
      const item = (key, dot, title, sub, extra, button) => h('div', { key, className: 'dcu-row' },
        h('span', { className: 'dcu-dot', 'data-s': dot }),
        h('div', { className: 'dcu-main' },
          h('div', { className: 'dcu-title' }, title, sub ? h('span', { className: 'dcu-tag' }, sub) : null),
          extra),
        button)

      const permItem = (key, value, title, hint) => item(key,
        value === true ? 'on' : value === false ? 'off' : 'idle',
        title,
        value === true ? t('permOk') : value === false ? t('permMissing') : t('permUnknown'),
        h('p', { className: 'dcu-hint' }, hint),
        value !== true ? h(Btn, { disabled: busy, onClick: () => run({ action: 'openSettings', pane: key }, t('settingsOpened')) }, t('openSettings')) : null)

      const checklist = state && state.platform === 'darwin' ? h('div', { className: 'dcu-card' },
        state.bin && state.bin.outdated
          ? item('bin', 'warn', t('binTitle'), t('binOld'),
            h('div', null, h('p', { className: 'dcu-hint' }, t('binOutdated')), h('div', { className: 'dcu-cmd' }, state.updateCmd)),
            h(Btn, { disabled: busy, onClick: () => run({ action: 'copyUpdate' }, t('updateCopied')) }, t('copyUpdate')))
          : state.bin
          ? item('bin', 'on', t('binTitle'), t('binOk') + ' · ' + t({ bundled: 'srcBundled', installed: 'srcInstalled', dev: 'srcDev', env: 'srcEnv' }[state.bin.source] || 'srcInstalled'))
          : item('bin', 'off', t('binTitle'), null,
            h('div', null, h('p', { className: 'dcu-hint' }, t('binMissing')), h('div', { className: 'dcu-cmd' }, state.installCmd)),
            h(Btn, { primary: true, disabled: busy, onClick: () => run({ action: 'copyInstall' }, t('copied')) }, t('copyInstall'))),
        permItem('ax', state.perms && state.perms.ax, t('axTitle'), t('axHint')),
        permItem('screen', state.perms && state.perms.screen, t('screenTitle'), t('screenHint')),
        item('overlay',
          state.overlay && state.overlay.running ? 'on' : state.overlay && state.overlay.installed ? 'idle' : 'warn',
          t('overlayTitle'), null,
          h('p', { className: 'dcu-hint' }, state.overlay && state.overlay.running ? t('overlayRunning') : state.overlay && state.overlay.installed ? t('overlayIdle') : t('overlayMissing')),
          null)) : null

      const switches = state && state.platform === 'darwin' ? h('div', { className: 'dcu-card' },
        h('div', { className: 'dcu-row' },
          h('div', { className: 'dcu-main' },
            h('div', { className: 'dcu-title' }, t('showCursor')),
            h('p', { className: 'dcu-hint' }, t('showCursorHint'))),
          h(Toggle, { label: t('showCursor'), checked: state.showCursor !== false, disabled: busy, onChange: (on) => run({ action: 'cursor', on }) }))) : null

      const notes = [
        error && !state ? { tone: 'err', text: t('unreachable') } : null,
        note,
      ].filter(Boolean)

      return h('div', { className: 'dcu' },
        status,
        state && state.platform === 'darwin' ? demoSection({ t, p, demo, busy, run }) : null,
        checklist,
        switches,
        ...notes.map((n, i) => h('div', { key: `n${i}`, className: 'dcu-note', 'data-tone': n.tone }, n.text)),
        h('div', { className: 'dcu-foot' },
          state && state.plugin ? h('span', null, fmt(t('plugin'), { v: state.plugin })) : null,
          h('a', { href: REPO, target: '_blank', rel: 'noopener noreferrer' }, t('guide'))))
    }

    function makeCard(boundT) {
      return function DesktopControlCard(props) {
        ensureCss()
        const t = typeof props.t === 'function' ? props.t : boundT
        return props.view === 'summary' ? h(Summary, { t }) : h(Page, { t })
      }
    }

    function apply(ctx) {
      const t = ctx.locale && typeof ctx.locale.bind === 'function' ? ctx.locale.bind(NS) : (k) => zh[k] || k
      if (ctx.locale && typeof ctx.locale.register === 'function') {
        ctx.effect(() => ctx.locale.register(NS, { zh, en }), 'dsh-mac-computer-use: dictionaries')
      }
      const Card = makeCard(t)
      const mount = (name, key) => {
        const reg = () => ctx.slots.register({ name, key, locale: NS }, Card)
        ctx.effect(() => (typeof ctx.slots.inject === 'function' ? ctx.slots.inject(name, reg) : reg()), `dsh-mac-computer-use: ${name}`)
      }
      mount('plugins.bundle.config', PKG)
      mount('plugins.row.config', `${PKG}#${ROW}`)
    }

    exports.apply = apply
    exports.inject = ['slots', 'locale']
    return module.exports
  },
})
