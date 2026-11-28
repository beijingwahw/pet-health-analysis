# 宠物健康分析

上传猫 / 狗照片，AI 识别品种、评估体型年龄与营养状况，并给出主粮与营养补充建议。

基于 Next.js 15（App Router，Node Runtime）+ TypeScript strict + Tailwind CSS 4 + zod + ioredis（可选）构建。无数据库、无用户系统，图片仅在单次请求内处理，不落盘存储。生产级规范见 `docs/PRD.md`（唯一真相源）。

## 快速开始

```bash
# 1. 安装依赖
npm install

# 2. 配置环境变量（模型 Key 必填，其余有默认值）
cp .env.example .env.local
# 编辑 .env.local，填入 MODEL_API_KEY

# 3. 开发模式
npm run dev
# 或生产模式
npm run build && npm start
```

打开 http://localhost:3000 即可使用。

## 关键命令

| 命令 | 说明 |
| --- | --- |
| `npm run dev` | 开发模式 |
| `npm run test` | vitest 测试（T1-T10 + 第 2-8 轮加固回归 + 13 条结构守卫，模型调用全部 mock，不耗额度） |
| `npm run test:redis` | Redis 路径集成测试（需 `REDIS_URL`，用 db15，套件结束 FLUSHDB；未设置时自动跳过） |
| `npm run test:coverage` | 覆盖率报告（v8 provider，全局 + 按文件阈值见 `vitest.config.mts`；第 8 轮起为 CI 强制门禁，阈值红线即发布红线） |
| `npm run typecheck` | TypeScript 严格类型检查 |
| `npm run lint` | ESLint 检查（ESLint 9 flat config，`eslint .`） |
| `npm run smoke` | Smoke Test（会发起一次真实模型调用） |
| `npm run build` | 构建（standalone 产物，供 Docker 使用） |

## 环境变量

完整清单（含限流、成本护栏、Redis、管理端点、特性开关）见 `.env.example`，分组注释齐全。`.env` / `.env*.local` 已被 `.gitignore` 排除。

> 💡 智谱 **Coding Plan** 订阅的 Key 需使用专用端点：`MODEL_BASE_URL=https://open.bigmodel.cn/api/coding/paas/v4`（标准端点会报"余额不足"）。已在本项目 `.env.local` 中配置，并使用 `glm-5.3-flash` 模型。

> ⚠️ 真实 Key 只写入 `.env.local`（已被 `.gitignore` 排除），严禁硬编码进代码或提交到仓库。

## 架构要点

