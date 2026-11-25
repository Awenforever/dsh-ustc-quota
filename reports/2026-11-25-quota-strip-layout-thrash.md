# DSH 桌面版性能归因报告：QuotaStrip 在 render 期做同步布局测量导致 UI 主线程饱和

- **日期**：2026-11-25
- **调查方式**：DSH 以 `--remote-debugging-port=0` 启动；通过 CDP 连接真实页面 `dsh-app://app/`，使用 `Performance` / `Profiler` / `Debugger` 只读采样，未修改 DOM、插件或进程。
- **环境**：Windows 11，DSH Desktop `0.2.2-rc.5`（Electron 44.7.0 / Chromium 152.0.7977.130），NVIDIA RTX 4060 Ti，2560×1440 @ DPR 1.5，8 核 / 32GB。
- **结论一句话**：不是 GPU、不是 Electron 整体、也不是 panel-dock；头号热点是 `ustc-quota-plugin/client.js` 的 `QuotaStrip` 在 **render 阶段**用隐藏探针 + 循环 `getBoundingClientRect()` 测量列宽，触发了持续的全页 layout thrashing。

---

## 1. 摘要（TL;DR）

`QuotaStrip` 在每次 React render 的组件 body 里：

1. 创建隐藏 `span` 探针并 `appendChild` 到卡片根节点；
2. 对每个 key × 3 个窗口（`3h` / `12h` / `24h`）写 `textContent`，然后**立刻** `getBoundingClientRect()`；
3. 循环结束后移除探针。

这等于**每次渲染执行 `keys × 3` 次强制同步布局**，而且是典型的「写 → 读 → 写 → 读」layout thrashing。当前页面约 24,196 个节点，宿主又有大量 `:has()` 规则；你之前的报告在 6.8k 节点时实测单次样式重算就要 **184–537ms**。在这个规模下，一次 render 就能吃掉数百 ms 到 1s 级主线程，quota 轮询/刷新/悬停每触发一次 render，就再卡一次。

实测（真实窗口、只读）：

| 指标 | 数值 |
|---|---|
| 3 秒 CPU profile 中 `getBoundingClientRect` 占比 | **68.1%**（2427 / 3563 采样） |
| 同一 profile 中 `(idle)` / `(program)` | 14.9% / 12.2% |
| 20 秒采样中 UI renderer（PID 77872）CPU | **97.8% 单核**（19.56s / 20s） |
| 2 秒 `requestAnimationFrame` 实测 FPS | **20.49**（`hasFocus=true`、`visibility=visible`） |
| GPU | RTX 4060 Ti，ANGLE D3D11，`gpu_compositing=enabled`；GPU 进程 34.4% 单核 |
| 页面节点数 / 元素数 | 24,196 / 7,020；5 个动画；无 canvas/video |

---

## 2. 关键证据

### 2.1 CPU profile 调用栈

3 秒采样（`Profiler.setSamplingInterval=500`）的热点栈：

```text
getBoundingClientRect (2427 hits, 68.1%)
  ← QuotaStrip
    ← React 调度器 (index-Ciz7DZxv.js)
      ← (root)
```

`QuotaStrip` 来自当前加载的 settings plugin 虚拟 bundle：

```text
dsh-app://app/plugins/??@deepseek-ai/dsh-client-ui-settings-plugins/client.js,
  @deepseek-ai/dsh-client-ui-settings-shell/client.js,
  @deepseek-ai/dsh-client-ui-settings-agent-loop/...
```

通过 `Debugger.getScriptSource` 读取该 bundle 后确认：bundle 中的 `QuotaStrip` 与你的源码 `ustc-quota-plugin/client.js:1108` 是同一份代码（注释、隐藏探针、`appendChild(probe)`、循环 GBR 都一致）。**改源码即可，不需要改官方 settings bundle。**

### 2.2 热代码位置

源码：`ustc-quota-plugin/client.js`

- `QuotaStrip` 组件：**L1108**
- render 内的探针测量：**L1726–L1760**
  - 创建探针：L1729
  - `appendChild(probe)`：L1736
  - 每个窗口 × 每个 key 写文本后读宽度：**L1748**、**L1757**
  - 移除探针：L1759
