# 星驰（xingchi）使用问题与解决记录

> 最后更新：2026-12-15（UTC+8）
> 只记录使用星驰时踩到的问题与解决办法。
> 相关：桥 `D:\study\项目\xingchi-magpie-bridge`；Codex 侧配置详见 `C:\Users\drx\.codex\CODEX-XINGCHI-HANDOFF.md`

## 一、接入 / 协议限制

### 1. `/v1/chat/completions` 不可用
- 现象：回 `400 chat_completions_disabled`，提示改用 `/v1/responses`。
- 解决：只走 Responses API。Magpie 供应商 Base URL 标签选「OpenAI Responses」；桥会把 chat/completions 请求转成 responses。

### 2. 403 client_not_allowed
- 现象：`curl`、`Mozilla/5.0`、`zcode-cli/1.0.0` 等 UA 回 `403 client_not_allowed`。
- 原因：站方按 User-Agent 做白名单（列了 Codex / Claude Code / OpenCode / ZCode / Cursor / Trae 等）。
- 解决：`User-Agent: ZCode/1.0`（或 `zcode/1.0.0 (win32)`）可通过。
  - Magpie 自定义供应商要写 `header.User-Agent=ZCode/1.0`（`user-agent=` 不合法，只认 agent|magpie）。
  - **`provider set` 会清掉 headers**，每次改完 url/responses 都要补回 `header.User-Agent=ZCode/1.0`。
  - 桥里配了 `ua` 主名片 + `fallbackUa` 浏览器名片兜底，遇 403 自动换 UA 重试一次。

### 3. 必须真流式
- 现象：非流式 `/v1/responses` 一律 `400 Upstream request failed`。
- 解决：请求必须带 `stream: true`。桥会强制改写成 `stream:true` 再收齐，对非流式客户端也返回一次性 JSON。

### 4. 分组 / 余额
- 现象：`403 insufficient dedicated balance for this group`。
- 原因：key 在 `Astra` 分组时要用「专属额度」（每周一清零），专属额度 $0 就拒。
- 解决：key 切到 `GPT公益` 分组，用钱包余额（面板顶部两个徽章就是钱包/专属额度）。
- 额度接口是 `GET /v1/usage`（不是 `/api/user/self`，那个 404）；`balance` 单位是 USD。

### 5. 配置填写小坑
- `provider add … responses=true` 会被写成 `"https://true"`，必须填完整 URL。
- `responses=` 填 base（`https://api.xingchiapi.com/v1`），填成 `/v1/responses` 会被 Magpie 再拼一次变成 `/v1/responses/responses`。

## 二、模型名与模型列表

### 6. 2026-12-13 站方换模型：`gpt-6.1-sol` → `gpt-6.3-astra`
- 现象：旧模型回 `404 model_not_found`（"not supported by any configured account in this group"）。不是余额/网络/UA/桥的问题。
- 排查：先 `GET /v1/models` 看当前模型名有没有再变。
- **2026-12-16 起桥改成动态模型列表**：启动时、每 5 分钟（`modelsRefreshMs`/`XINGCHI_MODELS_REFRESH_MS`）以及每次代理 `GET /v1/models` 都会从星驰刷新可用模型并记 `[models]` 日志；请求的 `model` 在最新列表里就原样放行，不在才回退 `modelAlias`（不在列表时用列表第一个）。站方换模型后只要在 Magpie 点「重新获取模型」→ 勾选 → 保存，不用改桥配置。
- 各入口改法：
  - **Magpie**：`magpie provider models xingchi +gpt-6.3-astra`，再 `magpie model api xingchi/gpt-6.3-astra responses`（模型 API 偏好按模型 id 存，换名不继承）。
  - **ZCode 直连入口** `new-provider`：改 `~/.zcode/v2/provider_config.json` 里 `providerId:new-provider` 的 `personalModelIds`/`modelOrder` 和对应 `modelConfigRules` 的 `modelId`（ZCode 热加载；文件是 2 空格缩进无结尾换行）。
  - **Codex**：改 `~/.codex/config.toml` 的 `model`。
  - **桥**：缺省模型别名 `modelAlias` 默认 `gpt-6.3-astra`，所有非 `ALLOWED_MODELS` 的模型名自动改写成它并记 `[model]` 日志。

