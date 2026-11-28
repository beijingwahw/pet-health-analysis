# 上线检查清单（PRD 21）

> 部署前逐项确认；✅ = 已由本仓库代码/配置证实，☐ = 部署时人工执行。

## 环境与密钥

- ☐ `.env` 生产配置就位，`ADMIN_TOKEN` 为随机 32+ 位（`openssl rand -hex 32`）
  - ✅ 代码侧：`src/lib/admin.ts` 对 < 32 位的 Token 写 error 告警；连续 5 次 401 封禁 IP 10 分钟已实现
  - ✅ `.gitignore` 已含 `.env` 与 `.env*.local`；`.env.example` 覆盖 PRD 14 章全部变量及第 2-8 轮新增项（带语义注释）
- ☐ 模型账号完成实名、配额确认、预热调用 ≥ 100 次
- ☐ 备用模型供应商的 Base URL/Key 已准备（未启用）
  - ✅ 代码侧：`src/lib/model/provider.ts` 抽象层，切换只改 `MODEL_BASE_URL` / `MODEL_API_KEY` / `MODEL_NAME` 三个变量

## 网关与部署

- ☐ Nginx `client_max_body_size 14m` 与 HTTPS 证书生效
  - ✅ `nginx.conf.example` 已显式配置（含 `proxy_read_timeout 60s`、隐藏版本号）
- ☐ 多层代理部署时确认 `TRUSTED_PROXY_HOPS` 与实际代理层数一致（设错会导致全部用户共享一个限流桶）
  - ✅ 代码侧：`src/lib/logger.ts` 按 `TRUSTED_PROXY_HOPS` 从 x-forwarded-for 右侧取值；
    `nginx.conf.example` 用 `$remote_addr` 覆盖 XFF 并注明 CDN 场景的调整方法
- ✅ Docker：多阶段构建、standalone 产物、非 root（node 用户）运行、HEALTHCHECK 探活（`Dockerfile`）
- ✅ `.dockerignore` 已排除 `.env`/`.env*.local`/`node_modules` 等敏感与冗余文件（`prompts`、`public` 保留）
- ✅ CI：lint + typecheck + vitest + 覆盖率阈值（全局 + 按文件，第 8 轮 R4 起 CI 强制门禁）+ Redis 集成测试 + npm audit(high+) → 镜像 → 手动审批部署（`.github/workflows/ci.yml`）
- ☐ 回滚方案演练：重新部署上一镜像 tag 可在 10 分钟内完成
- ☐ 演练 `GET /api/admin/stats?reset_cost_limit=1`（带正确 Token）能清除成本熔断并恢复服务；
  若响应含 `redisCleared=false` + `warning`，说明 Redis 写入失败，多实例下其他实例仍停摆（不可当作已恢复）
- ☐ 确认生产 Redis 的 `maxmemory-policy` 不是 `allkeys-*`（`redis-cli CONFIG GET maxmemory-policy`）：
  本实例存放成本护栏标志与用量统计，属不可丢失数据，allkeys-lru 会让攻击者用限流键
  静默挤掉护栏标志（`docker-compose.yml` 已用 noeviction）
- ☐ 演练 Redis 故障期间服务 fail-closed 停摆（50301）、恢复后自动放行：
  成本护栏在「配置了 Redis 但不可读」时视为已熔断，防止抖动期间继续放行付费调用
- ☐ 演练熔断 → 半开 → 探测遇解析失败 → 再次探测 → 成功恢复的完整链路
  （`tests/circuit.test.ts` 已有自动化断言，此处验证真实部署下的行为一致）
- ☐ 在无代理形态下启动（直连 3000，不带任何代理头发请求），确认日志出现
  `client ip unresolved` 的 error 告警（首次请求即暴露，限频每分钟 1 条）——
  出现该告警说明部署缺少可信代理，必须改用 Nginx 入口或显式设
  `EXPECT_TRUSTED_PROXY=false` + `UNKNOWN_IP_STRATEGY=permissive`
- ☐ 演练供应商故障转移（若已配置 `MODEL_FAILOVER_*`）：使主供应商失败（如换错 Key）→
  请求自动走备用（日志出现 `provider entering cooldown`，`/api/health` 的 `modelProviders=2`）→
  主恢复后冷却到期自动回切（日志 `provider recovered, cooldown cleared`）
- ☐ 演练优雅停机：`docker stop` 期间在途请求完整返回（无网络层截断报错），
  新请求收到 50301，排水期间 `/api/ready` 返回 503 且 reasons 含 `draining`
- ☐ 演练限流平滑性：同一 IP 在分钟边界前后连续请求，验证无整点 2 倍突发
  （加权滑动窗口：上一分钟打满后，新分钟只放行到加权阈值）
- ☐ 演练内容寻址缓存（第 5 轮 R1）：同一张照片连续提交两次，第二次响应头
  `X-Cache: HIT` 且日志 `cache:"hit"`、无模型调用记录；改用不同照片 → `X-Cache: MISS`；
  `/api/admin/stats` 的 `cacheHitRate` 随之上升
- ☐ 演练并发上限（第 5 轮 R2）：并发压测打到 `MAX_CONCURRENT_ANALYZE` → 超限请求
  收 50301（日志 reason=OVERLOAD + Retry-After: 2），压测停止后自动恢复；
  `/api/metrics` 的 `analyze_concurrency_in_flight` 与压测并发数一致
- ☐ 演练半开多探测恢复（第 5 轮 R3）：触发熔断 → 等 60s → 半开期并发请求，
  确认 3 个探测并发放行、全部成功才关闭；中途一次失败会立即重开
- ☐ 演练 Prometheus 抓取（第 5 轮 R4）：配置抓取 `/api/metrics`（Bearer Token），
  确认指标入库并可出 RED 看板；无 Token 抓取应得 401
- ☐ 演练前端取消联动（第 5 轮 R5）：分析进行中点「取消分析」→ 前端立即回待机态，
  服务端日志出现 aborted 中止（供应商调用被联动砍断，不再跑满 45s）
- ☐ （可选前沿开关）`JSON_REPAIR=true` 与 `MODEL_TIMEOUT_ADAPTIVE=true` 分别开启后
  观察一周：`parse_repaired_total` 增长与误修复率、`model_call_ewma_ms` 收敛水位，
  再决定是否常开