- `WINDOW_IDS = ['3h', '12h', '24h']`：**L40**
- `ResizeObserver`（不是热点，不要误删）：L1327–L1338
- quota 轮询调度：L1297 / L1304（默认 15s，服务端可返回 `pollAfterMs`，错误时常见 5s）
- 更新检查间隔 `UPDATE_INTERVAL_MS = 24h`：L42 / L1255
- `visibleProp === false` 时提前返回，探针不会执行：L1347–L1349

核心代码形态（简化）：

```js
// 在 QuotaStrip 的 render body 中，不是 effect、不是事件回调
const probe = document.createElement('span');
probe.style.position = 'absolute';
probe.style.visibility = 'hidden';
rootNode.appendChild(probe);

for (const windowId of WINDOW_IDS) {
  for (const key of keys) {
    probe.textContent = formatNumber(...);       // 写
    widest = Math.max(widest, probe.getBoundingClientRect().width); // 读，强制 layout
  }
}
rootNode.removeChild(probe);
```

### 2.3 为什么以前被排除

你之前的报告里 `QuotaStrip` 只有约 **13ms**，那是 **JS 自时间**；`getBoundingClientRect()` 触发的 **native 布局时间**不计入 JS 自时间。之前 1920×983 / 6.8k 节点时，这个布局成本还没有成为主因；现在 2560×1440 / DPR 1.5 / 24k 节点，加上宿主的 `:has()`，它变成了 68%。

### 2.4 触发频率

`QuotaStrip` 每次 render 都会重跑探针测量。当前会触发 render 的路径包括：

- quota 轮询刷新（正常 15s；失败常见 5s 退避，见 L1297 / L1304）；
- 刷新/加载/错误状态变化（`setRefreshing` / `setLoading` / `setError` / `setSnapshot`）；
- 悬停状态（`cardHovered` / `markHovered`）；
- 更新检查状态（虽为 24h 一次，但每次也会触发 render）；
- panel-dock 的 700ms sync（`panel-dock/client.js:516` 附近）如果导致 `QuotaPanel` 重渲染，也会连带 `QuotaStrip` 重渲染（需确认 props 稳定性）。

网络不稳时（附件里的 `ERR_NETWORK_CHANGED` / SSL handshake 错误），quota 快照请求可能持续失败并按 5s 重试，从而放大渲染频率。先修探针，再考虑轮询退避，能同时降低单次成本和触发次数。

### 2.5 已排除项

- **GPU**：RTX 4060 Ti、ANGLE D3D11、`gpu_compositing=enabled`、`rasterization=enabled`，不是软件渲染；GPU 不是 20 FPS 的主因。
- **panel-dock**：源码中有 8 处 `getBoundingClientRect`，但 profile 中 panel-dock 的 GBR 只有 1 个采样；它不在热路径。dock 的 700ms sync 做了 `sameAnchors` 比较，本身不是热点。
- **旧 SVG spinner**：当前只有 5 个合成动画（2 个 `dsh-spinner-ring-spin` + 3 个 `pdDeckChevron`），无 canvas/video；之前报告里的 SVG spin/dash 满载问题当前不是主因。
- **更新检查刷屏 / SSL 错误**：插件自身更新间隔是 24h（L42），附件里的重复 “Checking for update” 更像是 DSH app updater/网络代理导致；是噪声，不是 20 FPS 的主因。

---

## 3. 次要拖累（不是本次修复目标）

- 采样时 DSH 共 **24 个进程**：
  - 5 个 Chromium 进程：browser（38620）、renderer（77872）、GPU（33596）、network（67684）、audio（60448）；
  - **19 个同 exe 的 Node / agent 子进程**（父进程 59968，每个约 59–62MB private、9 线程），不在 DevTools 的进程列表里。