- **2026-12-16 站方恢复后只剩 `gpt-6.1-sol`**：`/v1/models` 只剩 1 个模型，`gpt-6.3-astra` 回 404 `model_not_found`。桥 `config.json` 已设 `modelAlias`/`allowedModels`=`gpt-6.1-sol` 并重启生效；Magpie 刷新后暴露 `xingchi/gpt-6.1-sol`（Responses 优先）；ZCode `new-provider` 直连模型改为 `gpt-6.1-sol`；实测经桥和 Magpie 网关均 200（恢复初期上游很慢，偶发 20s+/超时）。Codex 配置仍写 `gpt-6.3-astra`，由桥别名改写生效。

### 7. Codex 面板选到不存在的模型
- 现象：选到 Codex 自带但星驰没有的模型（`gpt-6-luna`、`6.2-sol`、`5.6-luna`…）必 404，整轮废掉。
- 解决：`codex debug models` 导出内置目录 → 除 `gpt-6.3-astra` 外全部 `visibility: hide` → 写到 `C:\Users\drx\.codex\model-catalog.json` → config.toml 顶层 `model_catalog_json = 'C:\Users\drx\.codex\model-catalog.json'`（要文件路径，不能内联 JSON）。改完重启 Codex 才刷新。
- 桥侧另有兜底：任何非 `gpt-6.3-astra` 的模型名都会被改写成它。

### 8. Codex guardian 的 `gpt-5.6-luna` 改不掉
- 现象：日志仍出现 `[model] 请求的 gpt-5.6-luna 上游没有，自动改写成 gpt-6.3-astra`。
- 原因：guardian 的模型名硬编码在 `codex.exe` 里，`model_catalog_json` 和 `review_model` 都管不到。
- 解决：靠桥的模型改名兜底（改名后 200 是成功，不是错误）；不要擅自改审批策略。

## 三、100 轮上限

### 9. `400 session_turn_limit_exceeded`
- 现象：「当前会话模型已回复 100 轮」，实测 90 轮 200、105 轮 400。
- 原因：星驰按请求体里的「连续模型条目段」数轮，跟会话 id/UA/账号无关；切模型也不会清零。
- 解决：桥的 turn-guard 自动折叠老历史——`config.json` 的 `turnGuard`：`maxTurns: 90`（超 90 轮触发）、`keepRecentTurns: 60`（保留最近 60 轮原文）、`maxDigestChars: 24000`；固定步长 30 轮一折，第一次 101→71，之后在 61~90 轮间摆动，碰不到 100。撞到 400 还会强制折叠重试一次。
- 折叠会把被折条目落盘到 `folded/`，摘要里给路径供回读。

### 10. 直连入口超限后 `/compact` 也被拒
- 现象：`/compact` 的摘要请求本身带着超限历史，被同一个 100 轮上限拒掉。
- 解决：先切到 **Magpie → `xingchi/gpt-6.3-astra`**（走桥），让桥先折叠，再在输入框选真正的 `/compact` 命令。

### 11. 折叠的代价
- 折叠只在轮边界下刀，结构合法；但被折掉的 30 轮 `encrypted_content` 推理链确实没了，只剩文字摘要（丢记忆，不是改坏状态）。最近 60 轮保持原文。

### 12. 「自动压缩」和 90/60 是两回事
- 桥的 90/60 只管**轮数**，不管 token 总量。
- 客户端（Codex/ZCode）的自动压缩按 **token** 算：Codex `model_auto_compact_token_limit = 500000`（显式预算，默认会按 272K 窗口更早触发）；ZCode 按自己的窗口。
- 大上下文会话（570+ items / 100 万+ token）光靠 90/60 救不了，要用 `/compact` 压上下文。

## 四、Upstream request failed（星驰上游断流）

### 13. 现象与判据
- 错误体是星驰的 `{"error":{"code":"upstream_error","message":"Upstream request failed","type":"api_error"}}`，HTTP 200 的 SSE 中途报错；ZCode 记 `providerCode=upstream_error`、`retryable=false`。
- **桥没崩**：桥 pid 不变、没有 `xingchi bridge on` 新启动行；桥日志记 `[err] 请求处理失败: aborted`（20:24 新版）或 `Premature close`（旧版）。
- 断点通常在 `reasoning-end` 或 `text-end` 之后（模型写完思考/正文，上游掐断）。
- 别和「桥崩」混：桥崩会换 pid + 日志有 `ERR_HTTP_HEADERS_SENT`，ZCode 报的是 `Upstream response stream was interrupted`。

