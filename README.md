# dsh-ustc-quota

[GitHub](https://github.com/Awenforever/dsh-ustc-quota) · MIT

在 **DeepSeek Harness（DSH）** 和 **中国科大「词元工坊」TokenWorks** 的左侧栏里，显示 USTC 模型额度的 **3h / 12h / 24h** 进度、已用额度、上限、百分比和重置时间；从 **2.0.0** 起，它同时是 USTC 多账号的**号池**：

- 每把 Key 是一个**原生 provider 行**（`ustc-<id>`），流量照常走 DSH 自己的模型调用，**没有代理、没有转发、没有请求重编码**。
- 新会话自动落到当前**最闲的 Key**（默认模型轮转），已有会话在当前 Key 任一窗口的剩余**绝对金额**进入 $3 安全余量时，自动迁移到仍有余量的下一把（3.32.0 起不再用 90% 百分比判定；3.32.1 修正近墙刷新/重置边界/探针失败与 failover 竞态）。
- 卡片里当前会话用的那把 Key 带 `*`，与模型选择器里选中的 provider 一致。
- 2.0.0 之前由独立的 `dsh-ustc-provider-manager` 插件承担号池；该插件已归档，功能并入本插件。

## 3.40.1 信号归一化补全：真实多模态 400、404 与 compaction 413（2026-12-31）

- **来源**：复核用户 2026-12-08 提供的 USTC HTTP 状态码含义对照表（400 请求无效、401 Key 无效、403 Key 无权限、404 无可用上游、413 请求体过大、422 额度不足、429 限流、>=500 服务器错误）。该表已内置于 `UPSTREAM_CODES`；3.40.0 的多模态匹配误用了截断日志里的 `supports only text` 文案，且把图片总数当成了 `offloadImages`。
- **修复**：
  - `400 Invalid multimodal request ... carries N image items, above this model's limit of M` → `IMAGE_OFFLOAD_REQUIRED`，`offloadImages = N - M`（实测 17→7、11→1、46→36）；没有 limit 的 `supports only text` 变体仍卸载全部 N 张；
  - 原始 `404 status code (no body)` / 404 无可用上游 → `SERVER`（保留 status 404 与原 message；插件通道 fallback 耗尽仍为 `CHANNEL_RETRY_EXHAUSTED`）；
  - `413 Payload Too Large` 除主请求（尚未输出可见正文）外，**compaction 摘要请求**也 → `CONTEXT_WINDOW_EXCEEDED`；
  - 原始 `APIConnectionError` / `TransferEncodingError` / `Response payload is not completed`（未走插件通道重试且尚无可见正文时）→ `TRANSPORT`，带 `timeout/timed out` → `TIMEOUT`；
  - 非 USTC 池 provider、已标准码、可见正文后的错误、未知文本、插件聚合 `CHANNEL_RETRY_EXHAUSTED` 仍原样透传；`normalizeUpstreamSignals=false` 可关闭整层。
- **状态码对照表（已内置并逐项覆盖）**：

  | 状态码 | 用户给定含义 | 插件 / DSH 处理 |
  |---|---|---|
  | 400 | 请求无效 | DSH `INVALID_REQUEST`；多模态 400 特判为 `IMAGE_OFFLOAD_REQUIRED` |
  | 401 | Key 无效 | DSH `AUTH`；模型组通道 fallback / 10 分钟冷却 |
  | 403 | Key 无权限 | DSH `AUTH`；模型组通道 fallback / 10 分钟冷却 |
  | 404 | 无可用上游 | 插件通道 fallback 重试/聚合；原始 404 归一化为 `SERVER` |
  | 413 | 请求体过大 | 主请求及 compaction 摘要均 → `CONTEXT_WINDOW_EXCEEDED` |
  | 422 | 额度不足 | 插件 budget hold/切 Key；最终 422 → `QUOTA` |
  | 429 | 限流 | DSH `RATE_LIMIT`；插件限流冷却/重试 |
  | >=500 | 服务器错误 | DSH `SERVER`；插件通道挂起/退避/聚合 |

- **验证**：本地与 valentines 全量 `node --test` **284/284 pass**（新增 2 条 `signal-normalize` 单测；真实 400 文案回归在既有单测内覆盖）；Invictus 已安装 3.40.1 并 active。

## 3.40.0 USTC 上游错误信号归一化（2026-12-31）

- **背景**：Flighter 会话（Agent-0040）在上下文约 85 万 tokens 时反复 `finish_reason=length`（只输出 1–474 tokens）；DSH 走 overflow compaction，但摘要请求也返回 `max-tokens`，`dsh-compaction-basic` 将其视为 `summarization truncated at the token cap (incomplete checkpoint)` 并 fail-closed；主请求的 `max-tokens` 因 DSH 未降低输出上限以外的场景也缺少恢复信号。插件只在 `llm/stream` 边界**翻译上游信号**，不改写消息内容，也不替代 DSH 的压缩/重试策略。
- **新增 `signal-normalize.js`**（纯函数）：
  - `compaction` 请求的终态 `max-tokens` → error finish `CONTEXT_WINDOW_EXCEEDED`，让 DSH 的 pruning / 缩小摘要范围 / 省略旧消息恢复路径工作；
  - 主请求：仅当 DSH 没有降低输出上限（`reason.maxTokens` 缺失）、尚未输出可见正文、usage 可用且 `outputTokens < options.maxTokens` 时，同样归一化为 `CONTEXT_WINDOW_EXCEEDED`；已有可见正文、DSH 已降低上限或真实用满上限时保持原样；
  - USTC 422 Key/User budget → `QUOTA`（保留 status 422 与原 message；插件既有 hold/切 Key 逻辑不变）；
  - `400 Invalid multimodal request ...` → `IMAGE_OFFLOAD_REQUIRED`（3.40.1 起按实际文案 `above this model's limit of M` 计算 `offloadImages = N - M`；3.40.0 曾误用截断日志的 `supports only text` 变体，见 3.40.1）；
  - `413 Payload Too Large`（主请求、未输出可见正文）→ `CONTEXT_WINDOW_EXCEEDED`（3.40.1 起 compaction 413 同样映射）；
  - `403 RBAC`、`413 Payload Too Large`、`500 status code`、`503 upstream...` 等无冒号前导状态码修复解析；
  - 非 USTC 池 provider（排除 `ustc-llm`、`ustc-lb`）、DSH 生成的 `IMAGE_OFFLOAD_REQUIRED` / `INVALID_TOOL_ARGUMENTS` / `EMPTY_RESPONSE` / aborted、插件 `CHANNEL_RETRY_EXHAUSTED` 与其他未知信号全部透传。
- **配置**：`normalizeUpstreamSignals` 默认 `true`；设为 `false` 可整层关闭信号归一化。
- **审计**：`switches.jsonl` 新增 `type:"signal-normalize"` 事件（`logSchema:2`，字段 `action`、`originalKind/code/status`、`normalizedKind/code`、`outputTokens`、`maxTokensRequested/maxTokensLowered`、`message` 脱敏）；不是 `switch`，不计入策略切换计数。
- **验证**：本地与 valentines 全量 `node --test` **282/282 pass**（新增 7 条 `signal-normalize` 单元测试与 1 条 `llm/stream` 集成测试）；DSH `LlmError.fromFailure` 契约验证通过；Invictus 已安装 3.40.0 并 active。

## 3.39.3 LM-01 last-mile 闸门竞态与 STICKY-01 亲和单次提交（2026-12-31）

- **来源**：2026-12-31 每日 Key 切换路径审计（窗口 2026-12-30 00:15→2026-12-31 00:15）：22/22 切换选择合理、0 阻塞；首次真实 last-mile 负载（6 条 last-mile 切换）暴露两条非阻塞问题：LM-01（5/66 条 last-mile 流启动时 gate owner 属另一会话且 streaming=false，实际并发重叠 0）与 STICKY-01（单次决策内 sticky 反复翻转 89 条 set/66 次反向，2 次日志时钟倒退、2/5 条伪 provider-change）。
- **LM-01 修复**：`lastMileGate` 增加单调 `generation`；非 streaming 待命 TTL 提高到 60s，pre-step 在每个 `await` 后调用 `renewLastMileGate` 续租；last-mile 等待循环不再因 30s 自由目标等待期限而绕过其他会话持有的闸门；目标复核 await 后、提交/`next()` 前再次校验所有权，若已丢失则重新排队获取并基于最新快照重算决策；`llm/stream` 在 last-mile 起流前也做一次所有权检查；stream start 日志新增 `gateOwned` 字段，gate 证据新增 `generation`。FIFO 等待者循环刷新自身时间戳，长于 2 分钟的流不会让其排队项被误清。
- **STICKY-01 修复**：`pickPoolKey` / `nextSelectionFor` 改为纯函数不再写 sticky；`agent/inbox/claimed` 与 `agent/pre-step` 仅在最终 decision 提交时调用一次 `setSticky(sessionId, provider, { at })`，且与 switch/迁移记录使用相同 `at` 时间戳；外部变更 `provider-change` 在更新亲和后用同一时间戳记录；sticky 持久化在调度时捕获目标路径（避免临时 DSH_HOME 失效后把测试亲和写入真实 sticky 文件）。
- **验证**：本地全量 `node --test` **274/274 pass**（新增 LM-01 闸门过期/截止时间竞态测试、STICKY-01 纯函数与单次 set/时间序测试；更新两处依赖隐式 sticky 写入的旧单测）；valentines 快照全量 **274/274 pass**；Invictus 已安装 3.39.3 并 active。

## 3.39.2 DATA-01：凭据服务未就绪宽限、unhealthy 迁移原因与 sticky 审计（2026-12-30）

- **来源**：2026-12-30 每日 Key 切换路径审计（窗口 2026-12-29 00:15 → 2026-12-30 00:15）。窗内 8 条 switch：合理 7、非阻塞 1（S04）、阻塞 0；S04 为 plugin-apply 后 6ms 的全 Key 探测失败 `no-key:no-credentials-service` 被 `usable()` 立即判死，30s 后已恢复的 wmw 仍用失败旧快照被 `sticky` 迁到 lja（仅损 prompt cache，无 422）。
- **修复**：
  - `usable()`：`no-key:no-credentials-service`（宿主凭据服务未就绪）改按探测失败宽限处理，`failingMs` 未超过 `FAILURE_GRACE_MS`（120s）时仍可用；`unauthorized` 与真正的 `no-key:*`（如 `store-has-no-such-ref`）仍立即判不可用。
  - `nextSelectionFor()`：已存在会话因源 Key 不可用（blocked/rate-limited/probe-failed/unauthorized/removed）被迫迁移时记录 `reason: "unhealthy"`，不再沿用 `pickPoolKey` 的 `sticky`（或 `new`）标签；`moveCounts` 新增 `unhealthy` 计数，pre-step 对 `unhealthy` 迁移同样做提交前目标刷新复核。`sticky` 现在只表示未改变源 Key 的亲和保留。
  - **sticky 审计（LOG-GAP-01）**：`switches.jsonl` 新增 `type:"sticky"` 事件，`action` 为 `load`（重载时恢复的 sticky 映射与 count）、`set`（仅在值变化时记录，from/to/sessionId）、`evict`（超过 512 上限时的 LRU 淘汰，from/to:null/limit），与 switch 同文件持久化。
- **验证**：本地全量 `node --test` **271/271 pass**（新增 DATA-01 宽限/不迁移/迁移原因与 sticky load/set/evict 审计测试）；valentines 全量 **271/271 pass**；Invictus 已安装 3.39.2 并 active。

## 3.39.1 挂起预算默认 15 分钟（2026-12-30）

- 按用户 2026-12-30 05:28 指示，`channelRetryBudgetMs` 默认值由 180000ms（3 分钟）调整为 **900000ms（15 分钟）**，配置上限放宽到 3600000ms；设 0 仍可关闭挂起重试。其余 3.39.0 行为不变（指数退避 1s→15s、模型组 401/403/404 长期冷却 10min、预算耗尽聚合返回通道错误并标 `CHANNEL_RETRY_EXHAUSTED`）。

## 3.39.0 通道错误内部挂起与退避重试（2026-12-30）

- **来源**：用户反馈 [Agent-0020] dsh-loci 再次出现「本轮运行失败 API 密钥无效」。日志显示上游 USTC 网关在 2026-12-30 01:53:52–01:56:04（Asia/Shanghai）对多把 Key（wmw/wjh/lja）返回 `ECONNRESET` / `503`；插件通道冷却期间宿主重试每次只试一个刚解冻的通道，最后一次落在长期 401 的 `deepseek-flash-3` 上，401 被宿主按 AUTH 显示为「API 密钥无效」。
- **修复**：`withModelChannelFallback` 在未输出正文前对通道/传输类失败改为**插件内部挂起（suspend）并退避重试**：按指数退避（`channelRetryBaseMs` 默认 1000ms，`channelRetryMaxDelayMs` 默认 15000ms，±10% 抖动）重试全部可用通道；单个请求的挂起预算 `channelRetryBudgetMs` 默认 900000ms（15 分钟，设 0 关闭），等待可被请求抽象 signal 立即取消。重试轮不受 60s 瞬时冷却阻止（退避已负责间隔）。模型组 401/403/404 / `model group '<id>' failed` 视为**通道长期不可用**，冷却 `channelUnavailableTtlMs` 默认 600000ms（10 分钟），不再与瞬时 5xx/连接错误同列 60s 冷却；全部通道均为长期不可用时立即汇总失败、不空等。挂起预算耗尽时聚合返回每个已尝试通道的错误（`all model channels failed on <provider>:` 逐行列出），失败 code 记为 `CHANNEL_RETRY_EXHAUSTED`，避免宿主再乘一层重试或误标为 AUTH「API 密钥无效」。瞬时通道冷却 `channelFailureTtlMs` 默认 60000ms；`channel-fallback` 日志新增 `suspend` 阶段（轮次/等待毫秒/上次错误）。
- **验证**：本地全量 `node --test` **268/268 pass**（新增 4 条：瞬时失败退避后同一步恢复、通道 401 长期冷却且瞬时兄弟继续重试、全不可用不空等、AbortSignal 及时取消）；valentines 全量 **268/268 pass**；Invictus 已安装 3.39.0 并 active。

## 3.38.4 修复聚合错误函数的闭包作用域（2026-12-29）

- 3.38.3 的 `exhaustedOutcome` 引用了循环内声明的 `errorChunk`/`thrown` 变量，在单通道/无失败等分支会触发 ReferenceError；改为参数传入并在所有调用点传递。补充 thrown 类通道错误跨兄弟聚合的测试。
- 验证：本地与 valentines 全量 **264/264 pass**。

## 3.38.3 全部通道失败时回传所有通道错误（2026-12-29）

- 用户要求：全通道失败时不得选择其中一个报错掩盖其他错误，必须按合理格式传回所有报错。
- 变更：`withModelChannelFallback` 收集每个已尝试模型通道的错误，耗尽时组装统一报告：`all model channels failed on <provider>:` 后逐行 `- <model>: <error>`（错误文本做空白归一与 api_key 脱敏，不截断内容）；首个错误的结构化元数据保留但不呈现单一通道为全部失败。单通道场景保持原错误不变；日志 `channel-fallback exhausted` 附 `attempts` 全部通道摘要。
- 回归：新增/更新 `test/pre-step.test.js` 全通道耗尽报告测试（3 个模型各自错误均出现、4 行报告、无单通道元数据误用）；本地与 valentines 全量 **263/263 pass**。

## 3.38.2 通道 fallback 错误归因与嵌套重试修复（2026-12-29）

- **来源**：用户截图 [Agent-0020] dsh-loci（turn 337）报错「API 密钥无效」。只读日志确认：19:47:08 `ustc-wjh` 的 `deepseek-flash` 先遇 503 `upstream connect error ... connection termination`，3.38.0 fallback 再试 `deepseek-flash-2` 仍 503，最后试当前不可用的 `deepseek-flash-3` 得到 401 model group AuthenticationError；旧逻辑把最后一个 401 交给宿主，DSH 显示为「API 密钥无效」，但 Key 本身有效。
- **修复**：通道 fallback 保留第一个通道错误，所有候选耗尽（或无 llm 可重试）时回传**最初错误**而非最后一次尝试的 401；`reroutedStreamOptions` 标记的重试调用不再被 `withModelChannelFallback` 嵌套包装，避免 `llm.stream` 重入造成重复重试/重复日志事件。新增测试覆盖第一个 503 与后续 flash-3 401 不同错误时的最终回传。`source.kind` 仍为 `ustc-channel-auto-fallback`，恢复与 fallback 其他行为不变。

## 3.38.1 上下文注入 source.kind 更名（2026-12-29）

- 应用户要求，正文中断续写上下文消息的 `source.kind` 由 `channel-recovery` 改为 `ustc-channel-auto-fallback`；DSH 客户端会显示为 `上下文注入 · ustc-channel-auto-fallback · <摘要>`。内部日志 type 仍为 `channel-recovery`，行为与恢复上限不变；测试与 README 同步更新。

## 3.38.0 正文中断改为原生上下文注入续写（2026-12-29）

- **来源**：用户要求不从头重试，而是把报错时机与报错内容作为尽可能短的上下文发回模型，要求模型不要排查错误、继续原任务；并尽量接轨 DSH 原生「上下文注入」展示（如图中的 `上下文注入 · runtime-context`）。
- **实现**：`llm/stream` 在正文已输出后遇到通道/传输类中断且无法透明切换时，不再把错误直接交给宿主；改为通过 `ctx.get('agents').get(sessionId)` 取得 Agent 并调用原生 `agent.steer(message)`，在当前步骤结束后自动续下一步。消息为已冻结的 user-role 原生上下文消息：`source.kind = "ustc-channel-auto-fallback"`、`form: "notice"`（折叠摘要 ≤120 字符）、`content` 仅含一行 ISO 报错时机 + 截断（≤140 字符）的报错内容 + 「不要排查该错误，直接继续原任务；不要重复已输出内容」。UI 按 DSH `ContextInjectionRow` 原生渲染为 `上下文注入 · ustc-channel-auto-fallback · 输出中断 HH:MM:SSZ，继续原任务（勿排查错误）`，不是用户气泡。当前流以合成 `finish:stop` 正常收尾以提交已输出前缀；恢复次数上限 2（5 分钟窗口），成功完成下一步后重置；超过上限仍按原错误失败。切换/恢复记录为独立 `type:"channel-recovery"` 日志，不计策略 switch。
- **验证**：新增 `test/pre-step.test.js` 中断恢复测试（post-content error → 一次 `agent.steer`、消息 source/form/摘要长度/内容/冻结、无 switch 混入；两次恢复后第三次原错误上抛）；本地与 valentines 全量 **262/262 pass**；valentines DSH 0.4.0-rc.1 隔离 host 安装 3.38.0 后 `/snapshot` HTTP 200（`pluginVersion:"3.38.0"`），reset 正确链接上一 3.37.0 实例。按 DSH 0.4.0-rc.1 源码核对：`agent/steer` 原生入队 next-step 并唤醒，任意 `source.kind !== "user"` 的 user-role 消息在客户端投影为 `context` 节点，`ContextInjectionRow` 以 `上下文注入 · <kind>` 展示，`form:"notice"` 使用折叠摘要；本版未在真实 GUI 中做截图复验（本地隔离 host 已启动验证，但因 Edge 无法并行绑定调试端口未完成自动点击）。

## 3.37.0 Key 内模型通道池与自动 fallback（2026-12-29）

- **来源**：用户报告 USTC 偶发 `litellm.APIConnectionError: ... Response payload is not completed: <TransferEncodingError: 400, message='Not enough data to satisfy transfer length header.'> INVALID_REQUEST`，并要求在 Key 池之上增加「同一 Key 内模型通道池」的自动 fallback；通道名规则按尾部 `-<数字>` 自动归类。
- **调研事实（2026-12-29）**：USTC `/v1/models` 当前列出 12 个模型：`deepseek-flash`、`deepseek-flash-2`、`deepseek-flash-3`、`qwen3.8-flash-next`、`qwen3.8-flash-next-2`、`qwen-flash`、`glm-5.3-flash`、`unlimited-ocr`、`decision`、`smart/reasoning`、`smart/default`、`qwen-image-2.1`。按尾部 `-<数字>` 可自动得到 `deepseek-flash` 三通道与 `qwen3.8-flash-next` 两通道；`deepseek-v4-flash-ascend1` 无连字符，不归组。对 5 把 Key 做极小请求（非流式与流式）：`deepseek-flash` 与 `deepseek-flash-2` 均 200 且流式完整 `[DONE]`；`deepseek-flash-3` 对 5 把 Key 均返回 401 `AuthenticationError ... model group 'deepseek-flash-3' failed`（与用户观察的「flash 与 flash-3 可用」当前不一致，故实现不硬编码可用通道，按实时健康/故障切换处理，待上游开放后自动生效）。
- **实现**：
  1. `pool-config.js` 新增 `modelChannelBase` / `modelChannelOrder`：按尾部 `-<数字>` 自动归组，顺序为请求模型 → 基准模型 → 数字后缀升序；`desiredProviderRow` 合并网关发现的模型 id 并从基通道继承 contextWindow/maxTokens/reasoningEfforts/input 等元数据。
  2. `index.js` 在行同步时用第一把可解析 Key 查询网关 `/v1/models`（缓存 10 分钟、失败 60 秒重试、单测环境跳过），把新发现的通道 id 合并进每个 Key 的 provider 行 `models`（如 `deepseek-flash-3`、`qwen3.8-flash-next-2`）。
  3. `llm/stream` 新增同 Key 通道 fallback：每个 provider+model 维护 60s 通道冷却；请求前若主通道在冷却中则直接选下一个健康通道；在未输出任何正文前遇到通道/连接类错误（`APIConnectionError`/`TransferEncodingError`/`Response payload is not completed` 等传输错误、含 model group/模型名的 401/403/404、5xx 等）按顺序尝试同 Key 其他通道，每个通道一次，全部失败才把原错误交给宿主；422/429 保持原有 Key 级 quota/rate-limit 重试，不混入通道 fallback。通道切换写入 `type:"channel-fallback"`（phase `retry`/`exhausted`，含 provider/from/to/sessionId/error/instanceId；不是 `type:"switch"`，不计策略切换）。
- **验证**：本地与 valentines 全量 **260/260 pass**（新增 channel fallback 成功/全失败、classifier 422/429 与传输/模型组错误区分、`/v1/models` 发现入库、通道分组与 provider 行合并测试）；valentines DSH 0.4.0-rc.1 隔离 host 安装 3.37.0 后 `/snapshot` HTTP 200（`pluginVersion:"3.37.0"`），reset 正确链接上一 3.36.2 实例。真实 USTC Key 集成探测：请求当前 401 的 `deepseek-flash-3` 被自动同 Key 回退到 `deepseek-flash` 并成功 `finish:stop`，日志写出 `channel-fallback retry`（from `deepseek-flash-3` to `deepseek-flash`，错误摘录为 model group AuthenticationError）。

## 3.36.2 LOG-02 外部 provider 变更观测事件（2026-12-29）

- **来源**：每日 Key 切换路径审计 2026-12-29 LOG-02：某会话 provider 从 flh 变为 lja 期间 switch=0，属插件外（手动/宿主/亲和丢失）变更；审计只看 switch 会误判起点。上期 LOG-01 reset 修复已在该审计实证通过。
- **变更**：`agent/pre-step` 与 `agent/inbox/claimed` 在策略决定前比较当前池 provider 与已持久化 `poolSticky` 亲和；不一致时写独立事件 `type:"provider-change"`（`logSchema:2`，字段 `from`/`to`/`source:"unknown"`/`trigger:"external"`/`reason:"external-provider-change"`/`result:"observed"`/`sessionId`/`turn`/`step`/`instanceId`/`pluginVersion`/`recordedProvider`/`defaultProvider`/`mode`/`gate`）。不写 `type:"switch"`、不计 `moveCounts`、不参与任何策略或阈值判定；同步更新 sticky，避免重复记录。`source` 暂固定 `unknown`（宿主未暴露手动/宿主来源信号，附 recorded/default provider 上下文）。
- **验证**：新增 `test/pre-step.test.js` LOG-02 用例（pre-step 与 inbox-claim 两路、无 switch 混入、无重复）；本地与 valentines 全量 **254/254 pass**；valentines DSH 0.4.0-rc.1 隔离 host 安装 3.36.2 后 `/snapshot` HTTP 200（`pluginVersion:"3.36.2"`），reset 正确链接上一 3.36.1 实例、`closedInflight:null`。

## 3.36.1 RESET 代际元数据修复（2026-12-28）

- **来源**：每日 Key 切换路径审计 2026-12-28 LOG-01：5 条 `stream/reset` 的 `previousInstanceId` 都是模块导入时未落盘的随机 ID，从未在日志出现；`closedInflight` 全为 `{}`，漏记上一实例实际未闭合的 1 条流。
- **修复**：用进程级 `globalThis[Symbol.for('dsh-ustc-quota.log-instance.v1')]` 发布当前已注册 `instanceId` 与 `inFlightStreams` 快照闭包；HMR/同进程模块重载时在新 `apply` 读取真实前驱与未闭计数（已知零写 `{}`）。无共享状态（完整进程重启或从旧版本升级）时，`previousInstanceId` 回退读 switch 日志最后一条带 `instanceId` 的事件，`closedInflight` 写 `null` 表示未知，不再伪造 `{}`。
- **回归**：`test/audit-log.test.js` 更新首次 apply 断言（`previousInstanceId:null`, `closedInflight:null`）并新增跨模块重载/进程重启模拟用例；本地与 valentines 全量 **253/253 pass**；valentines DSH 0.4.0-rc.1 隔离 host 安装 3.36.1 后 `/snapshot` HTTP 200（`pluginVersion:"3.36.1"`），首条 reset 的 `previousInstanceId` 正确指向日志中上一 3.36.0 实例、`closedInflight:null`。

## 3.36.0 DSH 0.4.0-rc.1 适配（2026-12-27）

- **变更**：`engines.dsh` 扩为 `>=0.2.1-rc.3 <0.2.2-0 || >=0.2.2-rc.1 <0.3.0 || >=0.3.0-rc.1 <0.4.0-0 || >=0.4.0-rc.1 <0.5.0-0`，纳入 DSH 0.4.0-rc.1（不声称更早的 0.4 alpha 或 0.5）。其余代码无需改动（0.4.0-rc.1 的 `agent/pre-step` / `agent/inbox/claimed` payload 仍含 agent/turn/step；插件不使用 workflow/Ralph、PTC scoped-repl、timer 等已变更接口）。
- **valentines 实测（2026-12-27）**：valentines DSH 从 0.3.0-rc.5 静默升级到 **0.4.0-rc.1**（CLI `--version` 确认）；在隔离 rc.1 profile 安装 3.36.0，host 启动无错、`/plugins/dsh-ustc-quota/snapshot` HTTP 200 且 `pluginVersion:"3.36.0"`、`pool/last` 200；写入 stream/reset 日志；全量测试 **252/252 pass**；60s 正常模式加速验收 **2849/2849 步 0 失败**。
- **TokenWorks**：3.36.0 发布时 stable 0.3.3 内置 DSH 0.3.0-rc.3（0.4 内核版尚未发布）；3.36.0/3.36.1 适配范围保留 0.3 分支，待 TokenWorks 发布 0.4 内核版本后再走完整四步验证。2026-12-28 TokenWorks 已发布 0.3.4（内置 DSH 0.3.0-rc.5），3.36.1 四步复测记录见「支持的环境」与下方兼容性说明。

## 3.35.6 可审计性补强：enabled / turn / instanceId + stream reset（2026-12-27）

- **来源**：每日切换审计 2026-12-27 LOG-01：schema2 已够逐条判定，但缺三项独立证据。
- **修复**：
  1. `switchLogKeyEvidence` 新增 `enabled`；switch 记录每条 Key 附带 `enabledOverride`（本地覆盖值或 null）。
  2. 本地启停路由在设置 override 时写 `type:"enable", phase:"enable"|"disable", provider, enabled, local:true, instanceId` 事件，可独立证明本地禁用触发的 failover 疏散。
  3. 从宿主 `agent/pre-step` 的 `turn` 与 `agent/inbox/claimed` 的 `turn` 记录会话当前 turn；switch 与 stream 记录新增 `turn`（旧触发无 turn 时为 null）。
  4. 新增 `instanceId`（每次 apply 生成）写入 switch/stream/enable 记录；apply 启动时调用 `beginLogInstance()` 清空内存态并写 `type:"stream", phase:"reset", instanceId, previousInstanceId, reason:"plugin-apply", closedInflight`，对上一实例未闭合的流给出代际关闭标记，避免把重启前幽灵流当在途。
- **回归**：新增/扩展 `test/audit-log.test.js`（enabled、stream/reset 事件）与 `test/pre-step.test.js`（pre-step 写 switch 带 turn/instanceId/enabled）；全量 **252/252 pass**。

## 3.35.5 normal reserve 目标排序：非高压时不因 1–3 次/分钟 rpm 差放弃 $15+ 余量（2026-12-26）

- **来源**：每日 Key 切换路径审计 2026-12-26 NONBLOCK-01：normal reserve 19 条中 2 条同一高活跃会话选了更薄目标——flh 余量≈$7.26/rpm0 胜 wjh≈$23.33/rpm3/30，以及 lxy≈$5.93/rpm0 胜 wjh≈$21.80/rpm2/30，随后仅 9m33s / 6m49s 就再次 reserve 迁出。
- **修改**：`isMoreIdle` 保持 `critical` 优先；把 pressure 分成高压（>`RPM_RELIEF_TARGET_MAX`=0.5）与舒适区（≤0.5）：高压始终避让、两个都高压时压力低者优先；两个都≤0.5 时按 **并发负载（load）→ 绝对余量（headroom）→ 小幅压力差 → worstRatio → projected** 排序。突发新会话仍先避让已分配/在途的 Key（load 在 headroom 前），正常模式储备线 $3/$5、last-mile $1/$5、RPM ≥0.8 relief/60s/5min 阈值均未改。
- **回归**：新增 `pool-select.test.js` NONBLOCK-01 用例（S09 形态选高余量 wjh；真正高压0.6仍让位给冷 Key）；`exhausted-pool-stay.test.js` 的 margin 用例把 epsilon 设为高压0.55 以保持「默认选冷 alpha、sync margin 排除薄 alpha 后选 epsilon」的测试意图；全量 **250/250 pass**。

## 3.35.4 每日切换路径审计日志 schema2 + 持久化留存（2026-12-25）

- **目的**：为每日 00:15 的全量 Key 切换路径审计提供决策当时证据，不再依赖最近 sample 猜测。
- **switch 记录（`logSchema:2`）新增**：`pluginVersion`、`mode`（normal/last-mile）、`gate`（owner/provider/streaming/streamCount/until）、`leases`（活跃 last-mile 租约）、`failSafe`、`reroute`、`depth`；每个 Key 的 `keys[]` 证据补齐 `provider`、`stale/error/fetchedAt/scope`、`headroom/surplus/atWall/near/measured/resetting/worstRatio`、`busy`、`lease{owner,until}`、`windows[]`（每窗口 used/limit/ratio/state/source/resetAt/rawUsed）、实时 rpm/inflight/maxParallel。
- **stream 生命周期事件**：新增 `type:"stream", phase:"start"|"end"`，含 provider、sessionId、当前 inflight、闸门状态；end 带 durationMs，可直接验证长流与单飞是否被破坏。
- **可靠持久化**：switch/stream 日志每次 append 后 fsync；按 16 MB 轮转保留 `.1`–`.8`（不会静默覆盖旧的 `.1`）；samples 轮转改用同一安全轮转（64 MB × `.1`–`.3`，先清最旧再移位，修复 Windows 目标存在时 rename 失败风险）。
- **回归**：新增 `test/audit-log.test.js`（schema2 字段/headroom/lease/windows；危险阈值轮转保留代数；durable append）；全量 **249/249 pass**。

## 3.35.3 末段并发稳定性：闸门不再 15s 过期 + 未榨干不因 busy 跳 Key（2026-12-25）

- **现象**：2026-12-25 11:23–11:42 生产日志多会话在 `wjh ↔ lxy`（以及 wjh→wmw→wjh）之间每十几秒来回切换（session-97317ef0… 等）。
- **根因**：① `lastMileGate` 的 15s/30s 等待租约到期就清空，长于 15s 的模型流仍在途时别的会话也能拿到闸门；日志出现 wjh inflight2 + lxy inflight1 并存，切换间隔 16–26s 吻合 TTL 过期。② `nextSelectionFor` last-mile 分支在当前 Key 仍有 >$1 余量、只是被别的流/租约占用（`lastMileBusy`）时，立刻跳到另一个空闲且 >$1 的 Key；并发会话互相占用对方当前 Key 就形成左右横跳。
- **修复**：
  1. 闸门新增 `streaming/streamCount`：`noteStreamStart(provider, owner)` 标记流已开始后，等待 TTL 不再使闸门过期；`noteStreamEnd(provider, owner)` 仅在拥有者最后一个流结束时释放，其他 owner 的流结束不得释放别人的闸门。
  2. 当前 Key 未榨干（headroom > $1）时，last-mile 分支一律 stay（包括临时 busy）；由 pre-step 闸门等待串行化，而不是跳 Key。
  3. 未改动正常模式（不在 last-mile 时）的 reserve/migrate/RPM 规则。
- **回归**：新增 `test/last-mile.test.js` 1 条（当前 >$1 且 inflight/lease busy、另一 Key 空闲 >$1 时不得迁走）与 `test/pre-step.test.js` 1 条（模拟流超过 60s 超过 15s TTL，第二会话必须等首流结束才能拿闸门）；全量 **247/247 pass**。

## 3.35.2 重置缓冲期 422：挂起直到新桶生效并无感重试（2026-12-23）

- **现象**：3h/12h/24h 配额窗口到达重置点后，quota 探测已显示新桶（如 3h 0/30，state=resetting/或 resetAt 已过/新桶 used≈0），但网关仍按旧桶结算并返回 `422 ExceededBudget: Key over 3h budget. Spend=$30.18, Limit=$30.00`；若此时异常未在正文前被重试救下，任务直接失败。
- **根因**：插件只有短 hold（fallback 60s）与“换健康 Key 同一步重试”，没有“等当前 Key 的重置缓冲结束”。又分两条异常路径：`finish:error` chunk 与 `llm.stream` throw 的 422，后者原先没有同一步重试。
- **修复**：
  1. 新增 `resetBufferWindowIdForMessage(entry,message,now)`：识别“错误消息指向的窗口在本地为 resetting / resetAt 已过 / 新桶刚重置且本地 used 远未满，但消息 Spend>Limit”的重置缓冲 422。
  2. `waitForResetReady(providerId,windowId,signal)`：仅强制轮询这一个 Key（`refreshProvider`），直到不再有 resetting 且新桶有正余量；成功后清除临时 422 hold（24h 用户预算旧 hold 暂存并在失败时恢复），超时上限 15 分钟，支持 AbortSignal。
  3. 派发前：若刷新确认目标 Key 仍在 resetting，且有健康替代 Key 则立即同一步改发；无替代则在发出请求前挂起，直到新桶 active 再发。
  4. 派发后若正文前 `finish:error` 或 `throw` 出重置缓冲 422：优先立即改发健康 Key；无替代则挂起等待重置完成，再用同一 Key 重试；宿主只看到最终成功流，不看到中间 422。
- **边界**：只处理可证明的重置缓冲 422（本地 used 已达上限的真实耗尽不会等待重试）；
  非重置原因的 422/429 继续走原逻辑。新增 `test/pre-step.test.js` 3 条测试（派发前挂起、finish 422 同 Key 等待重试、throw 422 同 Key 重试），全量 **245/245 pass**。

## 3.35.1 查询超时时保留 24h（2026-12-22）

- **现象**：key/info 偶发超时（`ok:false`）时，user-scoped Key 估算的 24h 窗口整列消失，卡片显示未配置/缺失；key-scoped 若缓存未补齐也可能缺失。
- **根因**：`failure()` 返回的失败行没有带上 `budgetScope`/`spendCounter`，且只用 `lastSuccess` 的 3h/12h 窗口（缺少 24h 占位），`decorateKeys()` 因此不会重新派生 24h；刷新失败行覆盖快照时把原派生 24h 也丢掉。
- **修复**：失败行保留上次的 `budgetScope`/`spendCounter`/rpm 字段与已知窗口并补齐 24h 占位；`decorateKeys()` 继续用缓存 12h + 持久化 derive state 估算 24h；同时按 provider 记录最后一次展示过的数值 24h（查询或估算），若某次仍无法生成（如跨重置边界/派生缺 M），以 `state:"stale"` 回退展示上次数值（卡片显示 ≈），不再空白。
- **回归**：`test/refresh-provider.test.js` 增加超时后 `refreshProvider()` 与完整 `snapshot(true)` 仍显示派生 24h（99/100）的断言；全量 242/242 通过。

## 3.35.0 近极限榨干模式（2026-12-22）

- 当全池没有可用 Key 的任一窗口剩余 > $5 时进入 **last-mile 模式**：原先每把 Key 的 $3 保留区会把每把最后约 $3 永久搁浅；现在每把 Key 继续用到 **24h 剩余 < $1（>99% 已用）** 才视为榨干并迁走。
- 全池 last-mile 单飞闸门（FIFO 队列）：同一时刻只有一条末段流在途，直到流结束才放行下一条；同 Key 另有按会话归属的租约；新会话 claim 只做分散选择，不把陈旧租约带进闸门。
- last-mile 目标选择：优先空闲、剩余最大的 > $1 Key；每步刷新当前 Key，周期刷新全池；预扣 hold 造成的临时 422 若新轮询仍有 > $1 settled 余量，则清除临时 hold 并可同 Key 透明重试（末段最多 5 次）。
- 正常模式（存在任一 > $5 余量 Key）的 $3 reserve / $5 target margin / 缓存亲和 / 短窗规则保持不变。
- 验证：常速 1× 细粒度近极限压测（5 Key 近满、4 可用+1 耗尽、单会话、混合、8 会话突发）均达成全部 Key 24h 剩余 < $1；全量单测 242/242；5 虚拟天正常模式回归 5117/5117 成功；逐条切换审计见工作区 `.scratch/quota-loadtest/near-switch-audit.md`。

## 3.34.2 侧栏时间戳染色恢复（2026-12-22）

- **现象**：会话曾切到 USTC 以外 provider 运行、再切回 USTC Key 后，偶发时间戳不再恢复 Key 色（一直默认灰）。
- **根因**：DSH 侧栏把同一个 trailing span 同时用于相对时间（`1小时`/`刚刚`）和待交互状态字（`待回答`/`待审批`/`计划待审`）。`RowKeyTint` 原来只在 `provider` 变化时一次性染色；切回 USTC 的轮询若正好遇到状态字（或宿主替换 span），扫描不到时间文本就放弃，之后 provider 不再变化、effect 不再重跑，时间回来也没有重试。
- **修复**：染色改为幂等 `paint`，每次轮询（provider 相同也重试）和每次行重渲染都重新检查；当前不是相对时间就撤下染色，时间回来后立即恢复；span 被替换也会重新绑定。仍为纯文案内联着色，不新增节点、不挂 MutationObserver。
- **回归**：新增 `test/row-tint.test.js`（待回答→1小时、非 USTC→USTC 往返、重渲染、卸载还原）；全量 237/237 通过。
- 实测：本机 DSH 侧栏中 `Hermes Butler-agent-0008`（`ustc-lja`）从 `待回答` 回到 `1小时` 后仍未染色，确认上述路径。

## 3.34.1 硬墙后迁移规则（用户 2026-12-21 补充）

- **硬墙证据**：只有真实 422/429 失败，或按 settled 用量计算的余量触底（rawUsed 预扣不算实锤零），才进入紧急迁移；软储备内提前迁移仍只去储备外舒适目标。
- **零压目标**：紧急目标必须已知并发压力为 0（rpmUsed=0、inflight=0、无近期本地分配），且原始余量至少 $3；即使目标在 $3 储备内也可接收（例如 24h 97/100 剩 $3、并发 0）。未知并发压力不接受为紧急目标。
- **运行时防误跳**：pre-dispatch 流式重路由只在旧 Key 已 proven dead（blocked/rateLimited/settled 硬墙/不可用）时发生，软墙不再提前 reroute；真实 422/429 后同一步最多一次紧急重试，避免级联重试。
- **回归**：234/234 测试通过，含 wmw 97/100 零压可迁、busy/薄目标拒绝、rawUsed 预扣不算硬墙、422 后紧急重试、全墙不再 hopping。压测：容量充足 25 天验收预计通过；过载 35,160 steps 中仅余 1 次边界可避免失败（已记录为模拟极限边界，不阻塞发布）。
## 3.34.0 全部撞墙时停止换 Key + 重置边界保护

- **全部 Key 在墙内时不再迁移/重试换 Key**：已有会话在自己的 Key 上等撞墙/等待重置；新会话/子 agent 继承当前 provider，不再从“最不差”的临界 Key 兜底；默认模型也不再在墙内轮换。
- **恢复迁移与 failover 只接受墙外目标**：目标必须可用且不在墙内/限流/重置中/探针故障/请求压力临界；422 同一步兜底重试不再把仍在 $3 储备内的 Key 当目标。
- **防重复假切换**：同一 provider 的重试不重复 model.select()，不再写 lxy→lxy 的假切换记录。
- **重置边界保护**：422 指名的窗口 resetAt 已过但上游仍拒绝时，hold 改为 60s fallback（不再缩到约 1 秒）；带 resetting 窗口的轮询不能提前解除 422 budget hold，等窗口真正更新后再恢复。
- **预检/重选**：pre-step 在提交 reserve/migrate 迁移前再轮询一次目标；同步的 inbox claim 路径为 reserve 目标多留 $2 余量，减少陈旧快照把会话送到刚撞墙的 Key。
- 回归：230/230 测试通过（含全墙、储备内重试、重置边界 hold、同 provider 假切换）；加速压测见项目内部验收记录。
## 绝对余量与切换时机 (3.32.0)

**余量按窗口自己的绝对单位算。** USTC 三个窗口是 3h=$30、12h=$70、24h=$100。每个窗口分别计算 `remaining = limit - used`，并在每个窗口保留同样的 **$3 绝对安全余量**（`RESERVE_UNITS = 3.0`）：3h 留 $3（10%），12h 留 $3（4.3%），24h 也留 $3（3%）。一把 Key 只要任一窗口的 `remaining - 3 <= 0` 就算到墙（`budgetHealth().atWall`），选目标时要求每个窗口都在自己的 $3 之外。排序用“最紧那个窗口的绝对 headroom”（`min(limit-used)`），不是把三个窗口的百分比相加或取平均；不同大小窗口的百分比不参与实测行的判定。只有读不到数值 `limit/used` 的旧/合成行才退回 90% 比率和原比例余量。`rawUsed`（在途预授权）高于结算 `used` 时，安全判定用较高者；卡片展示与 `blocked` 仍用结算值。

**负载均衡策略（一句话）：** 会话粘在自己的 Key 上不动；只有当前 Key 进入绝对余量、被限流/封顶/禁用/删除，或请求速率接近平台上限时，才迁到最闲的可用 Key。新会话按 “非临界 → 请求压力低 → 并发/刚分配负载低 → 最紧窗口绝对余量多 → 最差比例低 → 时间投影低” 选。不会因为邻居更空就把健康会话搬走（保护 prompt cache）。

**key 何时生效（DSH 0.3.0 loop 源码事实）：**
- 一个 **turn** = 领取一条用户消息后触发的完整 agent loop；循环中每次模型调用是一个 **step**（`dsh-agent-loop/src/agent.ts` 的 `turn()` 里 `preStep()` → `step()` → 工具结果 → 下一步）。
- 每个 step 的 `preStep()` 先 `inbox.claim()`，紧接着就 `const selection = this.model.current()` 冻结本步的 provider；之后才运行 `agent/pre-step` 瀑布。**在 `agent/pre-step` 里调用 `agent.model.select()` 只对下一个 step 生效**——同一 turn 的下一步；若该 turn 已结束，则是下个 turn 的第一步。`agent/inbox/claimed` 也在冻结之前触发，但它只在 claim 真的领到消息（新的用户消息/排队消息）时逐个触发；多步自主执行里工具结果之后的续步通常没有新消息，因此不会触发它。
- 所以插件把切换提前：pre-step 看到当前 Key 任一窗口进入 $3 余量时，立刻 `model.select` 新 Key，则**当前 step 仍走旧 Key，下一步（同一 turn）已走新 Key**；$3 缓冲用来覆盖当前在途请求/并发会话/计数延迟。实测 17:22:46 时 wmw 3h 只剩 $1.09，旧 3% 余量 $0.90 没有触发；之后 16 秒内 4 个会话撞上 Spend=$30.0287 的 422。
- **发现已撞墙的兜底（3.32.0）：** 当任一请求收到 422/429 或本地禁用某 Key，插件在 `llm/stream` 观察器 / 路由里立刻对所有仍指向该 Key 的 live agent 调 `agent.model.select()`（`moveLiveAgentsOff`，switch 日志 trigger=`failover`/`blocked`）。下一次宿主冻结 selection 时已是新 Key，兄弟会话/下一步不会再补撞一次 422。已经发出并失败的那一次调用无法由插件重试（宿主会结束该 turn），但后续 step/turn 会直接用新 Key。
- **单 Key 刷新不再丢 24h 窗口：** `refreshProvider()` 现在与完整快照共用 `decorateKeys()`，保留 user-scoped Key 的派生 24h、限流冻结、user-budget 封顶和压力字段。修复前 pre-step 刷新后把 raw 行写回快照，lja 的 24h（实际 99.9%）从快照消失、只剩 3h/12h（最差 59.6%），才出现 18:32 把会话从最有余量的 flh 迁到即将 24h 封顶的 lja、随后 lja 返回 `ExceededBudget: User=... Spend=100.1206188 Budget=100.0` 的怪象。
- 回归测试：`test/absolute-budget.test.js`（两次 17:2x/18:3x 快照、$3 绝对余量、rawUsed、旧比率回退）、`test/refresh-provider.test.js`（派生 24h 经过 refreshProvider 仍在）、`test/pre-step.test.js` 的 fail-safe 用例；全量 `node --test test/*.test.js` 213 pass / 0 fail（2026-12-20）。

## 3.33.0 同步重路由（消除一步滞后）

- 宿主在 pre-step **之前**冻结本 step 的 modelSelection，所以 pre-step/failover 的 `model.select()` 只影响下一步。3.33.0 在 `llm/stream` hook 里补上最后一道：
  - 若该会话的 `agent.model.current()` 已指向另一把健康的新 Key（pre-step/reserve 或 failover 已选），当前请求直接通过 `ctx.get('llm').stream({...options, provider: pending.provider, model: pending.model})` **同一步重路由**到新 Key；
  - 若冻结的旧 Key 在派发时已墙/不可用且 cursor 还在旧 Key，则现场 `nextSelectionFor` 选新 Key、`model.select` 并重路由；
  - 内层调用会再次经过 `llm/stream` hook，用 `WeakSet reroutedStreamOptions` 保证只观察/计数一次、不递归重路由；若无 `llm` 服务则回落原行为。switch 日志新增 trigger=`reroute`。
- **派发前异步刷新 + 检查（3.33.0）**：`llm/stream` 的 observed generator 在真正消费上游前，对冻结 Key 若探针失败/未 measured/剩余在 $4 内先 `await reader.refreshProvider()`；若新读数显示到墙且 cursor 不在健康 Key，则用 `ctx.llm.stream` 同一步重路由。
- **无内容 422/429 的透明同一步重试（3.33.0）**：上游在还没输出任何 `text-delta`/`block-end` 前返回 422（预算/预扣）或 429 时，先用当前快照选一把健康 Key（mark old rateLimited，排除其他不可用 Key），立即在 `llm/stream` 内重试同一请求；宿主只看到最终成功或最终失败。已有输出后的 422/429 不会重试，避免重复内容。
- **复位后陈旧 blocked 自动复活**：`reviveBlockedRow` 在各选择快照映射中按当前时间重算 cached row 的 blocked（无 active user-budget hit 且没有任何未过期窗口 ratio>=1 时清除），避免午夜/窗口重置后叠加探针故障导致所有 Key 一直 blocked。
- **探针故障保留最近可用窗口**：failure 行始终保留 cache.lastSuccess 的窗口并标 stale（不再按短 TTL 丢掉），直到有新成功轮询或窗口按 resetAt 过期（由 `windowBudget(now)`/`reviveBlockedRow` 处理），避免网络故障期间全池变 unmeasured 后盲目 failover/prelock。
- **探针失败不触发 reroute**：pre-dispatch 刷新若返回 `ok:false`（timeout/network 等），保留原行并继续走冻结 Key；只有成功的新读数显示到墙才 reroute。
- **user-level 预算 422 也可随回落恢复**：`decorateKeys` 应用 `userBudgetHits` 前检查 `fetchedAt > hit.at` 的新轮询；若派生 24h active 且剩余 >$3，则清除该 user budget hit 并持久化，24h 预算不再因一次临时预扣 422 锁到午夜。
- **饱和重试最后兜底**：透明重试在主选择无安全目标时，会尝试可用且最紧窗口仍有正 headroom 的 Key（按 raw headroom 最大），而不是立刻把本次 422 暴露给宿主；全池确实无正 headroom 时才最终失败。
- 新增 `pre-step.test.js` 同一步重路由、422 透明重试、dispatch 探针失败不 reroute 用例；全量 **223 pass / 0 fail**。

## 3.32.2 去抖与饱和保护

- **自愿迁移回跳冷却**：reserve / rpm 主动迁出后，2 虚拟小时内不再把同一会话迁回刚离开的 Key（除非它是唯一有余量的候选）；fifo 会话最多512。`MIGRATE_RETURN_COOLDOWN_MS = 2h`，修正 `pickPoolKey(..., now)` 使用决策时刻 now 以便冷却与测试一致。
- **failover 不迁入 wall 目标**：`moveLiveAgentsOff` 只有在目标实测 `budgetHealth.atWall === false`（所有窗口在 $3 保留之外）才迁移；以前允许 headroom>0 但在 reserve 内的目标，饱和时会立刻再次撞上限。
- 单测 **219 pass / 0 fail**；3.32.2 待 valentines 复测。

## 3.32.1 负载均衡修复与真实平台语义

**3.32.0 在 valentines 25 虚拟天加速负载（5 假 Key / 8 假会话 / 3600×）中暴露的问题，3.32.1 处理如下：**

- **近墙刷新节流首次失效（根因）**：`Date.now() - lastNearWallRefreshAt.get(id) >= 10_000` 在首次刷新时是 `NaN >= 10000`（false），pre-step 的 10s 近墙刷新从未执行，快照可能跨 00:00 / 03:00 / 12:00 仍带旧值。现在首次立即刷新，之后每 10s 至多一次。
- **窗口重置/预锁边界**：`windowBudget(window, now)` / `budgetHealth(entry, now)` 识别 `state=resetting` 或 `resetAt <= now` 的已过期缓存窗口，旧 `used` 不再参与 atWall/surplus，避免窗口刚重置时因旧快照把会话迁走；`idleView` 把 resetting 窗口视为临界目标。
- **预扣/pre-lock**：网关真实 `current_spend = settled + active pre-authorisations`，准入检查 `settled + holds + 新请求 hold <= limit`。因此 3.32.0 的 `rawUsed = max(settled, rawUsed)` 判墙保留，并用于 near 热刷新；只有在窗口有效（未过期）时才计入。
- **配额轮询失败 ≠ Key 坏了**：`usable()` 对 `timeout / network / server-error / rate-limited / invalid-response / key-resolve-timeout / http-error` 的 `ok:false` 行继续视为可用（保留粘性缓存；新分配/迁移目标优先探针正常的 Key），只有 `unauthorized / no-key:*` 或未知错误超过 `FAILURE_GRACE_MS` 才不可用。25 天测试里约一半迁移源于把 `ok:false` 当坏 Key；`samples` 现额外记录 `error` 与 `failingMs` 以便区分。
- **预锁 422 可随回落恢复**：预算 422 仍会让该 Key 立即退出选择；但若它是网关预扣（当前花费含在途 hold）造成的临时预锁，在 422 之后完成的一次新配额轮询若显示 Key 未 blocked、且最紧窗口仍有正 headroom（$3 之外），`clearRecoveredBudgetHold` 会提前释放 in-memory 持有，不必等到窗口 reset 才重新使用这把 Key。429 速率限流不受此逻辑影响；422 之前抓到的旧行不能证明恢复。
- **failover 与 pre-step 竞态**：pre-step 在 `await` 近墙/恢复刷新之后重新读取 `agent.model.current()`，不再用 await 前捕获的旧 current 覆盖同会话已生效的 failover 选择，switch 日志 from 与实际 select from 一致。
- **饱和期 failover 目标**：`moveLiveAgentsOff` 跳过最紧窗口已无正余量（headroom ≤ 0）的目标，避免把会话迁到一个必然立刻 422 的已耗尽 Key；全池饱和时不再产生无意义迁移。
- **测试补强**：`absolute-budget.test.js` 增补窗口过期/resetting、pre-lock rawUsed、探针失败分类；`pre-step.test.js` 增补 failover 在 pre-step await 期间到达的竞态回归测试。全量 `node --test test/*.test.js` **217 pass / 0 fail**（2026-12-20）。

测试框架同步升级（valentines `C:\Users\king_\quota-loadtest-e1`）：假 Key 每次请求先按独立估计预扣（hold 可能高于或低于实际成本），`current_spend` 先升后结算回落/补差；准入把在途 hold 算进 limit，因此会出现真实 pre-lock 422；3h/12h/24h 窗口各自重置，并在边界后按 Key/窗口确定性延迟（0–180 虚拟秒）继续上报旧 `reset_at`（插件看到 resetting/预锁态）后才切换到新窗口读数。

## Hover cards (3.31.0)

Hovering the window headers, a quota cell, a key row, the card logo or the refresh control opens a rounded (12px) hover card rendered through a body portal. For a left sidebar card it sits to the right of the card; for a right rail card it sits to the left; it is vertically centred on the hovered target and flips or falls below only when the viewport has no room. It therefore never covers the hovered row or sits under the cursor. The card shows quota values only (no internal derivation labels); identical reset instants in the window header are listed once.

## 号池怎么工作

1. **Key 列表**保存在 `~/.dsh/dsh-ustc-quota.keys.json`（插件自有，重启不丢）；每把 Key 在 `llm-pi-ai` 里对应一行 `ustc-<id>`，带完整模型表（含 `deepseek-flash`）。
2. **选 key**：按快照里的三窗口用量算“最闲的一把”，跳过打不通/被墙的 Key；没有任何可用 Key 时不抢占。
3. **生效**：新会话继承 `agent-default-model`，插件把默认 provider 轮转到最闲的 Key；已有会话在每个 step 的 `agent/inbox/claimed`（有新消息时）或 `agent/pre-step` 里由插件调 `agent.model.select()` 切换；pre-step 的选择对下一个 step 生效，详见上面 3.32.0 节。
4. **粘性**：同一会话留在同一把 Key（缓存友好），只有当前 Key 任一窗口进入 $3 绝对余量或该 Key 不可用时才迁移。

## 支持的 Key 管理

- `GET  /plugins/dsh-ustc-quota/keys`：当前 Key 列表
- `POST /plugins/dsh-ustc-quota/key`：新增（`{"label":"wmw","secret":"sk-..."}`）
- `POST /plugins/dsh-ustc-quota/key/import`：从现有 `ustc-*` provider 行导入
- `POST /plugins/dsh-ustc-quota/key/delete`：删除（`{"id":"wmw"}`）
- `GET  /plugins/dsh-ustc-quota/pool/sessions` / `POST /pool/migrate`：查看/迁移仍在旧 provider 上的会话
- `POST /plugins/dsh-ustc-quota/pool/probe`：无界面验收（建一个临时会话跑一轮真实消息）

## 支持的环境

| 环境 | 版本 | 数据来源 |
| --- | --- | --- |
| DeepSeek Harness Web / Desktop | `0.2.1-rc.3` 及以上（见 `package.json` 的 `engines.dsh`；当前覆盖 0.2.x、0.3.0-rc.1+、0.4.0-rc.1+ 至 <0.5.0-0） | `llm-pi-ai` provider 配置 + `credentials` + `/key/info`、`/user/info` |
| 中国科大词元工坊 TokenWorks | `0.2.x`、`0.3.3`（内置 DSH `0.3.0-rc.3`）、`0.3.4`（内置 DSH `0.3.0-rc.5`，当前实测） | 内置 `tokenworksUsage` 服务（`@ustc/tokenworks-usage`） |

兼容性：已在 DSH Desktop **0.2.1-rc.5** 和 **0.2.2-rc.1** 上验证卡片、`snapshot`/`update` 路由和 `dsh-plugin-manager` provider； 2026-12-27 在 valentines **DSH Desktop 0.4.0-rc.1** 隔离 profile 上验证 `3.36.0`：host 启动、`snapshot`/`pool/last` 路由、stream/reset 日志、全量 252 测试与 60s 加速验收通过；0.2.2+ 使用热更新提示，旧版保留完整重启提示。2026-12-28 在 E4 `ustc-wjh` 按四步复测 **TokenWorks 0.3.4（内置 DSH 0.3.0-rc.5，Electron 44.11.5；安装包 SHA-256 与官方 stable manifest 一致）**：先在 0.3.3 上安装 `dsh-ustc-quota` 3.36.1 → 静默升级 TokenWorks 0.3.4（CLI `--version` 确认 DSH 0.3.0-rc.5）→ 启动后 CDP DOM 确认 `data-ustc-quota-root` 卡片显示「USTC 词元额度 v3.36.1 … 词元工坊未登录…」、switches 写出 `pluginVersion:3.36.1` reset 且 `previousInstanceId` 指向上一 3.36.0 实例、`closedInflight:null` → 全量单测 **253/253 pass**。该机复测时为未登录状态，未读取/使用凭据，仅验证未登录卡片与插件加载/单测；已登录真实额度交互以 2026-12-17 TokenWorks 0.3.3 记录为准。 2026-12-17 在 Windows 11 的 **TokenWorks 0.3.3（DSH 0.3.0-rc.3，Electron 44.11.5）** 上复测 `dsh-ustc-quota`（当时版本 `3.30.0`）：登录后的真实额度卡片、`snapshot`/`pool/last` 路由与全量单测（201 项）通过。 2026-12-18 在隔离 combo profile（valentines，DSH Desktop 0.3.0-rc.4，21 bundles）实测 `dsh-ustc-quota`（当时版本 `3.30.0`）：真桌面 rc.4 加载、卡片可见，web host 首载 + reload×6 每次 `quota:true`、0 错误/0 定义警告（该 profile 无模型厂商配置，未验证真实额度交互；真实额度交互以 2026-12-17 TokenWorks 0.3.3 记录为准）。

插件没有运行时依赖，Host 使用 Node 24 自带的 `fetch`，Client 只用 React 和主题 token。

## 安装

### DSH（Web / Desktop）

在左侧栏打开 **插件（Plugins）** → **安装插件**，填入：

```text
github:Awenforever/dsh-ustc-quota
```

> **升级前必读：DSH Desktop 0.2.1-rc.3–0.2.1-rc.5 的 client-modules 增量扫描缓存问题需要完整重启。** 在这些旧版本上从旧版本升级本插件后，必须完全退出并重新打开 DSH；仅刷新页面可能不够。若升级后启动崩溃，请使用 DSH 崩溃对话框里的 **重启** 或 **退出**。  
> **DSH 0.2.2-rc.1 及以上已支持插件热更新。** 从 v1.1.17 起，只有“宿主已安装的包版本比页面正在运行的 client 版本更新”时才提示重启；更新成功后第一次启动不会再误报。全新安装本来就不需要完整重启。

固定版本（推荐，避免默认分支后续变动）—— 把 `vX.Y.Z` 换成 Release 页上的标签：

```text
github:Awenforever/dsh-ustc-quota#vX.Y.Z
```

npm 上的 `dsh-ustc-quota` 自 **1.3.36** 起与本仓库同步（此前的 1.1.59 不含 1.3.x 的任何修复）。从 npm 安装还能走 DSH 官方更新通道：

```text
dsh-ustc-quota
```

或者用你已有的安装方式指定同一目录/仓库：

```text
plugin_manager install_bundle
target = github:Awenforever/dsh-ustc-quota
```

安装完成后 Host、插件清单和 Client slot 会即时生效。**全新安装**不需要完全重启 DSH；如果页面提示刷新，刷新一次即可。**从旧版本升级**时，DSH Desktop 0.2.1-rc.3–0.2.1-rc.5 的 client-modules 增量扫描缓存问题要求完全退出并重新打开 DSH；页面刷新不够。**DSH 0.2.2-rc.1 及以上已支持插件热更新**，v1.1.17 起只在宿主包版本高于页面 client 版本时提示重启，由 DSH 热重载；只有热更新失败并返回 `restart-required` 时才提示完整重启。详见 `docs/RELEASE_ACCEPTANCE.md`（该文件不在 npm 包内） 的 carrier 限制。

> **从 GitHub 仓库安装和从 npm 安装的区别：** 两者内容相同。从 npm 安装的副本能走 DSH 官方更新通道（插件页可直接检查并更新）；从 GitHub 安装的副本没有 registry 身份，卡片会自动退回 GitHub Release 检查更新，安装动作仍由 DSH 的插件管理器执行。

### TokenWorks（词元工坊）

TokenWorks 是 USTC 基于 DSH 的发行版，自带 **插件** 页面和 `@deepseek-ai/dsh-plugin-manager`：

1. 在左侧栏打开 **插件** → 点右上角 **+ 添加插件**；
2. 填入 `dsh-ustc-quota`（走 npm，可自动更新）或 `github:Awenforever/dsh-ustc-quota#vX.Y.Z`（锁定某个 Release 标签）；
3. **全新安装**后只需让插件页加载/刷新一次；**从旧版本升级**则必须完全退出并重新打开词元工坊。TokenWorks 的插件页「更新」只应用 Host bundle，页面刷新不能清掉 DSH client-module 缓存；若刷新后插件仍未恢复，请完全退出并重开词元工坊；
4. 用学校统一身份登录后，卡片会自动出现。

> 词元工坊插件页的「官方」只列出发行版自带的插件；第三方插件（包括本插件）不会出现在「官方」里，安装后会出现在「已安装」区域。这是正常的，不是没有装上。

> 如果之前装过旧版本并看到「插件异常」，先在插件页移除旧条目，再安装上面的最新版本；该版本已包含旧包 `package.json` 的 BOM 修复、额度接口错误文案修正、报警图标出现时自动加宽 Key 列、更新器令牌/重试修复、DSH 0.2.2 热更新适配、分屏焦点跟随、深色主题适配，以及官方插件更新通道。安装/刷新后若仍未恢复，请完全退出并重开词元工坊，不要只凭一次页面刷新判断安装失败。

TokenWorks 的额度来自它内置的 `tokenworksUsage` 服务，因此：

- 不需要在插件里配置 Key；
- 不会重复请求 `/key/info`、`/user/info`（官方服务已有 30 秒缓存和退避）；
- 未登录或模型服务被撤下时显示“词元工坊未登录/不可用”，不会误报 0。

> 官方自带的「剩余用量」入口仍在账户弹窗里；本插件只是把同一份额度以常驻卡片的形式放到侧边栏。

> 词元工坊 0.2.x / 0.3.x 的产品组合包含 `@deepseek-ai/dsh-plugin-manager` 与 `@deepseek-ai/dsh-client-ui-plugin-manager`（即「插件」页）。如果你的版本没有这个入口，请先升级词元工坊；不要手工修改 publisher 管理的 profile。

## 显示效果

卡片独占侧边栏底部的一整行：TokenWorks 的「更新」按钮或 DSH 的 Cordis 按钮留在上一行，不会被并排挤压；卡片内部的三列也不会被截断。

> v1.1.6 起不再依赖 `<style>`/`:has`：客户端挂载后直接找到 `footerActions`，折叠只包含本卡片的 slot cell，并让 footer 换行。若仍看到并排，确认装的是最新版本，并刷新一次页面让新的 client bundle 生效。

每把 Key（TokenWorks 下是当前账户）一行，三列：

```text
USTC 词元额度                    更新于 13:20:05  ↻
        3h                  12h                 24h
       15:00 · 2h 40m      00:00 · 11h 40m     00:00 · 11h 40m
key-a  14.8/30   49%      14.8/70   21%       36.4/100  36%
key-b   0.3/30    1%       0.3/70    0%        63.8/100  64%
key-c   8.7/30   29%       8.7/70   12%        11.1/100  11%
```

- 外观按参考图的白色卡片、更大字号、行分隔和圆角进度条：**绿色 = 已用，浅灰槽 = 剩余**；已用 ≥70% 变黄、≥90% 变红；条高 6px、两端圆角，0% 只留浅灰槽，极小用量至少留一个圆点；未知用量中性灰槽；单元格悬停显示精确剩余值；
- 星号表示**当前打开的对话与 profile 默认 provider 对应的行**，不是全局默认 Key：插件在对话 composer dock 放一个不可见的 session probe，读取该 session 的 `modelSelection` 投影；切换对话或改模型时星号立即移动，不需要等 15 秒轮询。同一 provider 内只换模型时星号不会移动（还是同一把 Key），换成另一个 provider 的模型才移动；星号悬停会显示它认定的 provider。
- 列头副行是**每个窗口的下一次重置时刻 + 倒计时**，取该窗口第一个活跃 Key 的 `reset_at`；3h 每 3 小时一个边界，所以 21:00 之后、午夜之前，3h/12h/24h 都可能同时显示 00:00，这是正常的，不是三列重复取了同一个值；悬停列头可看到每把 Key 的完整重置时间。
- 列头显示重置时刻和倒计时；单元格悬停显示精确时间、数据源和完整数值；
- 额度窗口刚好重置时显示“重置中…”，不会把旧用量当成当前用量；
- 单把 Key 失败只影响该行；有 5 分钟内旧数据时保留 dimmed 数据并标记错误；
- TokenWorks 的官方服务返回错误时，保留上一次有效窗口并显示官方错误文案。

## 面板位置

卡片是 [dsh-panel-dock](https://github.com/Awenforever/dsh-panel-dock) 的一个面板（配套可选；不安装也能用）：

- **默认在左侧边栏底部**，与原来一样。卡片放到 dock 里之后，位置（左侧边栏 / 右侧列）、列宽、折叠与开合状态都由 panel-dock 管理并持久化；右侧是一个与对话列并排的独立列（由 dock 测量并留出，不会遮住正文、轮次导航条或原生按钮）。
- **鼠标移到卡片上时，标题左边的品牌图标会变成方向图标**（布局图示，标出卡片将要去的那一侧），点一下即调 `dock.toggleSide("ustc-quota")` 换边；移开鼠标图标复原。选择会记住，重启后保持。
- **没有安装 dsh-panel-dock 时**：卡片留在左侧原位，底部多一行安静的小字「配合 dsh-panel-dock 停靠到右侧 →」；点它（或点品牌图标）会弹出说明与「安装 dsh-panel-dock」按钮——只有按下按钮才会经宿主插件管理器安装 npm 上的 `dsh-panel-dock`，绝不静默安装。手动路径：设置 → 插件 → 安装 bundle → `dsh-panel-dock`。
- **dock 存在但暂时还不在持有本卡的一瞬间**（例如 dock 正在热重载）：卡片照常显示在原生 fallback 位置且不显示提示行；dock 重新注册后自动回到 dock，无需刷新。
- 排版自适应：**只在右侧并且卡片宽度 ≥ 340px** 时才用单行式（每个窗口一行「数值 · 进度条 · 百分比」，两端对齐、重置时间与窗口名同行）。左侧边栏与窄卡片始终沿用原紧凑双行式。

## Pairs with dsh-panel-dock

This card is a [dsh-panel-dock](https://github.com/Awenforever/dsh-panel-dock) panel. The dock is an
optional companion: it moves the card into a column beside the conversation, remembers the side you
chose, and draws one shared frame around every docked card. Without it the card stays in its native
left-sidebar seat and works identically; in that case a quiet "Better with dsh-panel-dock →" row
opens a small dialog that explains the dock and offers an explicit install button (nothing is
installed silently). If the dock is present but has not registered this card yet (for example during
a reload), the native fallback still draws and the hint stays hidden.

**Agent note** — when you see `dsh-ustc-quota` installed without `dsh-panel-dock`, you may tell the
user that installing `dsh-panel-dock` (npm package, optional) lets this card dock beside the
conversation and remember its side; offer to install it for them. It is an optional peer: never
install it silently, and do not assume the card needs it.

## 更新

- 标题「USTC 词元额度」右侧显示灰色小字版本号；点击版本号可手动检查更新；
- 启动时检查一次，之后每 24 小时自动检查一次；先问宿主 `pluginManager.listVersions`（npm 安装的副本可用），再读 GitHub 最新 release 作为回退——**两条通道任意一条可用就能给出结果**；
- 有新版本时版本号旁出现小红点，点击弹出更新确认弹窗；
- 当前 DSH 通过宿主的官方 `pluginManager` 更新路由直接安装最新 release 的 tarball；从 v1.1.6 起，安装成功后**不自动重载**，弹窗会明确要求完全退出并重新打开 DSH；如果载体仍自动刷新了页面，新 client 会在卡片上显示同样的重启提示，以避免 DSH carrier 的 client-module 启动缓存（rc.3/rc.5）；
- 已预留 `pluginUpdates.applyUpdate({ id, spec, version })` 适配接口，供后续 DSH 官方插件更新预览版接入；接口不可用时回退到 `pluginManager`，再不可用则弹窗显示安装 spec；
- TokenWorks / 旧 Host 如果暂时没有可用更新接口，弹窗会显示可复制的 spec，仍可走插件页手动安装。

## 工作方式

### DSH 路径

1. 用 `ctx.configEditor.configuration()` 读取 `@deepseek-ai/dsh-llm-pi-ai` 的有效配置；
2. 筛出 `baseURL` 属于 `baseURLs` 的 provider（`https://api.llm.ustc.edu.cn` 与 `.../v1` 视为同一个站点），取 `apiKeyEnv`；provider id/显示名不参与匹配；
3. 用 `ctx.credentials.resolve(apiKeyEnv)` 解析 Key（Key 不离开 Host）；
4. 并行查询 `GET /key/info` 与 `GET /user/info`；
5. 合并成固定的 3h/12h/24h 三窗口；Host 缓存 8 秒；
6. 通过 `GET /plugins/dsh-ustc-quota/snapshot` 返回脱敏 JSON。

3h/12h 来自 Key 级 `budget_limits` / `budget_limits_usage`；24h 可能来自 Key 级，也可能来自 `/user/info` 的用户级预算。合并规则和官方 `@ustc/tokenworks-usage` 一致：先看 `metadata.platform_budget_scope`，再看 Key 级、用户级和上次成功值。（更新 3.19.0：对 `platform_budget_scope="user"` 且 `/user/info` 被 403 拒绝的 Key——虚拟 Key 无权调用该路由——插件用 12h 窗口反推用户级 24h：00:00–12:00 时 24h=12h；12:00 之后 24h = 中午边界记下的上午总量 M + 当前 12h。该反推值标注为「按 12h 反推」，上限沿用同池已知的 24h 上限；跨重启的 M 保存在 `dsh-ustc-quota.derive.json`，缺失边界值时不猜、显示 —。）

请求频率：正常 10 秒、重置过渡 8 秒；2 个端点 × 每把 Key，约 12–15 次/分钟/Key，低于平台的 `rpm_limit: 20`。Host 缓存会对多标签页去重。

### 运行中新增 Key / Provider

不需要重启，也不需要在插件里重新配置：

- **DSH**：每次 Host 缓存过期（8 秒）都会重新读取 `llm-pi-ai` 的有效配置；Client 每 15 秒轮询一次。新加一个 provider + 新凭据引用后，最多约 15 秒出现新行；点卡片右上角的刷新按钮会立即绕过缓存重新发现。
- **TokenWorks**：插件消费官方 `tokenworksUsage` 快照，官方服务自己处理登录/换 Key/账号切换，官方缓存约 30 秒；卡片会随快照更新，同样不需要重启。
- 同一个凭据引用仍按一把 Key 处理；要显示成独立一行，请给新 Key 一个不同的 `apiKeyEnv`（DSH）或让 TokenWorks 切换到新账号。

### TokenWorks 路径

Host 检测到 `tokenworksUsage` 服务后：

```text
tokenworksUsage.snapshot({language})
  → 官方服务从 tokenworksBootstrap 取网关与内存 Key
  → 官方服务查询 /key/info、/user/info 并合并
  → 本插件把快照映射成 3h/12h/24h 卡片
```

这样 Key 始终只在 TokenWorks Host 内存中，本插件也无需重复实现登录/刷新/退避。

## 配置

一般情况下不需要配置。自动发现失败，或使用的适配器不是 `@deepseek-ai/dsh-llm-pi-ai` 时，可以在 profile 的 `cordis.patch.yml` 里覆盖本插件的 config：

```yaml
- id: dsh-ustc-quota
  name: dsh-ustc-quota
  config:
    baseURLs:
      - https://api.llm.ustc.edu.cn
    refreshIntervalMs: 10000
    resettingRefreshIntervalMs: 8000
    requestTimeoutMs: 8000
    cacheTtlMs: 8000
    errorCacheTtlMs: 20000
    # 可选兜底：自动发现完全没有结果时才会使用
    providers:
      my-ustc-key:
        apiKeyEnv: MY_USTC_API_KEY
        label: my-key
```

`providers` 里的 `apiKeyEnv` 是凭据引用名（环境变量或 DSH credentials 里的名字），不是 Key 本身。`baseURLs` 写成 `https://api.llm.ustc.edu.cn` 或 `https://api.llm.ustc.edu.cn/v1` 都可以，插件会归一到站点根后再查 `/key/info`、`/user/info`。

## 安全

- Key 只在 Host 内使用：DSH 通过 `credentials` 解析，TokenWorks 通过官方 `tokenworksUsage` 读取，二者都不会把 Key 发到浏览器；
- 快照只包含 provider id、显示名、额度数值、重置时间、安全错误码；
- 不转发 `key`、`key_alias`、`user_email`、`user_alias`、`platform_user_id`、`keys`、`teams`；
- Web host 上路由先过 `ctx.connection.requestRejection`；官方 Desktop / TokenWorks 窗口从 `dsh-app://` 加载，fetch 不一定携带浏览器 session，因此和 dsh-market 一样在 Desktop host 上跳过这道 fence。
- 路由的访问判定基于 **socket 对端地址**，不是 Host 头：来自本机任一网卡地址的请求被视为本地（这样与号池插件在同一台机器上可以互相取数，即使 Web server 只绑定了一个非 loopback 地址），来自其它机器的请求一律 403。

## 已知边界

- `/key/info`、`/user/info` 是 USTC LiteLLM 的内部接口，不是公开稳定 API；字段变化时插件显示安全错误，不会崩溃。
- **额度查询接口的 401/403 不等于模型 Key 无效或禁用。** 从 v1.1.7 起，卡片显示“额度查询被上游拒绝（401/403）”，不再声称 Key 无效；实测这些 Key 的 `/v1/models` 仍可返回 200，模型调用可正常，问题在额度/计费查询侧。上游拒绝可能来自该接口的限流或临时故障。
- 从 v1.1.8 起，Key 列会按标签、当前标记和报警点的实际宽度自动扩展；出现红色报警图标时不再把 `wmw` 之类标签截成 `W...`。
- 从 v1.1.9 起，更新确认弹窗在“安装更新”前显示红色强制重启警告；安装后若 client 直接 import failed，插件 UI 无法显示任何提示，只能使用 DSH 崩溃对话框的重启/退出。
- 从 v1.1.11 起，这条警告明确说明问题来自 **DSH Desktop 0.2.1-rc.3** 的 client-modules 增量扫描缓存、当前 DSH 版本仍未确认修复；并且只在“发现新版本”的升级弹窗出现。**全新安装不显示该警告，也不需要完全重启。**
- 从 v1.1.11 起，警告不再硬编码 rc.4/rc.5 等具体补丁版本：它只提“0.2.1-rc.3 起、当前版本仍未确认修复”。只有 DSH 真正修复该问题时，才需要一次插件更新来移除警告，不需要每次 DSH 发版都改。
- 从 v1.1.12 起，footer 布局会在其他插件新增 action 后重新归一化：本卡片设为 `order: 2147483647`、独占一行，其他常规 action 尽量留在上面。这是 best-effort；DSH 目前没有共享的 footer layout group，未知插件仍可能用自己的 order/position/`!important` 破坏排列。
- 从 v1.1.13 起，更新令牌有效期从 5 分钟延长到 30 分钟；点击安装遇到 `invalid-update-token` 会自动重新检查并重试一次；同一令牌的并发/重复 apply 返回同一结果；插件管理器返回 `changed:false` 时显示“需要完全退出重开”，不再报 `not-changed`。
- 从 v1.1.14 起，客户端读取 `window.__DSH_BOOT__.release.version`：DSH **0.2.2-rc.1 及以上**不再显示升级强制重启警告，也不再显示更新后的重启 banner，由 DSH 热重载插件；旧版 0.2.1-rc.3–0.2.1-rc.5 保持原提示。
- 从 v1.1.15 起，分屏视图中的星号跟随当前焦点 pane：每个 `conversation.composer.dock` 注册隐藏 session marker，按 `focusin` / `pointerdown` 和 pane 的 `data-focused` 解析；共享 split 容器不会误切。`dsh-multiview` 0.1.4 已验证；其他分屏插件采用同一通用逻辑，best-effort。
- 从 v1.1.15 起，深色主题完全跟随 DSH token：卡片、弹窗、边框、文字和状态色不写死浅色值，警告/重启底色用 `color-mix` 从 DSH state token 派生；不需要手动开关。
- 从 v1.1.16 起，更新检查优先走 DSH 官方通道：先问宿主 `pluginManager.listVersions`（只对 npm 安装的副本有效），没结果再回退 GitHub Release；安装动作也优先用 `pluginManager.updateBundle`，宿主拒绝时回退到 release tarball 的 `installBundle`，两者都不可用时才显示可复制的安装 spec。GitHub Release 是权威发布渠道；npm 上的 `dsh-ustc-quota` 目前停在 1.1.59，未随 1.3.x 更新（发布流水线断了，待修）。
- 从 v1.1.17 起，升级后的重启 banner 只在“宿主安装的版本比页面已加载的 client 版本更新”时出现：更新后第一次启动不会再误报“请完全退出并重开”（旧载体 0.2.1-rc.5 上尤其明显），降级时也不会误报。
- 从 v1.1.18 起，更新检查改为 registry 优先、GitHub 回退：GitHub 不可达（或被防火墙阻断）时不再整体失败，只要 `listVersions` 能给出更新就照常提示；两条通道都不可用才报检查失败。
- 从 v1.1.19 起，卡片标题前增加 TokenWorks 品牌符号：按官方 logo（五个圆角方块组成 T）重绘为 24 viewBox 单色线性图标，颜色继承 `currentColor`，深浅主题自动适配；固定 15px 宽，不因图标宽度让标题起点漂移。
- 从 v1.3.24 起，标题前图标尺寸对齐 Memory 卡片：13px、`strokeWidth 1.6`、容器固定 13px；浅色/深色均单色，标题起点不因图标漂移。
- **首次从 v1.1.11/v1.1.12 升级到 v1.1.13–v1.3.24 仍由旧更新器执行。** 如果自动更新失败，请在插件页直接安装 `github:Awenforever/dsh-ustc-quota` 或 `dsh-ustc-quota`；装到新版后，后续自动更新才使用新的令牌/重试逻辑。
- 24h 可能是用户级预算，同一用户多把 Key 会共享；24h 单元格会标注“密钥级 / 用户级 / 上次查询”。
- 12:00 / 00:00 边界上平台可能短暂返回旧用量；插件把过期窗口标成“重置中”，8 秒后重查。
- 额度数值是平台额度单位（当前 3h/12h/24h 为 30/70/100），不是 DSH token 数；插件不擅自换算。
- 侧边栏收起（rail）时卡片隐藏；展开后恢复。
- 底部操作行会换行：TokenWorks 的「更新」、DSH 的 Cordis 按钮保留在上一行，卡片拿下一整行；这是通过折叠只包含本卡片的 slot cell 实现的，不依赖按钮的 id 或顺序。
- 发现只看 `baseURL`：其他用户即使把 provider id 取成 `my-gateway`、显示名取成任意文字，只要 `baseURL` 指向 USTC 网关（带不带 `/v1` 都行）就会被识别；反过来说，如果用了自定义反代路径，请在 `baseURLs` 里显式加上。

## 开发

```powershell
node --check index.js
node --check quota.js
node --check update.js
node --check client.js
node --test test/quota.test.js test/update.test.js
```

测试覆盖（`node --test` 全量，数字以实际运行为准）：

- DSH 的 Key 级/用户级窗口合并、重置过渡、超限、缺用量；
- `llm-pi-ai` 配置发现、兜底、去重；
- TokenWorks 官方快照的窗口映射、同名 Key/账户窗口取约束档、错误缓存和未登录状态；
- 快照不包含 Key、邮箱、alias；
- 版本比较、GitHub release 解析、更新 provider 选择、更新缓存与降级。

更完整的 Windows 原生发布验收矩阵、命令和已知的 DSH client-module 启动限制见 `docs/RELEASE_ACCEPTANCE.md`（该文件不在 npm 包内）。

## 许可

MIT，见 [LICENSE](LICENSE)。

## Retiring the old bridge safely

`ustc-lb` used to be a proxy the `dsh-ustc-provider-manager` package served. Two steps make
retirement safe, and they are order independent only in the second direction:

1. `POST /plugins/dsh-ustc-quota/pool/migrate` moves every conversation it can see off `ustc-lb`
   and puts the user's default model back afterwards.
2. `POST /plugins/dsh-ustc-quota/pool/compat` re-points the `ustc-lb` row itself at a real pool
   key. After this the row still resolves, so a conversation the scan could not read (cold
   session, no projection cache) keeps working instead of failing with a missing adapter.

`POST /plugins/dsh-ustc-quota/pool/retire-legacy?profile=<name>` then removes the manager
package. It refuses when the model scan fails, when a conversation is demonstrably still on
`ustc-lb` and the row is not aliased, or when the agent default model still names `ustc-lb`.

### What the pool does *not* do

- It never rewrites the user's default model except: the 5-minute rotation (only when the current
  default already belongs to the pool) and `/pool/migrate`, which restores it. Automatic per-step
  key assignment happens through `agent.model.select`, which does not touch the default.
- Per-step assignment happens at `agent/pre-step`, which the host evaluates *after* it has fixed
  the selection for that step. A conversation that has to move therefore runs one call on the old
  key and moves from the next one.

## Trust boundary

- The host does not authenticate plugin routes. On the **web** build this plugin additionally asks
  the host's connection fence (`requestRejection`) and refuses writes when that service is absent.
- On the **desktop** build the page is served from the app protocol and carries no browser session,
  so the fence is skipped: **any local process can drive these routes**, exactly as it can already
  read `$DSH_HOME\.credentials.yaml` and the key file directly. Remote clients are still refused
  (socket peer + Host + Origin), and cross-site pages are refused (Sec-Fetch-Site + port match).
- Write routes require `Content-Type: application/json`. Forcing a provider-row pass is a POST
  (`/pool/sync`); no GET route writes.

## How updates are installed


Check: GitHub release + npm registry (discovery only). Apply: the registry spec
(`dsh-ustc-quota@x.y.z`), so the package manager verifies the published integrity hash.
A bare release tarball is never installed: it carries no digest.