## 功能验证

- ☐ Smoke Test：真实猫照 1 张、狗照 1 张、模糊照 1 张（应走 `missing_info`）、非宠物照 1 张（应 `species=unknown`）
  - 脚本：`npm run smoke -- <图片路径>`（合成图已验证 200 + species=unknown 路径）
- ☐ 微信内置浏览器实测：能调起相机/相册并完成全流程
  - 若 `capture="environment"` 在微信内表现异常，删除该属性仅保留 `accept`（见 `UploadZone.tsx`）
- ☐ Lighthouse 移动端 Performance ≥ 85

## 监控告警

- ☐ 探活与告警通道验证通过（人为触发一次熔断看告警是否到达）
  - `/api/health` 每 60s 外部探活（UptimeRobot 类），非 200 或 `modelCircuit != closed`（**half 也告警**，
    半开卡死正是最隐蔽的停摆形态）或 `ready === false` 告警
  - ✅ 代码侧：`/api/ready`（readiness）在维护模式 / 成本熔断 / 标志不可读 / 熔断 open /
    半开卡死 / 停机排水六种情况下返回 503；LB 与 Docker HEALTHCHECK 已指向它（`Dockerfile` / `nginx.conf.example`）
  - ☐ `/api/ready` 返回 503 时告警（只看状态码的监控通道接这个端点）；
    reasons 含 `cost_flag_unreadable` 时排障方向是 **Redis 故障**而非日限额
  - 告警条件：5 分钟内错误率 > 20%、熔断开启、`cost_limited=true`、Redis down（`logEvent("error")` 已埋点）

## 合规

- ✅ `/privacy` 页面存在且承诺与实现一致（`src/app/privacy/page.tsx`）
  - ✅ 缓存留存上限已实测校验（第 6 轮 R3/F3）：假时钟 t=0 写入 → t=59min 跨实例写透 → t=61min 必 MISS（含跨实例写透路径，`tests/cache.test.ts` 可执行断言；条目携带绝对死线，写透不续期）
- ✅ 「不留存」承诺可被代码审查证实：全仓无对图片的 `writeFile` / `fs.write` / 对象存储调用；图片仅在请求内存 Buffer 中处理
- ✅ EXIF 剥离：前端上传前 canvas 重绘再编码（`src/lib/client-image.ts`），直通路径也强制重绘
- ✅ 日志规范：结构化 JSON、密钥脱敏（`sk-***`）、IP 仅前两段、无图片内容/完整 base64（`src/lib/logger.ts`）
- ✅ 安全响应头：nosniff / DENY / no-referrer / HSTS / CSP（`next.config.ts`）
- ✅ 全仓无硬编码密钥（密钥仅经环境变量注入）

## 已在开发环境自动验证过的项

- ✅ T1-T10 全部测试通过（`npm run test`，模型调用全 mock）
- ✅ 第 2 轮加固回归（37 用例）：multipart 通道（image/file 双字段名 + 伪造 MIME）、
  PNG/WebP 魔数（含 RIFF 非 WEBP 拒绝）、日限流与全局限流、XFF 伪造不可绕过、
  成本护栏 token 主判据、维护模式零成本失败不污染统计、熔断人工复位、
  接口整体超时 50401、/api/health PING 缓存（100 次调用 1 次 PING）
- ✅ Redis 路径集成测试（`REDIS_URL=... npm run test:redis`，db15 + FLUSHDB + 降级路径）
- ✅ 错误码 40001/40002/42901/50201/50301/50401/50001 均有实现与用户文案（PRD 8.1 逐字一致）
- ✅ 单 IP 1 分钟第 6 次请求 → 429 + `Retry-After`（线上与单测双重验证）
- ✅ 伪造 MIME（文本改后缀）被 40001 拦截（魔数校验，线上与单测双重验证）
- ✅ 连续 5 次模型超时后熔断开启，后续请求不发起真实调用直接 50301（T7 断言调用次数）
- ✅ 模型只返回核心 3 字段时 200，缺失字段不出现在响应 JSON 中（T8）
- ✅ `/api/health` 返回 `modelCircuit` 与 `redis` 字段；无 Token 访问 `/api/admin/stats` 返回 401
- ✅ 部分成功场景前端隐藏对应卡片（`ResultView.tsx` 空值兜底，不渲染 `undefined`）
- ✅ 压力测试（PRD 13.3 场景，生产构建 + mock 模型延迟 5s）：50 并发 × 60s，
  551 请求全部 2xx，0 错误 0 超时，p99 5.2s，RSS 增长 42MB（< 50MB 标准），压后 `/api/health` 200
  （复测脚本：`scripts/mock-model.mjs` + autocannon；执行于第 2 轮加固代码、记录在
  初始提交 `e72118d` 固化——第 3 轮 R0-R5 改动后需复跑）
- ✅ 极端过载稳定性：50 并发轰击无效载荷 17,424 次 / 15s（≈1160 QPS），0 崩溃、0 5xx，
  限流与魔数校验全程正常拒绝（同上，`e72118d` 时点）
- ☐ multipart 通道 + 大包体压测：autocannon 走 JSON 通道的历史压测未覆盖 multipart
  （前端唯一实际使用的通道）——需用接近 14MB 上限的 multipart 包体复测内存行为，
  并在通过后于本行记录 commit hash 与结果；复测时**开启并发上限（默认）与
  `CONCURRENCY_ADAPTIVE=true` 各跑一轮**（第 6 轮新增：准入控制与自适应并发是
  内存驻留防线的最后两道，压测须证明它们在 multipart 通道同样生效）
  （第 7 轮 R0 追加：**必须含无 Content-Length 的 chunked 形态各跑一轮**——带与
  不带该头的请求在传输层语义上不是同一类输入，应用层流式上限只对后者才是真防线）

## 第 6 轮新增演练项（发布前人工验证）

- ☐ **护栏写路径（F1）**：Redis 写失败（noeviction 写满形态）时触发成本护栏 →
  日志出现 `scope:"instance_only"` 与 `NOT persisted to redis` 限频告警、
  `/api/ready` 503 且 reasons 含 `cost_flag_unpersisted`、`/api/metrics` 输出
  `cost_flag_persisted 0`（单机可用 `redis-cli config set maxmemory 1` 模拟写满）