### 14. 什么时候出现
- **大上下文**（会话 570+ items / 100 万+ token）会明显增多 → `/compact` 后恢复。
- **小上下文也会偶发**（2026-12-15 新会话 36~57 条消息、约 150KB 照样中招）→ 星驰服务端间歇性不稳定，属常态。12-15 桥统计：成功 56 / 上游断流 3 / cancel 1。
- 串行也中招，**不是并发**（见第 16 条）。

### 15. 处置
- 重发通常一两次就过；连续失败就 `/compact` 或开新会话。
- 不要改 90/60、不要怀疑余额/模型名/UA。
- **2026-12-15 起桥内自动恢复**：`bridge.mjs` 对 `502/503/504` 及 `upstream_error`/`billing_service_error`/`Upstream request failed`/连接中断做有限退避重试，默认一次请求最多 4 次尝试（5s、15s、30s + 最多 1s 抖动，`config.json` 的 `retry` 或 `XINGCHI_RETRY_*` 可调）。Responses 流式先在桥内收齐，收到 `response.completed/done/incomplete` 才把完整 SSE 交给客户端，半截流丢弃并重发；期间每 15s 发 `: xingchi-bridge waiting` 注释心跳。缓冲上限默认 128MiB（`maxBufferBytes`）。修改 `bridge.mjs` 后仍需重启桥生效。

### 16. 并发大坑
- 多条请求同时发会排队几十秒到几分钟，再报 `Upstream request failed` 或 `Request exceeded the total generation time limit`。
- **测星驰必须串行**；ZCode 里少对该模型开并行子代理；Codex 关 persistent/子代理。

### 17. `503 billing_service_error`
- 现象：`{"error":{"message":"Billing service temporarily unavailable. Please retry later.","type":"billing_service_error"}}`。
- 原因：站方计费微服务抖动（直连和过桥同时挂、小请求也挂），通常几分钟自愈。
- 解决：等一两分钟重发；不是余额不足（那是 `insufficient dedicated balance`），不是 429/403。
- 2026-12-15 晚另见站方整体 503 `{"error":{"message":"Service temporarily unavailable","type":"api_error"}}`：直连 `/v1/responses` 的 `gpt-6.3-astra`、`gpt-6`、`gpt-5.6-sol` 都秒回 503，而 `/v1/models`、`/v1/usage` 200（模型列表已扩到 26 个，`gpt-6.3-astra` 仍在）。桥按 503 重试 4 次（约 56s）仍失败，属站方临时故障，等恢复。

### 18. 两种日志噪声别误判
- `[cancel] 客户端已断开，已取消上游请求`：客户端主动取消（WebFetch 60s 超时、用户点停止），不是故障。
- `[err] 请求处理失败: aborted` 有时是**无害竞态**：客户端收完 `finish` 先关连接，桥的 close→abort 触发记了一条；判据是 ZCode 有没有对应的 `stream.failed` 事件（没有就是误报）。

## 五、桥自身的问题（已修）

### 19. 桥崩溃：`ERR_HTTP_HEADERS_SENT`（ZCode 报 `Upstream response stream was interrupted`）
- 原因：SSE 响应头已发出后，流中途异常（上游断流/客户端 close）落进 catch，无条件 `sendJson→res.writeHead` 再次 writeHead，把整个进程带崩（一个请求出错=桥挂=所有在途请求全断，一天崩 10+ 次）。
- 修复：catch 里判 `res.headersSent || res.writableEnded || res.destroyed` → 只 `res.end()` 就地收尾，绝不再 writeHead。回归测试：`bridge.test.mjs`「mid-stream upstream cut does not crash the bridge」。
- **改 `bridge.mjs` 不热加载**：要生效必须重启桥（`Stop-Process -Id <pid> -Force`，Magpie 看护 5 秒内拉起新 pid）。会话活跃时不要重启（会话本身走 18445，会掐断当前回答）。