- **部分成功语义**：模型输出核心字段（species/breed/summary）齐全即成功，其余字段缺失时前端隐藏对应卡片（PRD 附录 B）
- **韧性层**：模型抽象层（切换供应商只改 3 个环境变量）+ 熔断器（连续 5 次失败熔断 60s）+ 限流（单 IP/分钟、单 IP/天、全局/分钟，Redis 缺失时内存降级）+ 日成本护栏（**token 主判据** `COST_PER_1K_TOKENS` + 按次兜底，任一超限自动停服；运维可经 `GET /api/admin/stats?reset_cost_limit=1` 复位，Redis 清除失败时响应会如实携带 `warning`；`DAILY_COST_LIMIT=0` 显式关闭，仅压测/预热临时使用）
- **供应商故障转移**（第 4 轮 R2）：配置 `MODEL_FAILOVER_URL/_API_KEY/_NAME` 三项齐备即启用——服务层失败当次请求内自动切换备用，失败方进入 60s 冷却（`PROVIDER_COOLDOWN_MS`，期间流量直达备用，不再陪烧主供应商的 45s 超时），到期半开探测自动回切。`MODEL_REJECTED`/客户端中止不转移；解析失败可转移但不计熔断；链上每次调用照常计入 attempts 与成本口径。**429 感知转移**（第 9 轮 R4，`PROVIDER_RATELIMIT_FAILOVER` 默认关）：开启后主供应商 429 时同请求转移下一家（不同供应商限额独立）+ 按上游 `Retry-After` 头标记冷却、不计熔断——限流期间用户无感切备；**错误反馈自愈重试**（第 9 轮 R5，`MODEL_RETRY_FEEDBACK` 默认关）：解析失败的重试携带「上次错在哪」的反馈，调用次数不变（`finish_reason=length` 截断时反馈追加压缩篇幅指令，第 10 轮 R6——截断病反馈「只输出 JSON」是误诊）；**对冲请求**（第 10 轮 R4，`MODEL_HEDGE_MS` 默认 0=关，推荐 1500）：主调用拖过阈值即向备用并行发一路、先成功者胜出（Tail at Scale——转移救「已失败」，对冲救「还在拖」）；对冲是真实调用（计入 attempts 与用量），开启即接受尾部场景的双倍调用峰值——用预算换尾延迟；**重试预算**（第 10 轮 R5，`RETRY_MAX_CONCURRENT` 默认 0=关，推荐 6）：在途额外调用的进程级硬顶（Envoy max_retries 对标）——重试与对冲共用池（第 11 轮 R1：对冲发出同样占用/受检，推荐组合 hedge+budget 同开时上界不翻倍），满则直接以既有错误落败，`model_retries_capped_total` 可观测；对冲三件套 `model_hedge_sent_total`/`model_hedge_won_total`/`model_hedges_capped_total`（第 11 轮 R6）回答「发了多少/赢了多少/被挡了多少」；**竞速输家信号**（第 12 轮 R0/R1）：输家真实烧穿自身超时的截尾样本照常计入 EWMA（取消 ≠ 截尾）、输家的服务层失败照样进冷却（对冲补救成功 ≠ 主供应商没有故障——学费语义不被补救路径绕过，主持续故障时后续请求 attempts=1 直达备用）；**自适应对冲阈值**（第 12 轮 R4，`MODEL_HEDGE_ADAPTIVE` 默认关）：对冲延迟从主供应商 EWMA 派生 `max(MODEL_HEDGE_MS, EWMA×MODEL_HEDGE_FACTOR)`——静态阈值对快供应商太早（成本翻倍）、对慢供应商太晚（尾部已发生）；静态值仍是唯一开关与成本下限；**分布感知对冲**（第 13 轮 R2，`MODEL_HEDGE_QUANTILE` 默认 0=关，推荐 0.95）：形状假设的完整升级——按主供应商延迟窗口（容量 256）的 nearest-rank 经验分位数直接派生（截尾样本同源计入、静态下限/冷启动回落/派生≥超时不启用、与 ADAPTIVE 同开分位数优先，gauge `model_call_hedge_quantile_ms`）；**冷却退避**（第 13 轮 R5，`PROVIDER_COOLDOWN_BACKOFF` 默认关）：双信号优先级显式——429 的 Retry-After 主导永不放大，服务层冷却按连续失败计数退避 ×2^(n-1)（钳制 600s、成功清零），硬 down 供应商不再每 60s 被探测一次永远 60s；**双双失败完备处置**（第 14 轮 R0/R1）：主与对冲都落败时后落者同样获得截尾样本与排除/冷却（裁决的处置域=全部已落定者——双排除使链即刻耗尽，不再重选刚失败过的供应商再烧一遍）；**延迟直方图跨实例合并**（第 14 轮 R2，`MODEL_HEDGE_QUANTILE_CROSS` 默认关，需 QUANTILE 同开）：窗口观测发布到共享列表 + 周期读回合并——多实例下分位数来自全流量而非本实例 1/N 有偏子集（EWMA 指数遗忘语义不合并不强行；发布失败回并不丢）；**对冲目标分布资格**（第 14 轮 R3，`MODEL_HEDGE_TARGET_SELECTIVE` 默认关）：目标窗口中位 ≤ 派生阈值才发射——异构链上打向分布更差的目标几乎必然输掉竞速，纯成本止损（冷启动放行，skipped 独立计数）；**目标资格胜负反馈**（第 15 轮 R2，`MODEL_HEDGE_TARGET_WINRATE_SAMPLES` 默认关）：按目标维护最近 N 次已决出对冲的胜负窗口，全负挂起 60s+半开重探、胜利清挂起（先验门×后验门串联——估计说可胜的目标准连输时止损）；**半开在途约束与跨实例挂起共享**（第 16 轮 R0/R3）：探测相位同时只放行一路（到期突发不放大成本尖峰）、挂起结论 PSETEX/DEL 全 fleet 共享（结论类共享天然幂等，多实例不重复交学费）；**胜负计数跨实例聚合**（第 17 轮 R3）：所有权分区 field（每实例只发布自己的增量——天然防双计），fleet 负数 ≥N 且胜数 =0 判挂起（聚合视图=远端+待发布增量并集）；挂起发布入冲刷登记表 + 胜利 DEL 条件化（健康路径零空写——fire-and-forget 按形状扫全收编）；**原子发布与遗忘窗**（第 18 轮）：增量发布单 eval 原子（HINCRBY+时间锚+EXPIRE 一脚本）、读回按 t 锚 1h 窗过滤+顺带清理——TTL 活跃续期不是遗忘，一次胜利不再终身免疫；**窗宽随 N 缩放**（第 19 轮 R2）：clamp(N×15min, 30min, 6h)——固定窗在低流量目标上判定永远到不了 N（证据未攒够就被遗忘）；**场次级 bucket**（第 20 轮 R3）：计数 field 带 15min 时间桶——每场证据按自己的时刻进出窗（持续活跃实例的陈年败迹不再压秤）；**下限动态化**（第 21 轮 R4）：clamp(2×N, 8, 32)——证据需求越高最小样本越大（稀释到分位数不可信的保护是名义保护）；字段数可观测（analyze_winrate_fields——清理健康）；**下限 × 尾形联合**（第 22 轮 R4）：重尾档（尾比 p95/p50 ≥4，迟滞退 3.6）下限 ×2 钳 64——重尾分布的分位数在同样本量下分辨率更差，证据强度与分布形状相乘；**fleet 胜负聚合视图**（第 22 轮 R3）：model_hedge_fleet_outcomes{provider,outcome}——挂起判定的输入去黑箱（与判定同源 fleetWinrateFor 单点，跨供应商一屏）；**漂移病征与档位共享**（第 23-24 轮）：losses 连续增长且零胜的读回轮数 ≥3 warn / ≥6 error 升格（轮数时间维）且塌方（≥3 轮且 ≥3×）第 3 轮提前 error（幅度深度维——driftMultiple 直读）、重尾档位结论发布失败有限频告警 + model_heavytail_publish_total{outcome} 三值域时序（fleet 收敛健康）、重尾档位结论跨实例共享（model:heavytail 键 OR 合成——fleet 派生一致性）+ 生效档同源镜像 analyze_hedge_heavytail{provider,origin}（共享机制的实际运转可见）；**合并窗口年龄过滤与弃批**（第 15 轮 R0/R1）：共享样本带时间戳、超龄（TTL/2）读回丢弃——静默期/慢流量下陈旧多数不再淹没新鲜观测；发布失败弃批（at-most-once，无偏优先）；**实例配额防驱逐**（第 16 轮 R2）：三段编码按实例分桶、每桶 ⌈256/n⌉、推送侧 4× 余量——突发实例（压测/重放）最多占 1/n，稳态观测不被整体清出；**成员注册分母**（第 17 轮 R2）：活跃窗 ZSET 稳定分母 max(注册数,桶数)——瞬时参与者不扰动稳态配额；**心跳解耦**（第 18 轮 R2）：同步周期即心跳——缓存全命中的存活实例不失配额保护（活着=在同步不是在产出）；**fleet 规模可观测**（第 19 轮 R4）：analyze_latency_hist_members gauge——配额分母枢纽（扩缩容后保护如何变化不再盲猜）
- **优雅停机排水**（第 4 轮 R3）：SIGTERM 后 `/api/ready` 转 draining（503，LB 停止路由）、新请求 50301、在途请求完整走完再退出（`DRAIN_TIMEOUT_MS` 默认 10s；compose `stop_grace_period: 20s`）；退出前冲刷在途异步副作用（`RELEASE_FLUSH_TIMEOUT_MS` 默认 2s：并发租约释放 + 用量/护栏记账写 + 结果缓存写三类 fire-and-forget 副作用，第 10 轮 R2 泛化、第 11 轮 R2 收编缓存写——滚动更新窗口内新实例不被幽灵租约拒绝、最后一单记账与缓存不被 exit 截断）
- **护栏写路径 fail-closed**（第 6 轮 R0）：成本护栏标志写 Redis 失败（noeviction 写满形态）不再静默吞掉——日志如实标注 `scope:"instance_only"`、限频告警、readiness 报 `cost_flag_unpersisted`、`cost_flag_persisted` gauge 归零，多实例下不会「日志宣称全站停服、其他实例继续付费」
- **滑动窗口限流**（第 4 轮 R4）：分钟级规则为加权滑动窗口（当前分钟 + 上一分钟 × 0.5），消除整点边界的 2 倍突发；Redis 路径单 Lua 脚本原子执行，INCR/EXPIRE 不可能被中断留下永不过期的僵尸键
- **内容寻址结果缓存**（第 5 轮 R1）：同一张照片（字节级相同 + 模型配置指纹）重复提交直接返回缓存（`RESULT_CACHE_TTL_SEC` 默认 1h，0=关闭），0 次模型调用 0 成本；限流仍前置，命中单独计 `cache_hit` 不进成本口径，响应头 `X-Cache: HIT|MISS` 直判；换模型/改提示词自动失效；**同图在途合并 single-flight**（第 7 轮 R2）：缓存启用时并发同图只有一个模型调用（leader），跟随者等待其结果——`X-Cache: HIT` + 日志 `cache:"coalesced"` + 独立口径 `cache_coalesced_total`；失败共享不缓存、记账只记一次，`RESULT_CACHE_TTL_SEC=0` 即关闭合并
- **准入控制**（第 5 轮 R2/F2）：并发在途上限（全局 `MAX_CONCURRENT_ANALYZE=12`、单 IP `MAX_CONCURRENT_PER_IP=2`），ZSET 租约单 Lua 原子授予、进程崩溃靠租约到期自动归还；超限 50301/OVERLOAD + `Retry-After: 2s`，零成本不记账——限流管速率，这里管资源占用（无此防线时 12 个 IP 可打出 ~2.1GB 内存峰值）；租约低于 `ROUTE_TIMEOUT_MS+5s` 会被钳制并告警（第 6 轮 R6，设错不再静默失效）；可选 AIMD 自适应上限（`CONCURRENCY_ADAPTIVE=true`，默认关——以本机事件循环延迟为信号源乘性减/加性增，静态上限仍是天花板，第 6 轮 R8）；**准入排队**（第 8 轮 R1，`CONCURRENCY_WAIT_MS` 默认 0=满即拒，推荐 2500）：满载请求在预算内轮询等槽而非立即 50301——等待期不占租约不读包体（内存驻留 ≈ 0）、近似 FIFO、中止信号即时退出，短突发从「失败」变成「稍慢的成功」（`analyze_concurrency_queued_total{outcome}` 口径）；**AIMD×队列联动卸载**（第 12 轮 R5，`CONCURRENCY_QUEUE_SHED` 默认关，依赖 ADAPTIVE 信号源）：过载窗口内满载新到立即卸载（`analyze_concurrency_queue_shed_total`）——过载时先收队列（排队者是纯负债），在队者不驱逐、信号恢复自动重开；**排队公平准入**（第 12 轮 R6，`CONCURRENCY_QUEUE_FAIR` 默认关）：FIFO 链表 + 同实例释放即刻只唤醒队首一个（严格 FIFO + 防惊群），轮询保留为跨实例兜底；**跨实例公平准入**（第 13 轮 R3，`CONCURRENCY_QUEUE_FAIR_CROSS` 默认关，需 FAIR+Redis）：序升级为共享存储全局序（Redis ticket：INCR 取票 + 全局序 ZSET），序判定与授予在 ACQUIRE 脚本内原子完成（新到不插队/非队首不授予/授予原子移票），票据过期编码兜底僵尸搁置 ≤1s——公平性（序）是跨实例的、交接即时性是进程内的；**AIMD 恢复记忆**（第 13 轮 R4，`CONCURRENCY_ADAPTIVE_RECOVERY_SAMPLES` 默认 1=现状，推荐 3）：乘性减后需连续 N 个平稳采样才恢复加性增，防锯齿振荡；**跨实例队列软上限**（第 14 轮 R4，`CONCURRENCY_QUEUE_CROSS_MAX` 默认 0=关）：取票点原子判定全局在等深度（ZCARD）——跨实例上界不再是「实例数×QUEUE_MAX」近似，过载窗口内上限减半（AIMD 联动，信号源同 SHED）；**恢复期梯度感知加性增**（第 14 轮 R5，`CONCURRENCY_ADAPTIVE_RECOVERY_STRONG_SAMPLES` 默认 0=关，推荐 2）：连续 K 个强梯度采样（gradient≥0.95——p99 贴回基线）后步长 +2、弱梯度打断——真健康期快爬，防锯齿与恢复速度按梯度分档；**分层让位**（第 15 轮 R3，复用 CROSS_MAX 零新变量）：过载收缩收旧不只拒新——rank ≥ 减半上限的在队票据在授予点原子判定让位（{0,4} 立即退出），先到者权益保留；**AIMD 内存信号**（第 15 轮 R4，`CONCURRENCY_ADAPTIVE_MEMORY_MAX_MB` 默认 0=关）：RSS 超限判过载与事件循环梯度并联、回稳迟滞 ×0.9——RSS 逼近容器限额时先收并发，把 OOM kill 变成可控准入收缩；**预算感知让位**（第 16 轮 R4，零新参数）：member 前缀即等待预算——过载期剩余不足地平线（宽限+500ms）的非队首票据一并让位，队首豁免最后一搏；**GC 暂停占比第三信号**（第 16 轮 R5，`CONCURRENCY_ADAPTIVE_GC_PERCENT` 默认 0=关）：窗口内 GC 时长/墙钟超阈值判过载，三信号并联、迟滞回稳、gauge node_gc_pause_percent；**位置解析式预算让位**（第 17 轮 R4）：horizon = 宽限 + rank×250ms——rank r 期望授予 ≥r×轮询上界，解析地等不到才让（r=1 放宽少误杀、大 r 更早让）；**融合分数分级收缩**（第 17 轮 R5）：三信号归一取最坏（gauge analyze_concurrency_fusion_score），重度过载（水位 1.5×/梯度 2.0）×0.5 深收缩——过载门保持布尔 OR（迟滞不替换）；**分级边界迟滞**（第 18 轮 R4）：重档状态带迟滞带（1.35-1.5 维持档位）——边界抖动的乘性跳变收敛；**公平全局可观测**（第 18 轮 R3）：fair_depth + fair_head_remaining_ms 双 gauge——队首剩余存续贴近 0 = 队首滞留告警；**读前清扫与滞留处置**（第 19 轮 R0/R3）：快照复用 ACQUIRE 的前缀清扫（僵尸队首不伪造告警）+ 滞留限频 warn 诊断（被动病征优于主动盯盘）；**维度归属**（第 19 轮 R3）：fusion_dominant{dim}——1.8 分不用猜是内存还是 GC；**处置升级**（第 20 轮）：诊断自驱（10s 定时器不寄生 scrape——无人抓取仍有诊断）+ 连续滞留 streak 升格 error（单次是弱证据、连续是结构病征）+ 清扫失败只退化维护不拖瞎观测；**修复只修发生的一半**（第 21 轮）：空态也清零（排空即缓解）、启动点移到 CROSS 等待点（业务路径拉起——自驱不再依赖首个 scrape）、滞留日志带融合归因（fusionScore+越界维）、阈值 FAIR_STALL_ERROR_THRESHOLD 可调；**越界维集合**（第 20 轮 R4）：fusion_overloaded{dim}——多维同越界全部可见（dominant 答谁最坏、overloaded 答谁在坏）+ perBucket 下限 8（稀释到分位数不可信的保护是名义保护）；**观测在场性**（第 22 轮）：归因字段带采集在场门（ADAPTIVE 关闭时缺席显式 unavailable——fusionScore=0 是「从未测量」不是「测量过且平稳」，一跳归因不指向未测量的暗区）、空队列不渲染 head_remaining=0（病征签名值不无载体渲染——告警规则不在空闲期空放）、滞留日志带 remediation 处置建议（越界→查扩本机/平稳→查共享存储/缺席→先开 ADAPTIVE 三值域一跳直译）+ error 级 webhook 外送（DIAG_WEBHOOK_URL：3s 超时、在途上界 2+drop 计数——外送有界且丢弃可见）；**事件生命周期对称**（第 23 轮）：error 级发作后的缓解发 resolved 事件（info+外送，携带 peakStreak/时长/末次 remediation 回执——订阅者不靠静默超时猜恢复）、外送通道失败有 60s 限频告警（consecutiveFails+lastSuccessAt——URL typo 从日志可感知）、分级订阅 DIAG_WEBHOOK_LEVEL（error 默认/warn 可选）；**机器可配对性**（第 24 轮）：escalated/resolved 载荷共享 episodeId（订阅端按 id 配对与去重——缺身份的 resolved 是孤儿事件）、resolved 门=送达门（送达过必有缓解——分级打开哪档缓解跟到哪档）、缓解-建议关联统计 analyze_stall_resolution_total{remediation}（哪类归因形态的滞留最常缓解——关联不是因果）；**作用域一致**（第 25 轮）：episodeId 带实例前缀（fleet 消费域唯一——多实例不碰撞、订阅端按生产实例聚合）、发作-缓解双侧分类计数（escalation_total 分母入册——平息率 per 建议方向可算）
- **熔断渐进恢复**（第 5 轮 R3）：半开态并发放行 `CIRCUIT_HALF_OPEN_PROBES`（默认 3）个探测，全部成功才关闭、任一服务层失败立即重开；纪元机制保证晚到释放对状态错配幂等；`circuitBlocksCall()` 为真只读判定（CQS，第 6 轮 R1——查询不再消耗探测槽）
- **Prometheus 可观测**（第 5 轮 R4）：`GET /api/metrics`（ADMIN_TOKEN 鉴权）输出文本暴露格式——RED 指标 + 容量/熔断/冷却/EWMA gauge；`/api/admin/stats` 附实时快照 `now` 与缓存命中率；日志携带 W3C traceparent 的 traceId（第 5 轮 R5），响应头 `x-request-id` 双通道。第 6 轮 R4/R8a 起：`analyze_duration_seconds` 按结果码分维度；抓取方发送 `Accept: application/openmetrics-text` 时输出 OpenMetrics 1.0 形态，耗时直方图携带 traceId exemplar（Grafana Tempo 可从 P95 尖刺一键跳 trace）；新增 `cost_flag_persisted` / `analyze_concurrency_limit` / `node_event_loop_delay_p99_seconds` gauge
- **熔断探测权释放**：半开态探测无论结果如何（成功/服务层失败/解析失败等无结论）都必须归还探测权，由 `model.ts` 的 try/finally 强制保证——任何绕过释放在路径都会造成不可逆停摆（第 3 轮 R0）
- **liveness/readiness 分离**：`/api/health` 永远 200（进程活着，供前端与监控读字段）；`/api/ready` 按业务可用性返回 200/503，Docker HEALTHCHECK 与 LB 探活指向它——业务停摆可被自动感知（容器重启、LB 摘除、告警）
- **IP 信任模型**：客户端 IP 按 `TRUSTED_PROXY_HOPS` 从 `x-forwarded-for` 右侧取值（左侧段客户端可伪造），配合 Nginx `$remote_addr` 覆盖式回填；多层代理（CDN）部署时需把 `TRUSTED_PROXY_HOPS` 设为实际代理层数；无代理直连形态必须显式设 `EXPECT_TRUSTED_PROXY=false` + `UNKNOWN_IP_STRATEGY=permissive`（身份不可分辨时仅全局限流生效，且首次请求即产生 error 告警日志）
- **零成本失败不记账**：维护模式、熔断拦截、缺 Key 等未发生真实模型调用的失败不进入用量统计——避免一次维护把服务推进成本熔断且无法自动恢复
- **探活缓存**：`/api/health` 的 Redis `PING` 结果缓存 5s + `Cache-Control: no-store`，压住匿名刷探活造成的 Redis 往返放大面，Redis 故障时也不拖慢首屏
- **Redis 数据语义**：本实例存放成本护栏标志与用量统计（不可丢失数据），丢失途径有两条各有一条防线——内存淘汰由淘汰策略 `noeviction` 挡（`allkeys-*` 会让攻击者用限流键静默挤掉护栏标志），磁盘重建由持久化挡（compose 的 `redis-data` 卷 + AOF，第 9 轮 R1——否则 compose down/up 即丢：已触发的成本熔断失效 = 当日预算被重置）；护栏在「配置了 Redis 但不可读」时 fail-closed（停摆可恢复，超支不可恢复）；`REDIS_COMMAND_TIMEOUT_MS`（第 9 轮 R6，默认 0=关）开启后 TCP 黑洞下命令不再无限挂起
- **安全合规**：魔数校验不信任扩展名（前后端同一份实现）、前端压缩并剥离 EXIF、图片仅内存处理不落盘、结构化日志脱敏（密钥 `sk-***`、IP 仅前两段）、CSP 等安全响应头 + `poweredByHeader: false` 指纹抑制（第 9 轮 R2——静态预渲染页默认外泄 `X-Powered-By: Next.js`，已实证并关闭）；请求体 14MB 上限**流式强制**（第 7 轮 R0：按实际读取字节计、超限即取消读取，chunked 传输无 Content-Length 同样生效——不依赖代理层，直连形态单请求不可 OOM）；**时间维度同口径**（第 8 轮 R0）：55s 接口整体预算覆盖包体读取→模型调用全程，慢速请求体（slowloris）在预算内被中止并取消读取——并发槽不再可被无限期占用；**出站方向对称**（第 9 轮 R0）：供应商响应体同样有字节上限与中止分类（入站防御不自动延伸到出站）
- **结果传递写路径防御**（第 8 轮 R3）：分析结果经 sessionStorage 传给 `/result`（不进 URL），写路径有异常保护与内存回退——存储配额满 / Safari 隐私模式下已成功的结果不会被吞成「网络异常」（回退条目活在当前页面会话，刷新即弃，与 /result 文案一致；读取顺序「回退存在即最新」防止存储里的旧结果冒充新分析）
- **错误契约**：数字错误码 + requestId 贯穿日志与响应