- ☐ **滚动更新（F4）**：`docker compose up -d --force-recreate` 重建 app，旧实例排水
  退出后新实例首个分析请求立即 200（不被幽灵租约拒绝），日志无
  `unreleased concurrency leases`（在途请求存在时重建最能暴露该缺陷）
- ☐ **缓存留存承诺（F3）**：同一张照片在两个实例（或清内存后）轮询提交 10 次，
  第 61 分钟后全部 MISS（X-Cache 头直判；留存不超 /privacy 承诺的 1 小时）
- ☐ **Tailwind 构建产物（F8）**：`npm run build` 后在 `.next/static/css/*.css` 中确认
  `text-sky-400` / `text-green-500` / `text-amber-400` / `text-red-500` 四个类均已生成
  （`grep -o 'text-sky-400' .next/static/css/*.css | sort -u`，缺失即 BCS 评分数字无色）
- ☐ **Prometheus 双形态（R4/R8a）**：抓取 `/api/metrics` 带与不带
  `Accept: application/openmetrics-text` 两种形态均入库无解析错误
  （`promtool check metrics` 或 Prometheus targets 页无 scrape error）
- ☐ **AIMD 自适应（R8）**：`CONCURRENCY_ADAPTIVE=true` 下压测使本机事件循环延迟升高 →
  `analyze_concurrency_limit` 收缩且 `node_event_loop_delay_p99_seconds` 同步上升；
  停止压测后上限缓慢回升至天花板（验证加性增）
- ☐ 结构守卫：CI 中 `tests/structure-guards.test.ts` 保持通过——新增模块/例外必须
  同步更新守卫白名单并写明理由（第 6 轮 R9）

## 第 7 轮新增演练项（发布前人工验证）

- ☐ **chunked 攻击面（F1/R0）**：直连形态（compose 方案 B，无 Nginx）发无
  Content-Length 的 20MB+ multipart → 40002 且容器 RSS 有界（不随包体线性放大）。
  方法：`node -e "fetch('http://127.0.0.1:3000/api/analyze',{method:'POST',headers:{'content-type':'multipart/form-data; boundary=x'},body:(await import('node:fs')).createReadStream('big.bin'),duplex:'half'}).then(r=>r.status).then(console.log)"`
  ——undici 对流式请求体强制 chunked 不发 Content-Length，正是实测打穿旧实现的形态
- ☐ **同图并发合并（R2）**：同一张照片并发 3 连发（可用 curl 并行或浏览器连点）→
  服务端日志仅 1 条 `cache:"miss"`、2 条 `cache:"coalesced"`，模型调用 1 次；
  跟随者响应头 `X-Cache: HIT`；`/api/metrics` 的 `cache_coalesced_total` 增量为 2
- ☐ **process 水位（R4）**：`/api/metrics` 抓取含 `process_resident_memory_bytes` /
  `nodejs_heap_size_used_bytes` / `process_start_time_seconds` 三行；容器限额的 80%
  告警规则已在 Prometheus 侧配置（PRD 15.4）

## 第 8 轮新增演练项（发布前人工验证）

- ☐ **慢速包体预算（F1/R0）**：直连形态（compose 方案 B）以 ~1 字节/秒的渗透流上传 →
  55s（`ROUTE_TIMEOUT_MS`）内收到 50401 且连接被取消，`analyze_concurrency_in_flight`
  随之归零——修复前该形态可无限期占用全部 12 个并发槽（全站 DoS）。方法：
  `node -e "const t=setInterval(()=>c.enqueue(new Uint8Array([0x7f])),1000);const c=new ReadableStream({start(c){c.enqueue(new Uint8Array([0x7f]))},pull(){}});fetch('http://127.0.0.1:3000/api/analyze',{method:'POST',headers:{'content-type':'application/json'},body:c,duplex:'half'}).then(r=>console.log(r.status))"`
  （简化形态；正式演练可用 `ROUTE_TIMEOUT_MS=5000` 缩短等待）
- ☐ **准入排队（R1）**：设 `CONCURRENCY_WAIT_MS=2500` 后并发压测打到
  `MAX_CONCURRENT_ANALYZE` → 短突发请求在 ~2.5s 内获得槽位返回 200 而非 50301；
  `/api/metrics` 的 `analyze_concurrency_queued_total{outcome="served"}` 增长；
  持续过载时 `outcome="rejected"` 增长且仍带 `Retry-After`
- ☐ **CI 覆盖率门禁（F4/R4）**：确认 `.github/workflows/ci.yml` 的
  "Test with coverage thresholds" 步骤在 PR 上执行——故意降低某文件覆盖率
  （如跳过 provider 真实 fetch 测试）应让 CI 变红；阈值清单见 `vitest.config.mts`
  （阈值红线即发布红线）

## 第 9 轮新增演练项（发布前人工验证）

- ☐ **响应体预算（F1/R0）**：把 `MODEL_BASE_URL` 指向一个返回大响应的本地端点
  （如 `node -e "require('http').createServer((q,s)=>{s.writeHead(200,{'content-type':'application/json'});s.end('x'.repeat(50*1024*1024))}).listen(9999)"`，
  配 `MODEL_BASE_URL=http://127.0.0.1:9999`）→ 一次分析请求快速失败 50301（server_error
  计入熔断），进程 RSS 无 50MB 级尖峰；连打 5 次后熔断开启（发超大响应的上游被判定不健康）
- ☐ **Redis 持久化（F2/R1）**：`docker compose up -d` 后人为触发成本熔断
  （压测打满 `DAILY_COST_LIMIT` 或 `redis-cli SET flag:cost_limited 1`）→
  `docker compose down && docker compose up -d` → `docker compose exec redis redis-cli GET flag:cost_limited`
  仍返回 "1"（AOF + named volume 生效）；同时抽查 `KEYS stat:analyze:*` 仍在。
  注意：`down -v` 会删数据卷，那是显式的全量重置操作
- ☐ **指纹抑制（F3/R2）**：`npm run build && npm start` 后
  `curl -sI http://localhost:3000/ | grep -i powered` 应无输出（基线曾输出
  `X-Powered-By: Next.js`）。已知限制：`x-nextjs-prerender` / `x-nextjs-stale-time`
  等框架内部头无配置开关，随预渲染页暴露——信息量低（无版本号），登记为接受的残余