### 20. 上游响应头等太久被 fetch 断掉
- 现象：Node/undici 302.5 秒、bun fetch 360 秒就断响应头（`fetch failed` / `TimeoutError`），而星驰攒完整段回复才发响应头（大请求可等 3 分钟+）。
- 解决：桥改用 `node:http/https` 直连，超时由 `upstreamIdleTimeoutMs`（默认 30 分钟静默）控制；本地 mock 复测 380 秒能等到。

### 21. 客户端断开后上游还在跑
- 20:24 版新增：客户端断开即取消上游（`res.once("close")` → `controller.abort()`，覆盖流式/非流式 Responses、Chat 与重试）；流式分支另绑 close→abort。

### 22. 桥脚本/日志细节
- 折叠原文落盘 `folded/folded-e{epoch}-{时间}.jsonl`（>64MB 不落盘，保留 20 份）。
- `bridge.log`（UTC 时间，>5 MiB 清空）记录启动/折叠/请求/错误。

## 六、客户端超时与档位（使用中遇到的）

### 23. Codex 超时与重试
- `stream_idle_timeout_ms = 900000`（默认 5 分钟太短，星驰几十秒才出响应头）、`stream_max_retries = 2`（原来 5）。
- 桥上游默认 30 分钟静默超时。

### 24. 档位
- 上游只认 `low/medium/high/xhigh/max`；直连打 `ultra` 回 400。
- 经 Magpie 走桥不用管：Magpie 会把 ZCode 的 `output_config.effort`（含 `ultra`）适配成模型档位。
- Codex 的 Ultra 能用（别被手工拼请求的 400 误导）。

### 25. 零宽水印
- 站方在回复尾部注入 `U+2063` + 48 位 `U+200B/U+200C` 二进制水印；桥有 `stripWatermark` 开关（默认 false，按行洗 `output_text.delta`）。2026-12-09 复测短回复未再抓到，开关留着无害。

## 七、签到 / 面板凭证

### 26. 签到失败 / 面板 401
- 面板登录 JWT 与 sk- API key 是两套凭证：sk- key 调模型用；面板 JWT 只用于每日签到和查面板余额（`%APPDATA%\magpie\xingchi-panel.json`）。
- JWT 过期：`checkin.mjs` 会自动 `POST /auth/refresh` 续期；续不上就重跑 `node login.mjs`（临时 Edge + CDP 抓 localStorage，Turnstile 只能真人点）。
- 计划任务：`XingChi每日签到` 每天 09:30 跑 `node checkin.mjs --once --jitter 1800`。

### 27. 桥的健壮性与本地安全加固（2026-12-15 晚）
- 本地校验：只接受回环 Host（127.0.0.1 / localhost / [::1]）；带 Origin 的跨源请求一律 403；POST 必须是 `Content-Type: application/json`（否则 415），防网页 CSRF / DNS rebinding 消耗配置里的 key。
- 请求体上限默认 256 MiB（`maxRequestBodyBytes` / `XINGCHI_MAX_BODY_BYTES`，超限 413 并断开）；流式/非流式响应缓冲都有 128 MiB 上限，上游错误体最多 4 MiB；客户端断开时 GET `/v1/models`、`/v1/usage` 也会中断上游。
- 路由精确匹配（带 query 允许）：`/?x`、`/v1/models?client_version=…` 可用，`/v1/modelsXYZ` 不再命中。
- `chat/completions` 流式响应补回 `Content-Type: text/event-stream` 头（之前丢了）；`toResponsesBody` 对 null/畸形 messages、tools、content 片段不再 500。
- 缺省 `model` 会回填到转发 body；改 `bridge.mjs` 会被 Magpie 插件宿主监视并自动重载（旧子桥被杀、新桥拉起），所以编辑期间日志会出现连续启动记录。
- 测试：`node --test --test-timeout=60000` 37/37、Bun 1.4.2 通过；测试脚本全局 60s 超时，`post()` 请求另带 60s `AbortSignal.timeout`。
- 验证：pid 10788（23:13:01）加载最终版；`GET /` 200、`/v1/modelsXYZ` 404、跨源 403、text/plain 415、`/v1/models?client_version=1.0` 200。