## API

| 端点 | 说明 |
| --- | --- |
| `POST /api/analyze` | 分析接口：`multipart/form-data`（字段 `image`）或 `application/json`（`{ image: base64, mimeType }`）；jpg/png/webp，解码后 ≤ 10MB |
| `GET /api/health` | liveness 探活（永远 200，只证明进程活着）：`{ status, modelCircuit, redis, ready, reasons }`；前端维护态探测与外部监控读字段用 |
| `GET /api/ready` | readiness 探活：业务可服务返回 200；维护模式 / 成本熔断 / 标志不可读（`cost_flag_unreadable`，排障方向是 Redis 而非日限额）/ 标志未持久化（`cost_flag_unpersisted`，第 6 轮 R0——本实例已触发护栏但写 Redis 失败）/ 熔断 open / 半开卡死 / 停机排水（`draining`）时返回 **503** + `reasons`。**Docker HEALTHCHECK 与 LB 健康检查必须指向本端点**（只看状态码的探活探 `/api/health` 等于没探） |
| `GET /api/admin/stats` | 近 7 日统计 + 实时快照 now + 缓存命中率（`Authorization: Bearer ${ADMIN_TOKEN}`） |
| `GET /api/metrics` | Prometheus 文本暴露格式（同 ADMIN_TOKEN 鉴权；RED 指标 + 容量/熔断 gauge，供 Grafana 等抓取）。**Accept 协商（第 6 轮 R4）**：抓取方发送 `Accept: application/openmetrics-text` 时输出 OpenMetrics 1.0（耗时直方图携带 traceId exemplar，可联动 Grafana Tempo）；默认仍为 `text/plain; version=0.0.4` |