- ☐ **鉴权热路径（F4/R3）**：`/api/metrics` 以正确 ADMIN_TOKEN 连续抓取时，
  Redis 侧无 `admin:authfail:*` 读流量（本地可用 `redis-cli MONITOR` 观察）；
  错误 Token 连打 5 次后第 6 次 403、同 IP 改用正确 Token 仍可访问（封禁只拦暴力破解者）
- ☐ **429 感知转移（R4，默认关）**：备用供应商配置齐备 + `PROVIDER_RATELIMIT_FAILOVER=true`，
  主供应商 mock 为 429（含 `Retry-After: 30` 头）→ 请求由备用成功服务（日志 attempts=2），
  `provider_cooldown_remaining_ms{provider="主"}` 显示 ~30s；此后 30s 内请求直达备用
  （主不再被调用）。不开启开关时 429 直接 50201、备用不参与（默认等价）

## 第 10 轮新增演练项（发布前人工验证）

- ☐ **对冲请求（R4，默认关）**：备用供应商配置齐备 + `MODEL_HEDGE_MS=1500`，主供应商
  mock 为「挂起 10s」（或网络层黑洞地址）→ 请求在 ~1.5s + 备用耗时内由备用成功返回
  （日志 attempts=2、model=备用名）；`X-Cache` 语义不变（缓存关闭时 MISS）；
  主恢复正常耗时后对冲不再发出（快路径零额外成本）。
  人工压测样例：慢主 + 快备对同一照片各压 100 请求，对比开关前后的 p99 与
  `model_attempts_total` 总量（成本口径：对冲调用是真实调用）
- ☐ **重试预算可观测（R5，默认关）**：`RETRY_MAX_CONCURRENT=6` 下将供应商 mock 为
  高失败率（如 503）并压测 → `/api/metrics` 的 `model_retries_capped_total` 随过载
  增长、被 cap 请求快速收到既有错误码（不再排队重试）；预算释放后（压测停止）
  新请求重试照常获得
- ☐ **停机窗口记账不丢（R2）**：压一单真实分析请求，在其响应返回后立即
  `docker stop`（触发排水）→ 重启后 `redis-cli HGET stat:analyze:{当日} total_ms`
  包含最后一单（修复前停机窗口内的 fire-and-forget 记账被 exit 截断）；
  若恰在停机前触发成本熔断，`GET flag:cost_limited` 也应为 "1"
- ☐ **结构守卫 19 对账**：`tests/structure-guards.test.ts` 全绿（守卫 17-19 对
  第 9 轮基线 c770685 三文件实证精确命中——链耗尽×1 / 裸 sleep×1 / 无 drain hook 注册×1）

## 第 11 轮新增演练项（发布前人工验证）

- ☐ **对冲×预算同开组合（R1，默认双关）**：`MODEL_HEDGE_MS=1500` +
  `RETRY_MAX_CONCURRENT=6` 同开，供应商 mock 为「主挂起 + 备偶发慢」并压测 →
  观察 `model_hedge_sent_total` / `model_hedge_won_total` /
  `model_hedges_capped_total` 三计数（被 cap 的请求仍由主调用正常服务——
  不加码≠放弃；预算占用随对冲落定即时释放）
- ☐ **排队准入上限可观测（R5，默认关）**：`CONCURRENCY_WAIT_MS=2500` +
  `CONCURRENCY_QUEUE_MAX=2`，压测超过并发上限 → 后到超顶请求立即 50301
  （不陪轮询），`analyze_concurrency_queue_overflow_total` 增长、
  `analyze_concurrency_queue_depth` 有界（≤2）
- ☐ **停机窗口缓存不丢（R2）**：压一单成功分析，响应返回后立即 `docker stop`
  → 重启后同图重传应 `X-Cache: HIT`（修复前该缓存写被 exit 截断，重传重烧一次
  模型调用）；同窗口内最后一单记账照旧不丢（第 10 轮 R2 演练项复验）
- ☐ **预算域起点（R3）**：配置 Redis 并模拟连接层黑洞（如 iptables DROP 已建连接）
  → 请求在 ROUTE_TIMEOUT_MS（55s）内返回 50401 而非无限滞留；
  `GET /api/ready` 自身的 Redis 读不受影响（fail-closed 语义不变）
- ☐ **结构守卫 20-23 对账**：`tests/structure-guards.test.ts` 全绿（守卫 20-23 对
  第 10 轮基线 497d6ef 三文件实证精确命中——时钟域×1 / 预算池×1 / 无 drain hook
  注册×1 / 顺序×1）

## 第 12 轮新增演练项（发布前人工验证）

- ☐ **对冲补救后的学费语义（R1）**：`MODEL_HEDGE_MS=1500` + 备用配置，主供应商 mock 为
  「立即 5xx / 慢超时」并连续提交 → 第一个请求 attempts=2（对冲补救成功），**第二个请求起
  attempts=1 直达备用**（日志 provider=备用名、主零调用；`provider_cooldown_remaining_ms{provider="主"}` >0）——
  修复前每个请求都双调用（冷却信号被补救路径吞掉）；主恢复后冷却到期自动回切
- ☐ **自适应对冲阈值（R4，默认关）**：`MODEL_HEDGE_MS=1500` + `MODEL_HEDGE_ADAPTIVE=true`，
  主供应商稳定耗时 ~2s 运行一段时间（EWMA 收敛）→ 观察对冲发出时刻 ≈ max(1500, EWMA×factor)
  （日志 attempts 增长节奏 / `model_hedge_sent_total` 相对请求的时点），快供应商不再每请求双调用
- ☐ **过载联动卸载（R5，默认关）**：`CONCURRENCY_ADAPTIVE=true` +
  `CONCURRENCY_QUEUE_SHED=true` + `CONCURRENCY_WAIT_MS=2500`，压测使事件循环延迟升高 →
  `analyze_concurrency_queue_shed_total` 增长、新到请求立即 50301+Retry-After（不陪轮询），
  `analyze_concurrency_queue_depth` 有界；停压后信号恢复、排队照常服务