- 总私有内存 **4.49GB**，总 working set **5.54GB**；系统 32GB RAM 仅剩约 4.45GB，commit **54.4 / 84.29GB**，`pages/sec ≈ 1,482`，磁盘队列约 1。
- 这 19 个 worker 的 CPU 不高（每个约 0.5–3.5% 单核），不是 20 FPS 的直接原因；但会造成内存/换页压力，重启 DSH 或关闭空闲 agent 会话可以释放。
- 采样时 10:16–10:17 出现约 10 个 worker 的突发；同一时间附近有 panel-dock 0.7.6 构建（10:16:44）与 quota `client.js` 修改（10:17:19）。这是时间相关性，不足以断定因果；若它们在任务结束后仍常驻，建议单独查 DSH/agent 的进程生命周期。

---

## 4. 修复方案

### 4.1 立刻做 A/B 验证（不改代码）

在 panel-dock 里把 `ustc-quota` 面板隐藏/移除，或在插件管理器停用 `dsh-ustc-quota`，让 `QuotaStrip` 不再渲染（`visible=false` 时会在 L1347 提前返回，探针不会执行），再用同样的 CDP profile 对比：

- 预期：`getBoundingClientRect` 占比从 68% 掉到个位数，renderer 从 97.8% 单核明显下降，FPS 回升。
- 这一步只用于确认归因；**不要把“CSS 隐藏”当成最终修复**。

同时重启一次 DSH，清掉 19 个常驻 worker、释放约 4.5GB 私有内存，再做基线/修复后对比。

### 4.2 代码修复（推荐，按收益排序）

**A. 把列宽测量移出 render（必须）**

- 首选：用 **Canvas `measureText`** 在相同 `font-family / font-size / font-weight` 下计算 key/value 文本宽度，完全不碰 DOM、不触发布局；
- 或者直接用 CSS `max-content` / `table-layout: auto` 让浏览器完成列宽排版，**删掉探针和 `getBoundingClientRect()`**；
- 如果必须量 DOM：放到 `useLayoutEffect`，按 `[keys, snapshot, font, wideLayout]` 做 `useMemo` 缓存，批量写完文本后**一次**读取；绝不能保留 render 内的 `appendChild` / `removeChild` / 循环 GBR。

示例（Canvas 测量，保留现有列宽变量）：

```js
function measureTextWidth(text, font) {
  const canvas = measureTextWidth._canvas
    || (measureTextWidth._canvas = document.createElement('canvas'));
  const ctx = canvas.getContext('2d');
  ctx.font = font;
  return ctx.measureText(text).width;
}

// render 外/useMemo 内计算，依赖数据而不是每次 render
const valueWidths = React.useMemo(() => {
  const widths = new Map();
  for (const windowId of WINDOW_IDS) {
    let widest = 0;
    for (const key of keys) {
      // 与现有逻辑相同的文本
      widest = Math.max(widest, measureTextWidth(text, '650 10px <same-font>'));
    }
    widths.set(windowId, Math.ceil(widest));
  }
  return widths;
}, [keys, /* font/dpr 相关依赖 */]);
```

**B. 降低 render 频率 / 隔离状态（强烈建议）**

- 用 `React.memo` / `useMemo` 把表格主体从 `QuotaStrip` 的更新、刷新、悬停状态中隔离出来；
- 后台轮询成功但数据未变化时不要 `setState`（对 snapshot 做浅比较/版本比较）；
- 出错时保留旧数据，做指数退避（例如 5s → 10s → 30s），不要在失败时反复重建整个卡片；
- 确认 panel-dock 重渲染不会连带 `QuotaStrip`：给 `QuotaPanel` / `QuotaStrip` 稳定的 props，必要时 `React.memo`；
- 隐藏/不可见时不要继续轮询或测量。

**C. Host 层（单独问题，不要在本任务里大改）**

你之前的报告已经定位到宿主侧的放大器：

- 87 条 `:has()` 规则让单次样式重算达到 184–537ms；
- 消息行 class 子树失效、轮次轨按钮重复入布局、shimmer 等。

建议按 `panel-dock/reports/2026-11-24-upstream-issue-render-cost.md` 与 `2026-11-24-host-invalidation-hotspots.md` 的方案处理：收窄 `:has()`、长转录区虚拟化 / `content-visibility: auto`、减少 class 子树失效。这些能把单次布局成本降下来，所有组件都会受益，但**不属于本次 quota 插件修复的必须范围**。