响应包裹：成功 `{ "code": 0, "data": {...} }`；失败 `{ "code": <数字码>, "message": "<用户文案>", "requestId": "<uuid>" }`。

错误码（PRD 8.1）：

| code | HTTP | 含义 |
| --- | --- | --- |
| 40001 | 400 | 图片格式非法 |
| 40002 | 400 | 图片超过 10MB |
| 42901 | 429 | 触发限流（响应带 `Retry-After`） |
| 50201 | 502 | 模型返回解析失败（含重试） |
| 50301 | 503 | 模型服务不可用（熔断中 / 维护模式） |
| 50401 | 504 | 模型调用超时 |
| 50001 | 500 | 未预期内部错误 |

## 项目结构

```
docs/PRD.md                   # 产品需求文档（唯一真相源）
ZCODE.md                      # ZCode 项目入口（含各轮沉淀的开发红线）
docs/第N轮全量审查与升级提示词.md  # 第 3-8 轮审查记录与任务书（历史存档）
prompts/pet-analysis.md       # 运行时系统提示词
src/app/api/analyze/route.ts  # 核心分析接口（限流→排水→维护→准入→校验→缓存→模型，55s 整体预算从请求入口贯穿全程）
src/app/api/health/route.ts   # liveness 探活（永远 200）
src/app/api/ready/route.ts    # readiness 探活（业务停摆 503；Docker/LB 探这个）
src/app/api/metrics/route.ts  # Prometheus 指标暴露（ADMIN_TOKEN 鉴权）
src/app/api/admin/stats/route.ts # 管理统计（Bearer Token）
src/app/{page,result,privacy} # 首页 / 结果页 / 隐私政策
src/lib/model.ts              # 分析编排（重试/故障转移/供应商冷却/EWMA 超时）
src/lib/model/provider.ts     # VisionModelProvider 抽象 + OpenAI 兼容实现
src/lib/model/circuit.ts      # 熔断器（半开多探测渐进恢复）
src/lib/cache.ts              # 内容寻址缓存 + single-flight 同图合并
src/lib/concurrency.ts        # 并发准入（ZSET 租约 + AIMD + 排队）
src/lib/ratelimit.ts          # 限流（Redis/内存双实现，加权滑动窗口）
src/lib/stats.ts              # 用量统计 + 成本护栏（fail-closed）
src/lib/result-storage.ts     # 结果 sessionStorage 传递（形状守卫 + 写路径回退）
src/lib/metrics.ts            # 指标注册表与 Prometheus 渲染
src/lib/{env,errors,types}.ts # 环境解析 / 错误契约 / 类型
src/lib/{admin,redis,lifecycle,prompt,logger,image,schema,client-image}.ts # 其余基础设施
tests/                        # vitest：T1-T10 + 各轮回归 + structure-guards 结构守卫（13 条）
Dockerfile / nginx.conf.example / docker-compose.yml / .github/workflows/ci.yml
```

## 部署

```bash
docker compose up -d          # nginx(80) + app + redis；nginx 为唯一入口，回填可信 XFF
# nginx 配置即 nginx.conf.example（compose 已挂载）；client_max_body_size 14m 必配
# 优雅停机：app 服务 stop_grace_period=20s > DRAIN_TIMEOUT_MS(10s)，docker stop 时在途请求完整走完
```

> ⚠️ **生产部署必须经过 Nginx 或其他可信代理**，直连 3000 端口仅用于本地开发。
> Next.js Node Runtime 拿不到 socket 地址，无代理时所有用户会折叠成同一个 `unknown`
> 限流身份（全站共享 5 次/分钟，第 6 个请求起被拒）。若确实要匿名直连，必须设
> `EXPECT_TRUSTED_PROXY=false` 与 `UNKNOWN_IP_STRATEGY=permissive`（见 `.env.example`），
> 并接受单 IP 限流与管理端按 IP 封禁失效。

上线前逐项核对 `docs/RELEASE_CHECKLIST.md`。

## 免责声明

本工具基于照片提供健康与营养的初步参考，不构成兽医诊断或医疗建议；如宠物出现异常症状请及时就医。