- ☐ **公平准入（R6，默认关）**：`CONCURRENCY_QUEUE_FAIR=true` + 满载排队压测 →
  释放槽位后等待者按到达序服务（日志时间序）；`analyze_concurrency_queued_total{outcome="served"}`
  增长节奏与释放节奏一致（即时交接，不等轮询周期）
- ☐ **连接层黑洞中期形态（R2）**：配置 Redis，先正常放行若干请求后在限流读之后断连
  （如 iptables 对已建连接 DROP）→ 请求在 `ROUTE_TIMEOUT_MS`（55s）内返回 50401 而非无限滞留，
  `analyze_concurrency_in_flight` 随之归零；排队中预算到期的请求返回 50401（非 50301、无 Retry-After）
- ☐ **结构守卫 24-27 对账**：`tests/structure-guards.test.ts` 全绿（守卫 24-27 对
  第 11 轮基线 7701060 三文件实证精确命中——输家截尾×1 / 输家冷却×1 / 赛跑完备×1 /
  出口分类×1；另守卫 21 因第 12 轮 R4 的 effectiveHedgeMs 锚点在基线上触发，锚点演进已注释）

## 第 13 轮新增演练项（发布前人工验证）

- ☐ **对冲派生门域（R0，默认路径即生效）**：`MODEL_HEDGE_MS=1500` +
  `MODEL_HEDGE_ADAPTIVE=true`（注意 `MODEL_TIMEOUT_ADAPTIVE` 保持关），主供应商 mock
  慢超时数分钟 → `model_call_ewma_ms{provider="主"}` 仍随截尾样本抬升（修复前冻结低位，
  对冲派生消费失真样本、每请求双调用）
- ☐ **分布感知对冲阈值（R2，默认关）**：`MODEL_HEDGE_MS=300` + `MODEL_HEDGE_QUANTILE=0.95`，
  主供应商混合延迟运行一段时间（窗口攒样）→ 对冲发出时刻 ≈ max(300, 窗口 p95)
  （`model_call_hedge_quantile_ms{provider}` 直接读数），慢尾占比高时不再每请求双调用
- ☐ **跨实例公平准入（R3，默认关，需 FAIR+Redis）**：双实例同图压测（`CONCURRENCY_WAIT_MS=2500` +
  `CONCURRENCY_QUEUE_FAIR=true` + `CONCURRENCY_QUEUE_FAIR_CROSS=true`）→ 到达序与服务序一致
  （跨实例日志时间轴核对）；Redis 侧 `ZRANGE cc:fair:order 0 -1 WITHSCORES` 无僵尸票据残留
  （退出后 ≤1s 清空）
- ☐ **AIMD 恢复记忆（R4，默认 1=现状）**：`CONCURRENCY_ADAPTIVE=true` +
  `CONCURRENCY_ADAPTIVE_RECOVERY_SAMPLES=3`，压测触发乘性减后停压 → `analyze_concurrency_limit`
  在连续 3 个平稳采样周期内保持不动、之后才逐周期 +1（不再锯齿振荡）
- ☐ **冷却退避（R5，默认关）**：`PROVIDER_COOLDOWN_BACKOFF=true` + 主供应商 mock 持续 5xx →
  `provider_cooldown_remaining_ms{provider="主"}` 呈 60s→120s→240s…阶梯（日志 `strikes` 字段递增）；
  主恢复一次成功后再失败回到 60s；429 场景（Retry-After 存在）冷却恒等于上游值不被放大
- ☐ **结构守卫 28-31 对账**：`tests/structure-guards.test.ts` 全绿（守卫 28-31 对
  第 12 轮基线 1d11121 两文件实证：守卫 28/29 缺陷直命中——样本采集门域/观测落点；
  守卫 30/31 因第 13 轮特性锚点在基线上缺席触发（锚点演进注释，与第 12 轮守卫 21 先例同款），
  守卫 1-27 在基线上仍全过）

## 第 14 轮新增演练项（发布前人工验证）

- ☐ **双败处置（R0/R1，默认路径即生效）**：`MODEL_HEDGE_MS=1500`，双供应商同时 mock
  故障（对冲发出后双败）→ 请求落败后 `provider_cooldown_remaining_ms` 两家都在冷却名单
  （修复前仅先落者）；主备各只被调 1 次（attempt 2 链即刻耗尽，日志无第二次主调用）
- ☐ **延迟直方图合并（R2，默认关，需 QUANTILE 同开）**：双实例 + Redis，
  `MODEL_HEDGE_QUANTILE=0.95` + `MODEL_HEDGE_QUANTILE_CROSS=true`，实例 A 压测攒窗口后
  停止 → 实例 B（零本地流量）~2s 后 `model_call_hedge_quantile_ms` 反映合并分位
  （Redis 侧 `LLEN model:latency:hist:{provider}` ≤256）；断 Redis 数分钟 →
  `model_latency_hist_sync_total{outcome="fail"}` 递增、恢复后自动续传（本地派生不中断）
- ☐ **对冲目标资格（R3，默认关）**：`MODEL_HEDGE_TARGET_SELECTIVE=true` + 备用 mock 慢于
  派生阈值 → `model_hedge_target_skipped_total` 递增、`model_hedge_sent_total` 不增、
  attempts=1（主独走）；备用提速后自动恢复发射
- ☐ **跨实例队列上界（R4，默认 0=关）**：双实例同图压测（FAIR+CROSS 开 +
  `CONCURRENCY_QUEUE_CROSS_MAX=4`）→ Redis 侧 `ZCARD cc:fair:order` 稳定 ≤4，
  超限到达 `analyze_concurrency_queue_cross_overflow_total` 递增（零等待拒绝）；
  过载窗口（ADAPTIVE 开）内上界收到 2
- ☐ **强梯度恢复（R5，默认 0=关）**：`CONCURRENCY_ADAPTIVE=true` +
  `CONCURRENCY_ADAPTIVE_RECOVERY_STRONG_SAMPLES=2`，压测触发乘性减后完全停压 →
  `analyze_concurrency_limit` 贴基线期每采样 +2（快爬）、弱平稳期回 +1
- ☐ **结构守卫 32-35 对账**：`tests/structure-guards.test.ts` 全绿（守卫 32-35 对
  第 13 轮基线 1cebc42 两文件实证：守卫 32 缺陷直命中——双双失败完备处置；
  守卫 33/34/35 因第 14 轮特性锚点在基线上缺席触发（锚点演进注释，与第 12/13 轮先例同款），
  守卫 1-31 在基线上仍全过）