### 4.3 验收标准（建议）

在相同窗口、相同数据、相同调试方式下：

- 5 秒 CPU profile：`getBoundingClientRect` 占比 **< 5%**；
- renderer 单核占用 **< 20%**（目标；若宿主 `:has()` 仍是残余瓶颈，单独注明）；
- FPS **≥ 50**（目标 ~60；以 A/B 对比为准）；
- `QuotaStrip` 显示 vs 隐藏的 CPU/FPS 差异接近 0（说明修复后它不再是热点）；
- 功能回归：quota 刷新、左右布局切换、窄宽度布局、悬停/更新提示、加载/错误态、dock 拖拽/吸附均正常；
- 无新增 console error / unhandled rejection。

---

## 5. 复现与测量方法

1. DSH 启动参数包含 `--remote-debugging-port=0`；实际端口从  
   `%APPDATA%\@deepseek-ai\dsh-desktop\DevToolsActivePort` 读取（第一行是端口，第二行是 browser WS 路径）。
2. 用任意 CDP 客户端连接 `http://127.0.0.1:<port>/json/list`，取 `page` 目标（`dsh-app://app/`）。
3. 关键调用：
   - `Performance.enable` + `Performance.getMetrics`：TaskDuration / LayoutDuration / JSHeapUsedSize / Nodes；
   - `Profiler.enable` → `Profiler.setSamplingInterval(500)` → `Profiler.start` → 3–5s → `Profiler.stop`，按 `hitCount` 聚合；
   - `Runtime.evaluate` 测 FPS：
     ```js
     new Promise(resolve => {
       let frames = 0; const t0 = performance.now();
       function tick(){ frames++; const dt = performance.now() - t0;
         if (dt < 2000) requestAnimationFrame(tick);
         else resolve({fps: +(frames/(dt/1000)).toFixed(2), ms: Math.round(dt),
                       visibility: document.visibilityState}); }
       requestAnimationFrame(tick);
     })
     ```
   - `Debugger.enable` + `Debugger.scriptParsed` / `getScriptSource`：确认加载的 `QuotaStrip` 与源码一致（可省略，但能排除官方 bundle 误判）；
   - 可选：`Target.getTargets` 看页面/worker 目标，`SystemInfo.getInfo` 看 GPU 状态。
4. 本次使用的参考脚本（临时目录，可能被清理）：
   - `C:\Users\king_\AppData\Local\Temp\dsh_profile_stack.mjs`
   - `C:\Users\king_\AppData\Local\Temp\dsh_probe.mjs`
   - `C:\Users\king_\AppData\Local\Temp\dsh_scripts.mjs`

---

## 6. 关键文件地图

| 作用 | 路径 | 关键位置 |
|---|---|---|
| 热点组件源码 | `E:\__VIVE__\Documents\deepseek-harness\default-workspace\ustc-quota-plugin\client.js` | QuotaStrip L1108；探针 L1726–1760 |
| panel-dock（非热点） | `E:\__VIVE__\Documents\deepseek-harness\default-workspace\panel-dock\client.js` | 700ms sync L516 附近；本任务不要大改 |
| 宿主性能报告 1 | `...\panel-dock\reports\2026-11-24-host-invalidation-hotspots.md` | :has() / 子树失效原因计数 |
| 宿主性能报告 2 | `...\panel-dock\reports\2026-11-24-upstream-issue-render-cost.md` | 单次样式重算 184–537ms；spinner/虚拟化建议 |
| 宿主性能报告 3 | `...\panel-dock\reports\2026-11-24-host-spinner-paint-cost.md` | SVG spinner 的 paint/layout 成本（已部分修复） |

---

## 7. 备注 / 边界

- 本报告只读采样，没有修改 DSH 的 DOM、插件源码或进程；`Debugger` 已关闭。
- DSH 当前以管理员权限运行并开放调试端口；**分析完成后应正常重启且不带 `--remote-debugging-port`**，否则本机任意程序都可以驱动界面。
- 本次任务与 F1 / Snow Shot 的快捷键问题无关，不要改动相关程序或配置。