## 第 15 轮新增演练项（发布前人工验证）

- ☐ **陈旧淹没（R0，CROSS 开启时生效）**：实例 A 压测攒窗口后停流 40 分钟（共享样本变陈旧）→
  实例 B 持续新鲜流量 → B 的 `model_call_hedge_quantile_ms` 反映新鲜水位（修复前被陈旧慢尾主导）；
  `LRANGE model:latency:hist:{provider}` 元素形如 `ts:value`
- ☐ **弃批幂等（R1）**：Redis 周期性抖动（或临时断连）→ `model_latency_hist_sync_total{outcome="fail"}`
  递增、恢复后共享列表无重复批（同值样本不双权）
- ☐ **胜负反馈（R2，默认关）**：`MODEL_HEDGE_TARGET_SELECTIVE=true` + `MODEL_HEDGE_TARGET_WINRATE_SAMPLES=2`，
  备用 mock 连输两场 → `model_hedge_target_skipped_total` 递增、`model_hedge_sent_total` 停增；
  60s 后自动重探一次（日志无永久饿死）
- ☐ **分层让位（R3）**：双实例同图压测（FAIR+CROSS+CROSS_MAX=4）触发过载窗口 →
  Redis 侧 `ZCARD cc:fair:order` 压回到减半上限（2）以内（在队超限票据让位），
  `analyze_concurrency_queue_cross_yield_total` 递增；**并验证公平序真实生效**（双实例到达序=服务序
  ——ACQUIRE 参数错位修复后公平分支首次在生产可达）
- ☐ **内存信号（R4，默认 0=关）**：`CONCURRENCY_ADAPTIVE_MEMORY_MAX_MB` 设为略高于常态 RSS →
  人工加压（大图批量）使 RSS 越界 → `analyze_concurrency_limit` 收缩（`node_event_loop_delay_p99_seconds`
  仍平稳）；回落 ×0.9 以下后恢复加性增（迟滞带内不抖动）
- ☐ **结构守卫 36-39 对账**：`tests/structure-guards.test.ts` 全绿（对第 14 轮基线 4cdfaee 实证：
  守卫 36/37 缺陷直命中、38/39 特性锚点缺席、31/35 锚点演进触发（第 12/13/14 轮先例同款），
  守卫 1-30、32-34 基线仍全过）

## 第 16 轮新增演练项（发布前人工验证）

- ☐ **半开在途约束（R0，默认关）**：`MODEL_HEDGE_TARGET_WINRATE_SAMPLES=2` + 备用 mock 连输两场挂起 →
  到期时刻并发压测一小波 → `model_hedge_sent_total` 仅 +1（单路探测）、
  `model_hedge_target_skipped_total` 随并发数递增
- ☐ **EWMA 契约（R1）**：`curl -H "Accept: ..." /api/metrics | grep model_call_ewma_ms` 的 HELP
  含「截尾」「右删失」——运维解读口径与采集一致
- ☐ **实例配额（R2）**：实例 A 突发压测（>300 样本）+ 实例 B 稳态 → B 的
  `model_call_hedge_quantile_ms` 不被 A 的突发观淹没；`LRANGE model:latency:hist:{provider}`
  元素形如 `ts:instance:value`、列表长度 ≤1024（4× 窗口）
- ☐ **跨实例挂起（R3）**：双实例 + Redis，实例 A 判定连输挂起 → `EXISTS hedge:suppress:{provider}`
  为 1 → 实例 B（本地仅一负）下一场不发射（skipped 递增）；A 侧探测赢后键自动消失
- ☐ **预算让位（R4）**：过载窗口内 `ZRANGE cc:fair:order 0 -1 WITHSCORES` 观察 member 前缀
  临近过期的非队首票据提前消失、`analyze_concurrency_queue_cross_yield_total` 递增
- ☐ **GC 信号（R5，默认 0=关）**：`CONCURRENCY_ADAPTIVE_GC_PERCENT=15` + 人工构造 GC 压力
  （大对象分配循环）→ `node_gc_pause_percent` 抬升、`analyze_concurrency_limit` 收缩
  （事件循环与 RSS 平稳）；压力解除后迟滞带回稳
- ☐ **结构守卫 40-43 对账**：`tests/structure-guards.test.ts` 全绿（对第 15 轮基线 c1f6572 实证：
  守卫 40/41 缺陷直命中、42/43 特性锚点缺席、36 锚点演进，守卫 1-35、37-39 基线仍全过）

## 第 17 轮新增演练项（发布前人工验证）

- ☐ **冲刷登记（R0，默认关）**：停机窗口内判定挂起 → SIGTERM 排水后 Redis 侧
  `EXISTS hedge:suppress:{provider}` 应为 1（截断=其他实例 60s 无保护）
- ☐ **条件 DEL（R1）**：健康目标连胜数场 → `redis-cli MONITOR` 无对 hedge:suppress:* 的
  DEL 流（零空写）；挂起后胜利恰 1 次 DEL
- ☐ **成员分母（R2）**：实例 A 短暂压测后退出 → `ZCARD model:latency:members` 在 10min
  活跃窗后回落；稳态实例的 `model_call_hedge_quantile_ms` 不因 A 的瞬时桶数跳变
- ☐ **胜负聚合（R3）**：双实例对同一备用各自 1 负 → `HGETALL hedge:winrate:{provider}`
  含两个实例的 l field → 下一场双双不发射（fleet 2≥N=2）
- ☐ **解析让位（R4）**：过载窗口观察 `ZRANGE cc:fair:order 0 -1`——rank 靠后且预算将尽
  的票据先消失（rank 1 余 300ms 照常等到授予）
- ☐ **融合分级（R5）**：压深（RSS 1.8× 或 p99 3×）→ `analyze_concurrency_fusion_score`
  ≥1.5/2.0、`analyze_concurrency_limit` ×0.5 一档；常度过载仍 ×0.7（既有轨迹不变）
- ☐ **结构守卫 44-47 对账**：`tests/structure-guards.test.ts` 全绿（对第 16 轮基线 a6d98a9
  实证：守卫 44/45 缺陷直命中、46/47 锚点缺席、36/42/43 锚点演进，守卫 1-35、37-41 基线仍全过）

## 第 18 轮新增演练项（发布前人工验证）

- ☐ **原子发布（R0）**：`redis-cli MONITOR` 观察增量发布为单条 EVAL（含 HINCRBY/HSET/EXPIRE）——
  不见分离的 hincrby/expire 命令对
- ☐ **遗忘窗（R1）**：目标早期赢一场后停流 1h+ → `HGETALL hedge:winrate:{provider}` 的
  旧三元组被读回清理；此后连输可再次挂起（不再终身免疫）
- ☐ **心跳解耦（R2）**：实例全缓存命中（零模型调用）持续 15 分钟 →
  `ZSCORE model:latency:members <instance>` 仍在（活跃注册不失）
- ☐ **公平可观测（R3）**：双实例压测排队 → `analyze_concurrency_fair_depth` 反映全局在等数
  （含他实例）；`analyze_concurrency_fair_head_remaining_ms` 持续贴近 0 = 队首滞留告警
  （查容量恢复/轮询兜底）
- ☐ **分级迟滞（R4）**：压深至 1.8×（fusion_score ≥1.5 → ×0.5 一档）后回落 1.4×——
  `analyze_concurrency_limit` 的收缩斜率维持 ×0.5（迟滞带内不回 ×0.7）
- ☐ **结构守卫 48-51 对账**：`tests/structure-guards.test.ts` 全绿（对第 17 轮基线 de23a50
  实证：四守卫全部命中——48/49 缺陷直命中、50/51 锚点缺席，守卫 1-47 基线仍全过）

## 第 19 轮新增演练项（发布前人工验证）

- ☐ **读前清扫（R0）**：人为残留一张过期票据（ZRANGE 首位前缀 < now）→ 下一次
  /api/metrics 抓取后该票据消失（读路径清扫落地）、head_remaining 不为 0（无假滞留）
- ☐ **心跳原子（R1）**：`redis-cli MONITOR` 观察心跳为单条 EVAL（含 ZADD+PEXPIRE）——
  不见分离命令对
- ☐ **遗忘窗 N（R2）**：MODEL_HEDGE_TARGET_WINRATE_SAMPLES=8 下低流量目标（<4 场/2h）
  → 早期败绩仍在册（证据攒够才判）；=1 下 31min 前的胜迹被遗忘（可再挂起）
- ☐ **滞留处置（R3）**：压测排队后人为停容量恢复 → 日志出现 "fair queue head stalling"
  warn（60s 限频）；fusion_dominant 在压维时切换（内存压 → memory）
- ☐ **fleet 规模（R4）**：扩缩实例后 `analyze_latency_hist_members` 跟随变化；
  实例掉线 10min 后回落
- ☐ **结构守卫 52-55 对账**：`tests/structure-guards.test.ts` 全绿（对第 18 轮基线
  052f004 实证：7 命中——52/53 缺陷直命中、54/55 锚点缺席、48/49/50 锚点演进，
  守卫 1-47、51 基线仍全过）

## 第 20 轮新增演练项（发布前人工验证）

- ☐ **失败域分离（R0）**：人为把 Redis 置只读（redis-cli CONFIG SET replica-read-only
  或降权账号）→ fair 双 gauge 仍报 unswept 值（非 0）——维护失败不拖瞎观测
- ☐ **诊断自驱（R1）**：停 Prometheus 抓取（或改抓取间隔 >5min）+ 构造滞留 →
  日志仍出现 stalling warn（10s 自驱周期）
- ☐ **streak 升格（R2）**：持续滞留 30s+ → 日志升格 error 且带 streak 字段；
  `analyze_concurrency_fair_stall_streak` ≥3（缓解后归零）
- ☐ **场次遗忘（R3）**：目标活跃 2h+ 后 `HKEYS hedge:winrate:{provider}`——旧 15min
  桶 field 已被清理（持续活跃实例的早期败迹出窗）
- ☐ **多维归属 + 下限（R4）**：同时压内存与 GC → fusion_overloaded 两样本；
  大 fleet（>32 实例）下 `model_call_hedge_quantile_ms` 不因稀释失真（单桶 ≥8 条）
- ☐ **结构守卫 56-59 对账**：`tests/structure-guards.test.ts` 全绿（对第 19 轮基线
  63c5fd2 实证：4 命中——56/57 缺陷直命中、58/59 锚点缺席，守卫 1-55 基线全过——
  本轮零锚点演进）

## 第 21 轮新增演练项（发布前人工验证）

- ☐ **空态清零（R0）**：滞留数拍后释放全部槽位（队列排空）→
  `analyze_concurrency_fair_stall_streak` 立即归零（修复前排空后仍报旧值）
- ☐ **启动自持（R1）**：停 Prometheus 抓取 + 发起 CROSS 排队请求 →
  10s 后日志出现 stalling（业务路径拉起——不依赖 scrape）
- ☐ **联合归因（R2）**：滞留期间压内存/GC → stalling 日志带
  fusionScore 与 overloadedDims（一跳归因）
- ☐ **阈值变量化（R3）**：FAIR_STALL_ERROR_THRESHOLD=2 → 第 2 拍即 error；
  `analyze_winrate_fields` 稳定不增长（清理健康）
- ☐ **动态下限（R4）**：MODEL_HEDGE_TARGET_WINRATE_SAMPLES=8 + 大 fleet →
  单桶观测 ≥16 条（分位数不因稀释失真）
- ☐ **结构守卫 60-63 对账**：`tests/structure-guards.test.ts` 全绿（对第 20 轮基线
  b2fee19 实证：5 命中——60/61/62 缺陷直命中、63 锚点缺席、59 动态下限锚演进，
  守卫 1-58 基线仍全过）

## 第 22 轮新增演练项（发布前人工验证）

- ☐ **归因在场性（R0）**：CROSS 开 + CONCURRENCY_ADAPTIVE 不开 → 滞留日志带
  fusionSignal=unavailable（非 fusionScore:0——缺席不冒充阴性）；开 ADAPTIVE 首个
  采样周期后归因字段在册；fusion_score gauge 在采样前无样本行
- ☐ **空值域（R1）**：空闲期（队列排空）抓取 metrics →
  `analyze_concurrency_fair_head_remaining_ms` 无样本行（HELP 在册）——
  按「贴近 0=滞留告警」指引写的告警规则不再空放
- ☐ **处置建议与外送（R2）**：滞留升格 error → 日志带 remediation（越界维在场时指向
  本机、平稳时指向共享存储）；DIAG_WEBHOOK_URL 配置后 error 行 POST 到达 webhook
  （payload 含 streak/remediation），慢端点时 analyze_diag_webhook_total{outcome="dropped"}
  增长且诊断日志不受阻
- ☐ **fleet 视图（R3）**：MODEL_HEDGE_TARGET_WINRATE_SAMPLES>0 + 跨实例运行 →
  `model_hedge_fleet_outcomes{provider,outcome}` 与挂起判定同步可见（判定的输入）
- ☐ **尾形下限（R4）**：重尾供应商（尾比 ≥4）大 fleet 下单桶观测 ×2（16 条 @N=1）——
  重尾分布的分位数分辨率不被稀释
- ☐ **结构守卫 64-67 对账**：`tests/structure-guards.test.ts` 全绿（对第 21 轮基线
  6f13a36 实证：6 命中——64/65 缺陷直命中、66/67 锚点缺席×3、59 尾形锚演进
  【第十四次】，守卫 1-58+60-63 基线仍全过）

## 第 23 轮新增演练项（发布前人工验证）

- ☐ **缓解事件（R0）**：滞留升格 error 后排空队列 → info 日志 "stall resolved"
  携带 peakStreak/escalatedForMs（修复前排空后静默——被 page 者靠超时猜恢复）
- ☐ **通道失败告警（R1）**：DIAG_WEBHOOK_URL 配一个不可达端点 → 触发一次 error →
  日志出现 "webhook delivery failing" 携带 consecutiveFails 与 lastSuccessAt=0
  （修复前零日志——typo 只能靠画计数器图发现）
- ☐ **回执与分级（R2）**：webhook 收到的 resolved 载荷含 peakStreak/escalatedForMs/
  remediation；DIAG_WEBHOOK_LEVEL=warn 时 warn 级滞留也送达（level=warn）
- ☐ **漂移病征（R3）**：低流量目标连续三同步轮 losses 增长（零胜）→ warn
  "fleet losses drifting"（挂起水位之前——N 大时提前数轮出声）
- ☐ **档位共享（R4）**：实例 A 触发重尾档 → model:heavytail:{provider} 落键 →
  实例 B（本地轻尾）同轮下限 ×2（fleet 派生一致性）；A 退档后键被 DEL
- ☐ **结构守卫 68-71 对账**：`tests/structure-guards.test.ts` 全绿（对第 22 轮基线
  bbb6251 实证：4 命中——68/69 缺陷直命中、70/71 锚点缺席，守卫 1-67 基线全过）

## 第 24 轮新增演练项（发布前人工验证）

- ☐ **episodeId 配对（R0）**：webhook 收到的 escalated 与 resolved 载荷 episodeId
  相同；同一发作的 60s 重复升格 id 不变；两次发作 id 不同（订阅端可按 id 聚合）
- ☐ **warn 档缓解（R1）**：DIAG_WEBHOOK_LEVEL=warn → warn 档发作（未到 error 阈值）
  送达 escalated 后也送达 resolved；warn 档缓解无 info 日志（日志通道门独立）
- ☐ **关联统计（R2）**：`analyze_stall_resolution_total{remediation}` 按缓解时
  建议方向分布计数——哪类归因形态的滞留最常缓解（关联不是因果）
- ☐ **漂移分级（R3）**：低流量目标连输漂移第 3 轮 warn、第 6 轮 error（持续恶化
  分音量——短暂抖动不惊动值班通道）
- ☐ **档位可观测（R4）**：`analyze_hedge_heavytail{provider,origin}` 与下限 ×2
  同步生效；origin=remote 说明本实例在消费他实例结论（共享机制的实际运转）
- ☐ **结构守卫 72-75 对账**：`tests/structure-guards.test.ts` 全绿（对第 23 轮基线
  a3c3293 实证：4 命中——72/73 缺陷直命中、74/75 锚点缺席，守卫 1-71 基线全过）

## 第 25 轮新增演练项（发布前人工验证）

- ☐ **实例前缀（R0）**：多实例部署下两个实例各自触发的 episodeId 前缀不同——
  订阅端按前缀聚合到生产实例（同实例前缀稳定、跨实例前缀互异）
- ☐ **发布失败告警（R1）**：Redis 只读副本期间触发重尾档翻转 → 日志出现
  heavytail publish failed 警告（provider 与 enter/exit 方向）；本地档 ×2 不受影响
- ☐ **塌方提前升格（R2）**：低流量目标连输骤增（3 轮 ≥3×）→ 第 3 轮即 error
  （不必等第 6 轮）；缓慢爬行（<3×）保持 warn
- ☐ **发布健康时序（R3）**：`model_heavytail_publish_total{outcome}` 三值域——
  PromQL rate 可算失败占比（持续 failed = R1 告警的趋势佐证）
- ☐ **平息率（R4）**：`rate(analyze_stall_resolution_total[15m]) /
  rate(analyze_stall_escalation_total[15m])` per 方向——低平息率方向 =
  重复报警不缓解的结构性问题
- ☐ **结构守卫 76-79 对账**：`tests/structure-guards.test.ts` 全绿（对第 24 轮基线
  3c2531b 实证：4 命中——76/77 缺陷直命中、78/79 锚点缺席，守卫 1-75 基线全过）

## 已知环境限制

- 本机 npm 镜像源未实现 audit 接口（`NOT_IMPLEMENTED /-/npm/v1/security/*`），
  `npm audit --audit-level=high` 需在 CI（GitHub Actions 官方源）执行
- `.env.example` 现含 64 个环境变量（PRD 14 章原文 15 项 + 第 2-25 轮各特性新增，
  第 25 轮 +0（连续第三轮零新变量——全部常量派生）；第 23-24 轮各 +1；第 17-20 轮连续四轮 +0
  （全部复用既有开关与常量派生——尺子的自我应用）；
  每项均带语义注释与默认值，分组与 PRD 14 章一致——以文件本身为准，勿在文档里维护易漂移的逐项清单）

