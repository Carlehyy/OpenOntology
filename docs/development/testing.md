# 测试与验收

测试采用“业务域 × 测试层级”组织。迁移期仍有部分旧目录，新增测试应遵循
目标层级。

## 用例的新增与删减

新增前先查找同一规则的现有用例，说明新用例能捕获哪种尚未覆盖的故障。
共享规则的输入矩阵和边界由直接测试该规则的套件维护；调用方用代表场景验证
独有的接线、错误转换、序列化或交互，不重复穷举。缺的是同一规则的输入边界，
优先补到规则所在套件。不同实现、方言、权限、持久化和真实交互的独立证据不能
由纯逻辑用例替代。

删除用例或参数项时，在 PR 中指出哪条保留断言仍会因原来的故障而失败，并记录
变更前后实际收集或运行的用例数，区分删除、移动和改名。不靠合并计数、跳过或
排除用例实现减量；仍按既有门禁验收。

## 后端

```bash
cd backend
uv sync --frozen --group dev
uv run pytest -q --disable-warnings --ignore tests/v2/perf
uv run pytest -q --disable-warnings tests/v2/perf
```

性能测试当前是信息性门禁；涉及性能路径时必须解释阈值和结果。新增或删除测试
后，需要全量执行一次 `uv run pytest -q --disable-warnings --ignore tests/v2/perf
--store-durations --clean-durations`，提交更新后的 `.test_durations`，保证 CI
分片时长表覆盖全部收集项。

### 本体查询与动作的 PostgreSQL 验收

SQLite 合同测试不能证明 PostgreSQL 的 JSON 表达式、事务快照、锁与并发唯一
约束可用。以下脚本只在显式开启的隔离数据库上运行，各自创建随机命名的临时
schema，并在退出时清理自己的数据；不得指向生产数据库：

```bash
cd backend
export ENVIRONMENT=test
export OPENONTOLOGY_ONTOLOGY_ASSISTANT_E2E=1
export DATABASE_URL=postgresql://ontoprompt:ontoprompt@127.0.0.1:25432/ontoprompt
uv run python scripts/ontology_assistant_postgres_e2e.py \
  --report ../.artifacts/ontology-assistant/query-postgres.json
uv run python scripts/ontology_action_confirmation_postgres_e2e.py \
  --report ../.artifacts/ontology-assistant/action-postgres.json
```

查询验收覆盖发布结构、同本体和跨本体关联、派生字段、稳定分页、实际事务隔离
与普通数据库角色的资源预算，并记录 SQL 数、结果大小与耗时。动作验收覆盖
并发确认、单次领取和外部结果不确定时的持久保护。PR 和自动部署 CI 都执行
这两项，并将脱敏报告上传到 `ontology-assistant-postgres-<run_id>` artifact。
数据库迁移、前端真实后端旅程和外部连接器验收仍需分别执行，不能用这些脚本
替代完整门禁。

### 运营报告 PostgreSQL 与浏览器验收

运营报告的 SQL 由服务端执行。隔离 PostgreSQL 上运行以下命令，角色须有
`CREATEDB` 权限与有效的 `temp_file_limit` 预算；脚本只创建并清理自有 UUID
数据库，不修改传入库的表或数据：

```bash
cd backend
OPENONTOLOGY_OPERATIONS_REPORTS_E2E=1 ENVIRONMENT=test \
  DATABASE_URL=<隔离-PostgreSQL-URL> \
  uv run python scripts/operations_reports_postgres_e2e.py \
  --report ../.artifacts/operations-reports/query-postgres.json
```

该脚本验证三类单数据集来源、聚合值、作用域隔离、参数绑定、版本快照、资源
预算和连接池临时表清理；plan v1 计划用例在同一脚本内经真实路由与
`execute_report_queries`（从不 mock）覆盖：三类数据资产（structured/curated/
integrated）的计划预览（COUNT(DISTINCT)/SUM/GROUP BY、text/number/date 筛选、
date_trunc 时间桶与块上限 clamp）、纯文本预览、预览不落库、计划创建文章的
markdown 互斥与高级 Markdown 解耦、注入形态的字段/SQL/文本在执行前被拒、
plan-design 权限与未配置 LLM 错误，以及可报告数据集目录；PR 和自动部署 CI
均执行并上传脱敏报告。另在已启动的隔离 API 上运行
`operations_reports_stack.spec.ts`，验证实际登录、报告与文章编辑、SQL 试跑、
筛选后的表格值及 Hash 深链。沿用下文的隔离栈启动方式，通过
`PLAYWRIGHT_API_URL` 和 `VITE_API_PROXY_TARGET` 指向隔离 API。

运营报告 AI 计划的真实外部模型旅程在 external 套件
（`operations_reports_ai_external.spec.ts`）opt-in 执行：真实登录与 GUI、
确定性 CSV seed、后端默认 LLM 生成候选、未试跑前接受/创建禁用、候选预览真实
执行、接受后创建与保存草稿、plan_json/markdown 回读与真实 count 求和核验、
候选确认前不落库且 revision 不变。模型使用后端已配置的默认 LLM，不创建凭据，
不读取或输出任何模型 key/URL/原始响应：

```bash
cd frontend
PLAYWRIGHT_REPORT_AI_E2E=1 \
PLAYWRIGHT_API_URL=http://localhost:8000 \
npm run test:e2e:external -- operations_reports_ai_external
```

未设置 `PLAYWRIGHT_REPORT_AI_E2E=1` 时该 spec 明确 skip，常规门禁与 CI
不会调用真实模型。应先在隔离栈配置可用 LLM，再显式启用；启用后若没有可用
LLM，spec 按设计失败（后端 503 `report_ai_unavailable`），不得当作跳过或通过。
长超时（180 秒）只用于等待 AI 候选生成，模型轮次与预算由后端默认 LLM 配置
决定，验收记录只保留脱敏结论。

### AutoLoop 事务入站与派发恢复

通知、日程和派发测试纳入正式 pytest suite；SQLite 合同测试与真实 PostgreSQL、
NATS 证据分别记录。真实测试需由执行者预留独占资源，数据库与 NATS 只接受
loopback 端点。PostgreSQL URL 使用专用数据库且不携带 `search_path` 参数；
fixture 为每个测试创建随机 `al_it_<uuid>` schema，并在退出时只清理该 schema。
连接凭据从执行环境注入，不写入命令行、报告或版本库。

```bash
ENVIRONMENT=test \
AUTOLOOP_TEST_POSTGRES_URL=<已预留的隔离-PostgreSQL-URL> \
TEST_NATS_URL=nats://127.0.0.1:<已预留的非默认端口> \
AUTOLOOP_TEST_NATS_EXCLUSIVE=1 \
AUTOLOOP_TEST_RESOURCE_LEDGER=<绝对路径的-PG-资源账本.jsonl> \
AUTOLOOP_TEST_NATS_LEDGER=<绝对路径的-NATS-资源账本.jsonl> \
uv run --directory backend pytest -q --disable-warnings \
  tests/super_assistant/autoloop \
  tests/super_assistant/test_scheduled_tasks.py tests/notifications \
  tests/data_channel/test_pipeline_nats_executor.py \
  tests/data_channel/test_pipeline_task_dispatch.py tests/architecture
```

真实 NATS 测试使用生产契约 `PIPELINE_TASKS` stream 和对应 subject/durable，
因此必须独占一个初始无此 stream 的隔离实例。`AUTOLOOP_TEST_NATS_EXCLUSIVE=1`
声明执行者已获得该独占范围；遇到现存 stream 或未登记 consumer 时测试失败并
保留现场，不接管已有资源。测试逐项记录新建、重连和清理的精确名称，结束后
删除本次自有 consumer/stream、确认残留为空并关闭客户端及派发线程。需要把
资源记录归属到执行任务时，可注入 `AUTOLOOP_TEST_TASK_ID` 和
`AUTOLOOP_TEST_ATTEMPT_ID`；账本写入 `.artifacts/` 或 CI artifact。

故障场景覆盖 broker 已接收但发布确认丢失、同一 durable 重连重投、并发重复
投递，以及子进程在 PostgreSQL lease 提交后直接退出而未 ACK 的恢复。测试
核对原始事件、派发身份、broker sequence、过期 lease 与 stale token，不能
用“publish 返回成功”或 APScheduler job 无异常代替这些结果。尚未接入业务
规则路由时，工作保持可见的 `awaiting_business_router`，延迟 NAK；仅有已持久化
终态才走 ACK。该阶段证据不代表四类业务动作已执行。

未提供相应端点时，真实测试明确 skip；验收报告须单列这些 skip，不能作为
PostgreSQL/NATS 通过证据。新增测试后仍须执行本节开头的全量后端回归与
`--store-durations --clean-durations`，提交实测时长表。

## 本地配置中心

```bash
cd config
uv sync --frozen --group dev
uv run pytest -q
```

## 前端

```bash
cd frontend
npm ci
npm run test:unit
npm run check:feature-boundaries
npm run check:component-convergence
npm run check:color-tokens
npm run test:e2e:classification
npm run check:e2e-assertions
npm run lint
npm run build
npm run test:e2e:mocked
```

`test:unit` 使用 Node.js 22 内置 test runner 和原生 TypeScript strip-types，
覆盖无 DOM、无网络依赖的业务纯逻辑；新增纯函数必须优先放入
`frontend/src/test/unit/<domain>/`。浏览器测试采用显式 allowlist：

- `test:e2e:mocked`：完全离线 spec；配置会把后端地址指向不可达端口；
- `test:e2e:stack`：需要隔离 OpenOntology 后端的 spec；
- `test:e2e:external`：需要显式开关及真实 LLM/外部服务的 spec；
- `test:e2e:classification`：保证全部 spec 恰好属于一组。

Playwright 默认不会复用已有 Vite 服务，避免多个 worktree 共用 5173 时把旧
bundle 当成当前源码。并行运行时请为每个 worktree 指定独立端口，例如
`PLAYWRIGHT_PORT=5200 npm run test:e2e:mocked`；只有确认服务确实属于当前
worktree 时，才显式设置 `PLAYWRIGHT_REUSE_SERVER=1`。

各组收录数量以 `frontend/playwright.*.config.ts` 的 testMatch 为准，文档不
维护会随迭代腐烂的计数。

新增测试必须先分类。不能通过文件名含 `real`、grep 排除或“默认 skip”来假装
完成分类。`stack` 和 `external` 只在隔离环境执行；external 所需开关与秘密
由对应 spec 和运行手册明确提供。截图、trace、video 和 HTML 报告写入
`.artifacts/playwright/` 或 CI artifact。

### 像素尺寸断言规范

对 boundingBox 的宽高/坐标做「尺寸/位置不变」类断言时，禁止 `toBe/toEqual`
精确相等：dvh/rem 推导的分数像素在两次布局间存在浮点舍入差（CI Linux 实测
~2e-5px，先例 6596ffa7 的 590.390625 vs 590.3906478），精确相等会间歇性
误报。宽高统一使用 `src/test/e2e/support/geometry.ts` 的
`expectSameBoundingBox`，坐标用 `toBeCloseTo`（亚像素容差）；
`npm run check:e2e-assertions` 在本地与 CI 强制拦截违例写法。

### 隔离 E2E 栈（本地真实后端）

`stack` 套件的本地执行方式：`docker-compose.e2e.yml` 提供五个错端口的基础
服务（db/redis/nats/neo4j/minio，端口避开本机常用的 5432/6379/9000），
后端在宿主机以 `dev_server` 起在 8000，前端由 Playwright 的 webServer 自行
拉起并经 Vite 代理指向 8000。以下五服务栈不包含 n8n 与 Chromium CDP；开发
环境允许 n8n 暂不可达时启动 API，但 `/health/ready` 仍会返回失败。完整就绪
验收必须另外配置隔离的真实 n8n 和 CDP，不能把进程存活当成依赖就绪：

```bash
docker compose -f docker-compose.e2e.yml up -d --wait
cd backend && env \
  ENVIRONMENT=development \
  SECRET_KEY=e2e-secret-key-0123456789abcdef0123456789abcdef \
  FIRST_ADMIN_USER=admin FIRST_ADMIN_PASSWORD=admin123 \
  DATABASE_URL=postgresql://ontoprompt:ontoprompt@127.0.0.1:15432/ontoprompt \
  REDIS_URL=redis://:ontopromptredis123@127.0.0.1:16379/0 \
  NATS_URL=nats://127.0.0.1:14222 \
  NEO4J_URI=bolt://127.0.0.1:17687 NEO4J_USER=neo4j NEO4J_PASSWORD=ontoprompt123 \
  MINIO_ENDPOINT=127.0.0.1:19000 MINIO_ACCESS_KEY=minioadmin MINIO_SECRET_KEY=minioadmin \
  N8N_API_URL=http://127.0.0.1:5678 N8N_API_KEY=e2e-dummy-n8n-key \
  uv run python -m app.dev_server
cd ../frontend && npx playwright test --config=playwright.stack.config.ts src/test/e2e/<受影响spec>
```

用完清理：`pkill -f app.dev_server` 终止后端，
`docker compose -f docker-compose.e2e.yml down -v` 连卷销毁数据。首次在新库
上启动时 `dev_server` 会自动执行 `alembic upgrade head` 并 seed 管理员
（admin / 上述 FIRST_ADMIN_PASSWORD）。

隔离栈另有可选 Hindsight 记忆服务（同样错端口、profile 门控）：
`docker compose -f docker-compose.e2e.yml --profile hindsight up -d` 起
`hindsight`/`hindsight-db`，API 在 `127.0.0.1:18888`；宿主机 backend 以
`HINDSIGHT_BASE_URL=http://127.0.0.1:18888`、`HINDSIGHT_API_KEY=e2e-hindsight-api-key`、
`HINDSIGHT_SERVICE_TOKEN=e2e-hindsight-service-token` 接入。首启同样需要
HuggingFace egress 或预填 `hindsight_model_cache` 卷（见 setup.md 的
Hindsight 节）。

### Hindsight 记忆链路隔离验收

两个入口，都不触碰 backend/frontend/Compose 生产代码，产物只进
`.artifacts/hindsight-memory-acceptance/`：

- `scripts/ci/verify-hindsight-memory-stack.py`：真实 Hindsight/PG/NATS
  链路的协议与隔离验收。每轮自建 Compose 项目 `oo-hindsight-acc-<ts>`
  （pinned 镜像，宿主端口 15432/14222/18888 被占用即拒绝起跑，绝不复用
  或停止已存在的容器），信号/异常经精确 trap `down -v` 回收本项目全部
  容器与卷；Hindsight 嵌入模型以 external 卷挂接既有离线缓存
  `oo-hindsight-acceptance_hindsight_model_cache` 并强制 offline，不下载
  模型大件；只在本轮隔离 PG 中写入合成账号、来源和默认模型设置，Hindsight
  只删这两个账号的 bank，NATS 只删本轮 durable consumer。LLM 回调由确定性
  中文 stub（:8000，按消息内标记生成可区分 facts）承接。

  ```bash
  cd backend && uv run python ../scripts/ci/verify-hindsight-memory-stack.py --preflight  # 只验基础设施
  cd backend && uv run python ../scripts/ci/verify-hindsight-memory-stack.py              # 全量场景
  ```

  场景清单（exit 0=全过，1=有 FAIL）：显式速记短条目在未配置全局模型时
  仍完成索引（document 与 state=valid 有效单元非空、可召回——显式路径
  独立于模型）；owner-A 基线 retain/recall/forget 与完成重放幂等；A/B
  同时可写、各自召回、A 遗忘与同源重复入队围栏对 B 无影响；短文本精确
  保留编号（ACC-BADGE-2077）与时间（3月15日14:00）；自动来源抽取零事实
  可以正常处理完成，召回不应出现该来源的内容；显式来源必须有非空有效单元。
  从同一来源独立保存要保留的事实并验证新来源可召回，遗忘原来源后再次验证
  保留的事实仍能召回，待忘记的事实消失。重放迟到的 retain 请求，验证原文档
  不再出现。`--keep-stack` 仅调试用，用后必须手动 `down -v`。

  迁移在全新隔离库创建一条未选模型的默认记录，A/B 分别通过 `enabled=True`
  启用记忆。脚本先验证手动记住，再向默认记录配置合成提炼模型以验证自动链路。

- `scripts/ci/verify-hindsight-memory-quality.py`：43 个脱敏中文质量案例
  清单（任务续接/经验/事实时间演化/控制/隔离与边界），默认 `--list` 只做
  结构校验与脱敏 lint，无网络、无 backend import；`--json` 导出逐例输入、
  查询与人工评估锚点（含 A/B 并发隔离、短文本精度、抽空显式成功、
  好/坏同源按源遗忘、迟到 retain 不复活、重复入队幂等的新增 7 例）。

关键限制：本仓库无已批准的隔离真实模型工具/凭证，不读生产数据或任何
secrets；stack 脚本的 stub 只证明协议/隔离/幂等，不证明抽取效果。真实
模型效果验收须在隔离 staging 用批准凭证逐例执行 quality 清单并人工复核；
可先核查本地公共可用的真实模型，但不得下载模型大件（Hindsight 嵌入模型
一律走既有离线缓存卷）。

当前没有引入 Vitest/React Testing Library。需要 DOM 的组件行为继续进入
Playwright；这不是跳过纯逻辑单元测试的理由。

早期 `frontend/scripts/` 手工场景已在零消费者审计后删除。不要恢复截图驱动
或直接修改持久数据的一次性脚本；正式浏览器场景统一新增到
`frontend/src/test/e2e/`。

本体助手后台回合的隔离真实栈迁移验收使用
`backend/scripts/ontology_assistant_real_stack_e2e.sh`。`migrate-verify` 从
当前检出执行 `alembic heads` 动态解析唯一 head，不再硬编码 revision；fresh
数据库与 legacy baseline 都必须升级到该 head。启动容器前仍须按本文件资源
槽位规则取得批准，使用脚本自有的独立 Compose 项目与回环偏移端口，不停止或
接管其他项目的容器；启动 `backend-up` 后再用 `executor-up` 以同一套
fixture 环境变量启动 NATS executor，后台回合才会真正被消费；结束后依次
`executor-down`、`backend-down`、`stack-down`。脚本只透传显式提供的
`AGENT_RUN_*` 覆盖（生产默认仍在 limits.py）；例如用
`AGENT_RUN_LEASE_SECONDS=30`（registry 最小 30 秒）配合 kill executor 演练
45 秒 reconcile，不改变生产默认 600 秒。

#### 本体 MCP 与 pi 验收

`backend/scripts/ontology_mcp_real_stack_e2e.py` 面向已启动的隔离 API、真实
PostgreSQL 和本机 pi 1.3.x，不调用对话模型，也不启动或停止基础服务。脚本要求
API 和数据库均为回环地址，使用临时 `PI_CODING_AGENT_DIR`，不改用户的 pi
配置；创建两个合成账号和本体，经 draft → trial/impact → promote 正门发布
结构，再向隔离库插入绑定该发布版的合成实例。v2 发布前清除本次合成实例，
发布后重建数据；这项验收不覆盖正式映射的数据迁移。

```bash
cd backend
OPENONTOLOGY_ONTOLOGY_MCP_E2E=1 ENVIRONMENT=test \
  uv run python scripts/ontology_mcp_real_stack_e2e.py \
    --api-base http://127.0.0.1:18036 \
    --pg-dsn postgresql://ontoprompt:ontoprompt@127.0.0.1:25432/ontoprompt
```

先用 `pi mcp list --json` 检查真实连接与三工具清单，再以 pi 原生 MCP 客户端
检查结构、明细、聚合、多页、隐藏属性、跨本体拒绝、密码变更失效，以及 v1
更新为 v2 后旧查询/游标拒绝与重读恢复。工具业务错误必须检查 `isError` 和
错误码，不能把空数组当成正确查询结果。合成密码覆盖 `$`、开头 `!` 与 `%`
原值；完整 Unicode 凭据受 HTTP 头字符限制，不属于当前 pi 接入覆盖范围。

生产代理验收用同一命令将 `--api-base` 改为该隔离 Nginx 的回环地址，核对
Host 和认证请求头透传。报告与运行日志写入 `.artifacts/ontology-mcp/`，退出时
清理本次账号、本体、查询资源、临时 pi 配置和子进程。五服务 fixture 的
`/health/ready` 仍可能因 n8n、CDP 或 WeKnora 缺失返回 503，须如实记录，
不能将本项查询验收当作完整平台就绪验收。

页面验收使用 `frontend/src/test/e2e/agent_mcp_stack.spec.ts`，通过真实登录
检查入口、配置弹窗、剪贴板实际内容、聚焦全选手动兜底与层叠命中。后端和生产
Web 已在同一隔离栈运行时，设置 `PLAYWRIGHT_BASE_URL` 指向该 Web，并显式设置
`PLAYWRIGHT_REUSE_SERVER=1`、`PLAYWRIGHT_API_URL` 和
`PLAYWRIGHT_MCP_ONTOLOGY_ID`（该隔离栈中已发布的合成本体 ID）；凭据遵循共享
`stack-credentials` 配置。运行后按资源 ledger 精确关闭自有进程、容器和卷。

#### 本体助手复盘验收（真实远程源）

`backend/scripts/ontology_assistant_recap_e2e.py` 在已启动的隔离 API（默认
`http://127.0.0.1:18036`）与 NATS executor 上，经真实 HTTP 发布正门创建
47 属性合成本体，注册 DBX 集成资产与 remote mapping，完成
draft/trial/promote，再经 `/agent/chat/runs` 验收 describe、默认投影
32-of-47、日/周/月/季/年聚合排序、Top10、零结果 coverage、整窗 distinct
与 `window_distinct` 固定 30 分钟窗口。脚本必须显式设置：

```bash
export OPENONTOLOGY_RECAP_E2E=1 ENVIRONMENT=test
export OPENONTOLOGY_E2E_ADMIN_PASSWORD=admin123   # 隔离 fixture 管理员
cd backend
uv run python scripts/ontology_assistant_recap_e2e.py \
  --base-url http://127.0.0.1:18036 \
  --model-base-url http://127.0.0.1:18038/v1 \
  --keep-model-config
```

后端/executor 使用同一套 fixture 环境并额外提供
`INTEGRATED_DBX_URL=http://127.0.0.1:18039`、
`INTEGRATED_DBX_PASSWORD=recap-dbx-fixture`（commit 使用 pinned 默认值）。
脚本自管独立 `oo-recap-mysql-33317`（127.0.0.1:33317）、
`oo-recap-dbx-18039` 与 `oo-recap-fixture-net`，只复用带自身 ownership
label 的容器，绝不触碰其他 MySQL/DBX/compose 项目。模型 HTTP 边界使用
18038 回环夹具；可先单独运行
`uv run python scripts/ontology_assistant_recap_e2e.py --serve-model --port 18038`
并记录 PID，脚本会复用该进程；`--keep-model-config` 保留模型配置供浏览器
复验。报告写 `.artifacts/ontology-assistant-recap/report.json`，包含
`ontologyId/releaseId/conversationIds` 与前端 Hash 深链
（`#/agent?ontology_id=…&conversation_id=…`）。结束按报告 cleanup 命令删除
自有 DBX/MySQL 容器、网络和模型 stub PID；合成本体与会话留在隔离后端数据库，
由操作者统一清理。

### 双源集成数据集：隔离环境与容量验收

双源容量验收使用独立的 [Compose](../../docker-compose.integrated-e2e.yml) 与
[环境脚本](../../scripts/e2e/integrated_stack.py)，不复用其他 worktree 的数据库、
端口、容器或个人配置。环境脚本只使用本地镜像，显式禁用 Compose dotenv；
镜像缺失直接失败，不会隐式拉取或降级成 SQLite/mock。所有发布端口仅绑定
`127.0.0.1`，默认项目为 `oo-integrated-20261024`：

| 服务 | 端口 | smoke 内存上限 |
|---|---|---|
| 元数据库 PostgreSQL | 45432 | 512MiB |
| 源 PostgreSQL | 45433 | 384MiB |
| 源 MySQL | 43306 | 512MiB |
| Redis / NATS | 46379 / 44222、48222 | 各 96MiB |
| Neo4j HTTP / Bolt | 47474 / 47687 | 1280MiB |
| MinIO API / Console | 49000 / 49001 | 256MiB |

API/Web 约定使用 48004/45173；n8n/CDP 若另行启用使用 45678/49222。
Compose 不包含 API、Web、n8n 或 CDP；基础服务健康不等于完整 readiness。
`/health/ready` 缺依赖或返回 503 时必须如实记录，不能以 liveness 代替。

先取得协调者对端口、资源预算及测试时隙的批准。完整后端/前端门禁由协调者
串行安排，不与容量试验并发。缺失镜像、依赖或固定版 dbx 的下载/安装必须
单独获准；不得停止他人容器、扩大 Docker VM、全局 prune 或复用生产连接。

```bash
# 在仓库根目录运行；脚本仅依赖 Python 标准库和本地 Docker CLI。
python3 scripts/e2e/integrated_stack.py preflight db source-pg
python3 scripts/e2e/integrated_stack.py up db source-pg
python3 scripts/e2e/integrated_stack.py capacity
python3 scripts/e2e/integrated_stack.py seed --source postgres --rows 500
python3 scripts/e2e/integrated_stack.py oracle --source postgres --rows 500
python3 scripts/e2e/integrated_stack.py seed --source postgres --rows 10000 --extend
python3 scripts/e2e/integrated_stack.py oracle --source postgres --rows 10000

# 只有确认资源余量且本地镜像存在时，才逐步启动其余服务。
python3 scripts/e2e/integrated_stack.py up redis nats minio neo4j
python3 scripts/e2e/integrated_stack.py up mysql
python3 scripts/e2e/integrated_stack.py seed --source mysql --rows 500
python3 scripts/e2e/integrated_stack.py oracle --source mysql --rows 500
python3 scripts/e2e/integrated_stack.py status

# 结束后只清理 ledger 中、本项目标签匹配的自有资源；销毁数据需显式开关。
python3 scripts/e2e/integrated_stack.py down --destroy-data
```

资源 ledger、源 oracle、SHA256、容量测量均位于 `.artifacts/integrated-e2e/`，
不得提交到 Git。环境脚本不启动宿主服务；另外启动的 API、Web、浏览器与测试
runner 必须记录 job ID、PID、命令、端口并精确清理。不得用宽泛的 `pkill`。
脚本会拒绝接管未记账的同名项目容器，启动前复查端口，失败启动也记录部分
成功创建的容器，便于按所有权清理。

造数固定为 **47 列**：稳定 bigint PK、超过 JavaScript 安全整数范围的关联键、
整数金额、布尔、时间文本、来源标记、含 Unicode/NULL 的备注、40 个 payload
字段。每批有界，不落全量 CSV；oracle 对全表 47 列逐值验证并记录 ordered
SHA256、精确 count/distinct、主键范围及金额总和。seed/source-oracle 成功仅证明
源数据正确，报告明确 `full_e2e_pass=false`，不能作为页面或映射通过证据。

最终两个规模必须分别执行 **2300000×47** 与 **10000000×47**，MySQL 和
PostgreSQL 双源、全部 47 字段完整映射；500/10000 行只用于 smoke/容量校准，
不减少最终行数或映射属性数。每个规模必须保留以下真实末端证据：

1. 浏览器页面创建/选择双源集成资产，输入 SPL 文本，精确统计/跨源 join 与
   源库 oracle 一致；覆盖 NULL、fan-out、bigint/decimal、排序分页，区分预算
   拒绝、partial 与分页，并如实标记跨源非原子快照。
2. 页面 PK CRUD 的持久结果通过源库核对；覆盖权限拒绝、冲突、幂等重试、
   事务回滚、断连、schema 漂移和恢复，不以 toast/HTTP 200 代替最终结果。
3. 完整源游标耗尽后才发布不可变版本，验证行数/主键/47 列 checksum/manifest；
   再走 draft → trial/impact → promote 正门，不直写对象或版本运行状态。
4. SQL Entity/ObjectInstance/property facts 和 mapping 的已应用源版本一致，
   Neo4j `projection_status=ready` 且节点/边计数、稳定 ID、末行属性一致。
5. Sentinel 全量 scanned/命中差分无截断，事件与动作持久结果一致；真实助手
   聚合 count 对齐全量且 `partial=false`。缺 LLM 配置或真实 dbx 均单列未通过，
   不伪造消息/调用或将 native connector 当作 dbx 验收。

容量判定取 **Host 实际可用空间与 Docker VM 逻辑空间中较小者**；稀疏虚拟磁盘
的较大 `df` 不能代表 Host 可分配容量。先以小规模正式映射测
`pg_total_relation_size`、facts/对象与 Neo4j 实际增量，连同 WAL、索引、版本、
trial 和重试暂存估算最终空间，保留停止水位。47 属性加 presence 可产生每对象
48 条 facts，不能仅按源 CSV 大小估算；内存须记录 RSS/容器峰值、OOM 与耗时，
串行执行，超预算停止本次自有任务并报告，不以缩样本冒充最终通过。

统一查询的本体 binding 除 `data` 菜单外还须具备 `agent`
菜单；数据集/集成源 binding 仍按 `data.structured` 检查，不能以数据菜单绕过
原本体助手权限。游标每次使用都重新检查授权与发布范围。

PostgreSQL 助手精确检索/聚合须检查完整授权发布范围的声明类型，拒绝非空非法
数值、非整数的 integer 值与非法 boolean，不能将它们转成 NULL 后忽略并标为
`exact=true`。非法值检查与结果读取必须来自同一 SQL statement 快照；预算或
类型校验失败应明确拒绝，不返回部分统计。隐藏属性不参与检查，避免形成权限
侧信道。SQLite 单测和 SQL 编译断言不能替代真实 PostgreSQL 专项。

`runtime-copy` 子命令只将 allowlist 中的源码复制到 artifact 目录，排除实际
运行 dotenv、生成配置、symlink 与秘密目录，并记录源码 SHA256；不安装依赖、
不启动服务。`--tests` 加入仓库测试及其已跟踪 fixture、配置静态页面和部署合同
依赖。只有已跟踪的公开模板 `.env.example`、`config/defaults.env.example` 与
`deploy/production.dependencies.example.env` 可以保留；实际 `.env` 或
`deploy/production.dependencies.env` 始终排除。manifest 分开记录
`dotenv_copied=false` 与 `public_env_templates_copied`，前者不表示公开模板缺失。
未跟踪文件仅接受代码后缀，不复制任意本地数据。复制后重新核对源 hash，检测
到并发变化则报错，不把混合快照当作有效证据。必须给每次运行不同的 `--name`；
脚本拒绝覆盖既有快照。

```bash
python3 scripts/e2e/integrated_stack.py runtime-copy --name verifier-01 --tests
# 在快照 backend 目录执行；使用原工作树 venv 的绝对可执行路径，不重新 sync。
# 通过工具的 workdir 进入快照，不把 app/config symlink 回原树。
# env -i PATH="$PATH" HOME="$HOME" PYTHONPATH="$PWD" /reviewed/venv/bin/python -m pytest tests/...
```

PostgreSQL 迁移/facts 专项可使用
[probe](../../scripts/e2e/verify_integrated_postgres.py)：在上述副本根目录运行，
用工作树现有 venv 的绝对 Python 路径，`--rows` 仅允许 500 或 10000，
不会直接启动最终大规模测试。

```bash
/reviewed/venv/bin/python scripts/e2e/verify_integrated_postgres.py \
  --rows 10000 --facts --report .artifacts/postgres-migration-facts.json
# 默认 rollback-target=base；旧历史迁移失败必须保留证据，不修改/忽略旧失败。
# 若另需独立验证本功能迁移，可显式指定本功能之前的最后一个 revision：
/reviewed/venv/bin/python scripts/e2e/verify_integrated_postgres.py \
  --rows 10000 --facts --rollback-target 0133_mcp_constrained_flag \
  --report .artifacts/postgres-feature-roundtrip-facts.json
```

专项创建 UUID 数据库，仅在核对精确库名与 ownership comment 后删除；
`full_e2e_pass=false`。0133 专项通过不代表全历史回滚通过。fact 容量通过
production bounded batch API 写入 47 属性+presence，并量测 heap/index/总量、
WAL LSN 增量与按批采样 WAL 目录峰值；release/version lineage 为显式合成 ID，
**不是**正式 mapping/promote。线性外推同时报告双源大小及是否超出 Host 余量，
还须加上湖、trial、Entity、Neo4j 与 WAL/索引构建暂存，超出即停止扩容运行。

真实 native CRUD 与 query/quota 专项分别位于
[native PG test](../../backend/tests/v2/perf/test_integrated_native_pg.py) 和
[query tests](../../backend/tests/v2/perf/test_unified_query/test_pg_executor.py)、
[quota test](../../backend/tests/v2/perf/test_unified_query/test_pg_quota.py)。
[JSON null 专项](../../backend/tests/v2/perf/test_integrated_json_pg.py) 检查真实 PostgreSQL
SQL NULL / JSON literal null、非空 JSON 列、精确 JSON 数字在 native → 正式 sync
封版 → COPY staging 后的 COUNT/IS NULL 与旧 token CAS；
[版本并发/游标专项](../../backend/tests/v2/perf/test_lake_version_concurrency_pg.py)
检查双 session 锁定的历史读取和 named cursor/字节批次边界。
这些都是 service-level 证据，不绕过 dbx 阻塞给 HTTP/浏览器链路计通过。
JSON 源列在传输中声明 `encoding=json_text`，值为未经 parse/re-encode 的原始
JSON 文本字符串；SQL NULL 为 `null`，JSON literal null 为字符串 `"null"`。
类型化 JSON 写入也使用原始文本，不能把普通 JSON 对象当作传输 wrapper。
源端时间写入会按反射出的 PostgreSQL precision / MySQL fsp 检查可表示性；
非零的第七位及以后小数、超出列精度的小数和非零小数时区偏移都会拒绝，
不能依赖 Python 或数据库静默截断/舍入。SPL 的 timestamp/time 比较参数与字面量
同样拒绝这些不可精确表示的时间值；超过六位但仅增加尾零仍可接受。
真实 PG 专项另行核对拒绝后的源行和 token。源端 INSERT/UPDATE/DELETE 只有在驱动
确认单行受影响、且写后原主键存在性符合操作时才记为 applied；触发器抑制写入、
搬移主键或 DELETE 后重插均回滚并记为 `409 SOURCE_WRITE_NOT_APPLIED`。
普通 no-op UPDATE 按 matched-row 语义仍算单行成功；失败回执的幂等重放不再写源。
本体映射到 string 时保留原始文本；raw JSON 映射到 object/array 或
number/integer/float 暂不支持保真语义，必须在 Trial 和 live 持久化前拒绝，
不能有损解析后发布。普通 DECIMAL 源值在查询/湖中保留精确文本，但旧有
Formal number 转换仍使用浮点表示非整数小数，不能宣称任意 DECIMAL 全链路无损；
需要原文精度的属性应声明 string，大整数的整数转换不经过 float。
使用 `INTEGRATED_NATIVE_PG_E2E=1` / `INTEGRATED_QUERY_E2E=1` 显式 opt-in；
后者必须提供 `INTEGRATED_QUERY_PLATFORM_DSN`、`INTEGRATED_QUERY_POSTGRES_DSN`
（以及运行 `[mysql]` case 时的 `INTEGRATED_QUERY_MYSQL_DSN`），并验证为上表
隔离端口及 fixture 库。`-k 'not mysql'` 仍会运行真正 PostgreSQL COPY staging、
独立事务 join、精度/NULL/Unicode、预算回滚、稳定分页与 SSI quota，
但不能冒充 MySQL 跨方言覆盖。

[HTTP runner](../../backend/scripts/integrated_datasets_e2e.py) 与
[真实浏览器 suite](../../frontend/src/test/e2e/integrated_datasets_real.spec.ts)
只有在 genuine pinned dbx、双源资产、API/Web 和浏览器具备时才能运行。
`POST /api/v2/integrated-datasets/{asset}/sync` 返回 202 与 `run_id`，
必须轮询 `/sync-runs/{run_id}` 到 `sealed && complete && version_id` 才验证
不可变版本；queued/loading/failed 都不是完成。浏览器 suite 只用共享
`stack-credentials`，不内嵌账号密码；其 9 次以内 SPL 避免在单次 smoke 中主动
超出 10 个 active snapshot quota。缺 dbx transport 时应得到 `DBX_NOT_CONFIGURED`，
不得从 native reflection 回填其可用状态。
当前同步仅为手动、单次 repeatable-read 的完整扫描，不提供 CDC、水位或源发现。
starting/loading 为单一 CAS owner 的私有状态：owner 在 `snapshot_json` 写入
`integrated-owner-lease-v1` 租约（token/actor/expires_at），执行线程每 20s 续约一次；
`row_count`/`__row_seq` 不是源端续传游标，任何失效 RR 快照都必须新 run 从头全量扫描。

JetStream 重复投递/ACK 丢失时：`queued` 仍走 CAS；`sealed`/`failed` 只返回 durable
receipt（已在 failed 且带恢复审计时标记 idempotent）；`starting`/`loading` 若 owner
租约仍存活，worker 抛出的重投异常会按剩余租约 NAK 延迟重投，绝不接管活 worker；
只有租约过期才由重复投递用 CAS 转 `failed`、仅删除经 `lake_iv_<uuid(run.id)>`
双重校验的私有表，并在同一事务写入 `v2_integrated_sync_recoveries` 审计
（run/原 owner/证明方式/操作者/表名/是否删除），重复调用返回同一 durable receipt。
无租约或无法证明 owner 已死时保持原状并报告 unverifiable，不猜 cursor、不盲删。
操作者入口（不新增路由/生命周期依赖）：

```bash
cd backend
python -m app.data_channel.sync_tasks.integrated_sync recover \
  --run-id <uuid> --operator ops:oncall --reason "worker SIGKILL proven" \
  [--worker-proof '{"kind":"worker_terminated","reference":"pid:...","observed_at":"...","owner_token":"..."}']
python -m app.data_channel.sync_tasks.integrated_sync sweep --operator ops:oncall
```

`sweep` 只回收已过期租约，`recover` 在活租约下必须提供与当前 owner_token 匹配的
operator 证据（审计 ownership_method=operator_evidence）。任何回收后的重试都必须
新 run_id、新私有表、新 RR 快照并重新完成 EOF/count/schema/checksum 校验。
[集合同步故障注入测试](../../backend/tests/v2/datasets/test_integrated_sync.py)
用真实子进程 SIGKILL（只 kill 自己 Popen 的 PID，tmp SQLite，不启停容器/端口）覆盖
“杀 worker→残留 loading/私有表→重复投递回收→幂等→新 run 全量重试”以及
“活租约拒绝/NAK→operator 证据才可回收”。该测试证明的是恢复契约，不替代
t6 的真实双源/规模验收。

链接类型的业务属性名 `exists` 为链接存在性事实保留，canonical 定义校验与
Trial/Promote 校验必须拒绝，不能通过忽略该属性掩盖事实冲突。对于同一关系类型、
相同端点数据集对的多个映射，当前冻结模型没有逐边 producing-mapping 血缘；
即便边的实际配对互不相交，只要候选映射的冻结版本不同，Promote 也必须以
HTTP 409 `link_lineage_ambiguous` 安全拒绝，不能任意选版本或宣称完整多映射支持。

运行 API/Vite 前须确保配置根位于该无个人配置的副本，而不只是 `env -i`：后端
和 Vite 的默认加载器仍会主动读取工作树 dotenv。业务源码变化后必须生成新的
经过校验的副本，不能验收旧 bundle。完整门禁仍针对当前工作树执行；若使用
快照跑完整门禁，协调者必须核对 manifest 与最终 diff、回收 `.test_durations`
等要求的产物，并标明实际执行目录与配置隔离方式。

### 四表联邦分析 fixture：独立 oracle 与证据采集

面向"按客户展示合同 + 90 天订单金额 + 未发运单数"的分析目标，
[compose](../../docker-compose.federated-e2e.yml) 与
[环境脚本](../../scripts/e2e/federated_fixture.py) 使用独立项目
`oo-fedanalysis-20261026`，不复用、不查询、不接管 `oo-integrated-20261024`
或其他任何项目的容器、卷、ledger 或数据库。镜像仅本地存在性检查，缺失即
失败，不隐式拉取；发布端口仅绑 `127.0.0.1`：

| 服务 | 端口 | 预算分类 | mem 上限 |
|---|---|---|---|
| 元数据库 PostgreSQL | 52432 | 平台基线 | 512MiB |
| 源 PostgreSQL | 52433 | 源装置 | 384MiB |
| 源 MySQL | 51306 | 源装置 | 512MiB |
| dbx | 52434 | 平台基线（平台元数据组件） | 768MiB |
| Redis / NATS | 53379 / 51222、55222 | 平台基线 | 各 96MiB |
| Neo4j HTTP / Bolt | 52474 / 52687 | 平台基线 | 1280MiB |
| MinIO API / Console | 53000 / 53001 | 平台基线 | 256MiB |

API/Web 预留 52004/51173，n8n/CDP 预留 55678/59222；API、executor、browser、
n8n 是必需基线成员但不在此 Compose 内，其 PID/job 由协调 runner 记账，缺失
即 `cannot_claim_pass`。启动任何容器前必须先获资源槽位；`up/preflight`
仅针对自有项目标签，`down` 不带 `--destroy-data` 时保留卷与历史。

四表结构：PG `fed_customers`（重点客户 `is_key`、tier、DECIMAL 信用额度、
NULL 备注模式）与 `fed_contracts`（`valid_from/valid_to` 生效期、DECIMAL 签约
额、NULL 条款模式）；MySQL `fed_orders`（跨源主关联 `customer_ref`→PG
`customer_id`、`contract_ref`、bigint `gross_cents`、DECIMAL(18,4) `net_amount`、
状态、`created_at` 固定落在 2026-07-01..2026-09-28 的 90 天窗口、NULL 备注）与
`fed_shipments`（一订单可有多条**有效**发运明细，`o%17=0` 的 PENDING 订单真实
无发运行；同订单所有发运行共享运单号形成重复运单）。canonical 语义固定为
先 `GROUP BY order_id` 预聚合再 join（或 EXISTS），证明金额不重计；禁止用
`is_current` 之类过滤把多运单折叠成 1:1 逃避场景。tier/status 分组只是扩展，
不得替代客户视图主目标。行级公式全部按行号封闭，`--extend` 扩规模不改写
已有行；`orders` 必须是 10 的倍数。

```bash
python3 scripts/e2e/federated_fixture.py preflight db source-pg mysql
python3 scripts/e2e/federated_fixture.py up db source-pg mysql   # 获批槽位后
python3 scripts/e2e/federated_fixture.py seed --orders 500 --batch-size 500
python3 scripts/e2e/federated_fixture.py oracle --orders 500 --sample 10
python3 scripts/e2e/federated_fixture.py seed --orders 10000 --extend
python3 scripts/e2e/federated_fixture.py oracle --orders 10000 --customers 1,7,17
python3 scripts/e2e/federated_fixture.py canary --orders 10000
python3 scripts/e2e/federated_fixture.py evidence begin --phase <name>
python3 scripts/e2e/federated_fixture.py evidence end --phase <name> --orders 10000
python3 scripts/e2e/federated_fixture.py down                    # 保留卷与数据
```

独立 oracle 的期望值全部由纯 Python/Decimal 按行号公式计算，不经 SQL 引擎；
随后才用两个源库核对：每表聚合、全行全列公式比对、每表按主键有序的流式
SHA256，以及抽样客户的跨源视图（订单侧 MySQL `GROUP BY customer_ref` 对照
PG 合同侧）。500/10000 仅 smoke/校准；正式规模为 1M/2.3M/10M（`FED_SCALES`），
须待核心链路就绪并另行获批资源后执行。报告固定 `full_e2e_pass=false`；
seed/oracle 通过只证明源数据正确，不证明页面、映射或 dbx 链路。

证据采集落在 `.artifacts/integrated-e2e/federated/`：每自有容器的
Mem/CPU/NetIO/BlockIO 差分（传输证据）；PG `pg_stat_database` temp_files/
temp_bytes 与 MySQL `Created_tmp*` 差分按平台/源分列，且明确这些计数器
**不能**证明零明细落盘（TEMP 表写、WAL/redo 不计入），须叠加 canary 行值
复核与容器日志关键字扫描作为信号而非证明；源装置 temp 允许发生但单列。
预算分账：平台基线（含 dbx）与源装置分开汇总，共享 VM 中存在他人容器时
`platform_budget_verifiable=false` 如实记录，不得以此冒充 8G 全平台验收。
MySQL 源装置使用 64MiB InnoDB buffer pool，并显式限制 TempTable RAM 为 16MiB、
禁用 TempTable mmap；默认 1GiB TempTable RAM 会超过 512MiB 源容器配额。
源侧聚合转入磁盘临时表允许发生，必须在 source spill 中记录，不能计为平台
明细落盘。该限制不提高容器或平台查询预算。
共享验收 fixture 必须走版本正门（draft → trial/impact → promote）创建本体
发布，不得直改 release snapshots 充当真实验收；alias typed plan 等平台机制
保持通用，不为 fixture 增加专用分支。

### 本体网络 Goal 微 fixture（三本体四表）

面向 [本体网络端到端 Goal](ontology-network-goal.md) 的最小验收源：
[compose](../../docker-compose.ontology-goal-e2e.yml) 与
[环境脚本](../../scripts/e2e/ontology_network_goal.py) 使用独立项目
`oo-ontology-goal-20261101`，复用 `integrated_stack.py` 的参数化 helper
（本地镜像、显式禁用 dotenv、仅 loopback 端口、按标签核对所有权），不接管
任何其他项目的容器、卷或 ledger。固定微例 ≤500 行（当前 12 行）：本体 A =
PG `goal_customers`/`goal_contracts`，本体 B = MySQL `goal_orders`，本体 C =
MySQL `goal_shipments`；期望值来自 Goal 文档第 8 节手算 oracle（金额字符串
精确比较、NULL 区分 count(\*)/count(field)、bigint 越过 2^53、先聚合后 join
不得倍增、全 NULL 区域合计保持 NULL），纯 Python 独立计算后经两个源库核对。
seed 为逐源单事务批量插入并做行数核验，拒绝二次 seed；恢复只能销毁本项目
自有数据卷。容量矩阵不在本 fixture 范围（`capacity_not_verified`）。

| 服务 | 端口 | API/Web 预留 |
|---|---|---|
| 元数据库 PostgreSQL | 56432 | API 56004 |
| 源 PostgreSQL / 源 MySQL | 56433 / 56306 | Web 55173 |
| dbx | 56434 | |
| Redis / NATS | 56379 / 56222、56822 | |
| Neo4j HTTP / Bolt | 56474 / 56687 | |
| MinIO API / Console | 56000 / 56001 | |

n8n 与 Chromium CDP 不在 compose 内：缺它们时 `/health/ready` 必须如实记为
未就绪，不得以进程存活或桩服务冒充。启动前 `preflight` 记录端口归属与本地
镜像存在性；报告写入 `.artifacts/ontology-goal-e2e/`，不提交 Git。

```bash
python3 scripts/e2e/ontology_network_goal.py preflight db source-pg mysql dbx
python3 scripts/e2e/ontology_network_goal.py up db source-pg mysql dbx   # 获批槽位后
python3 scripts/e2e/ontology_network_goal.py seed
python3 scripts/e2e/ontology_network_goal.py oracle
python3 scripts/e2e/ontology_network_goal.py status
# 只清理本项目 ledger 内的自有资源；销毁数据需显式开关。
python3 scripts/e2e/ontology_network_goal.py down --destroy-data
```

纯离线契约（端口隔离、compose 安全、oracle 期望值、wrapper 参数穿透）见
[单测](../../backend/tests/e2e_drivers/test_ontology_network_goal_fixture_unit.py)。

### 联邦 API 纵向验收驱动

[驱动脚本](../../scripts/e2e/federated_acceptance.py) 复用上述 fixture 的
oracle，经真实 HTTP 正门执行纵向验收；它不启动任何容器/LLM/规模，仅向已
获槽位、已在运行的 API 实例发请求（`--api-base` 或环境变量
`FEDERATED_ACCEPTANCE_API_BASE`，仅限 loopback 预留端口如 52004——端口预留
不等于服务已存在）。阶段：`plan`（完全离线，产出 canonical 期望）、
`front-door`、`query`、`guards`、`report`；run 状态只记录 API 实际返回的
id，不伪造快照/current_release。

front-door 链路与契约（脚本内 CONTRACT 逐条标注代码出处）：
`POST /api/v1/ontologies {name,domain}` 创建双本体并冻结空 v0，经
`GET /api/v2/ontologies/{id}/versions` 的 `current_release_id` 取源版本建
draft；`PUT .../workspace` 写对象类型（属性使用 `type`，DECIMAL 声明
`number`、DATE 声明 `date`；远程查询核保留物理精度并用字符串编码金额，
不经过旧本地事实的浮点转换）；`PUT .../workspace/mappings` 只提交 `bindingMode: remote` +
`curatedDatasetId`，服务端从活跃资产冻结 `__remote__` 描述符，客户端
`remote/__remote__` 一律丢弃；`POST /api/v2/integrated-datasets`（snake_case
RegisterAsset：name/connection_id/schema_name/table_name）逐表注册资产，
**不做 asset sync、不轮询 sealed DatasetVersion**——remote 绑定读活源、不
复制源明细（dbx 仅承担发现元数据证据）；先执行 trial → impact → promote（admin），确认试跑 `status=passed`，
发布请求携带该试跑的 `trialRunId` 和一致的 `impactHash`。保存结构后通过
`GET .../workspace` 读取服务端生成的对象类型 ID；类型发布后才能经
`POST /api/v2/formal/ontologies/{id}/agent/join-assertions` 分别登记客户—合同、
客户—订单、订单—发运三个显式关联，返回的 `assertion:{id}` 才能作为对应
explicit_key join 的 evidenceRefs。代码引用和离线测试不代表真实 HTTP 验收已通过。

canonical 查询形态（QS 仅 projection/group/stats，无 CASE/COALESCE/算术）：
外层≤4 source —— CRM 重点客户 inner 有效合同聚合为锚，两个 ERP 子查询分支
（90 天订单按 customer_ref 聚合；未发运 = orders LEFT 按 order_id 预聚合的
shipments 后 `IS NULL` 再计数，shipment 分支内再嵌一层 group）以 LEFT 挂
接；derived 深度≤2、≤16 叶、≤3 join、page_size≤200。金额一律先聚合再进
外层，禁止 4 表 flat JOIN；LEFT 无匹配保持 NULL 诚实呈现，oracle 规范比
较，不补零、不让模型做算数，COALESCE 需另行契约确认。合同必须在固定验收
日有效，两个订单分支均限制在同一个 90 天窗口。远程响应使用
`schemaVersion=2` 的 camelCase 信封：按 `hasNext`/`cursor` 翻页，要求
`pageRowCount` 与实际行数一致，`queryId`、`totalRowCount`、`expiresAt` 跨页
不变，`persistence.mode=ephemeral`，且 `partial=false`、`truncated=false`。
续页必须使用 `mem.` 游标，末页必须无游标，累计行数必须等于总行数。
每次续页从平台元数据重验授权、结构和连接生命周期指纹，并对每个物理源做一次
短超时 `SELECT 1` 可用性探测，不重新反射源 schema 或读取源表。源不可达返回
`503 SOURCE_UNAVAILABLE` 并注销该句柄，源恢复后须重跑查询；源连接新建时默认的
`inactive` 表示尚未测试，保留原有读取行为，显式测试失败的 `error` 状态拒绝读取。
连接状态在分页期间变化同样使上下文失效。PostgreSQL 探测用连接启动参数设置
服务端 `statement_timeout`；该值约束服务端语句执行，不保证已建立连接在服务暂停
或网络黑洞下的读取具有相同的墙钟上限，客户端断连取消仍须独立验收。
内存执行收到 MySQL 3024/1969，或在 DBAPI 错误返回时总执行时限已到，返回
`422 query_budget_exceeded` 与 `budget=statement_timeout_ms`；时限内普通连接错误
保留 503，取消优先返回 409，均不发布部分句柄。

guards 分开验证无 agent 菜单的 viewer 被拒、已具有查询权限的另一用户不能
使用 admin 游标，以及无效游标、真实等待 TTL 后的 410、stale release。
直接 HTTP 的 owner 隔离不等于助手会话隔离；后者仍须独立验收。跨用户检查
先以 `order_id=1` 的点查证明另一用户确有查询权限；仅设置 `pageSize=1` 不能
限制执行期物化量。缺少 viewer 或另一授权用户凭据、权限点查失败、没有续页、
TTL 超过允许等待时间时，记录未执行且阶段不能通过。canonical 查询被预算或
可用性拒绝时保留实际状态与预算字段，继续执行不依赖结果游标的守卫，owner/TTL
检查记录为未执行，禁止借用其他查询的游标冒充该规模通过。驱动不把管理员密码或
bearer token 写入 run 状态；每次执行需重新提供隔离环境的合成凭据。

查询报告保留服务端 `plan`/`sourceStates`、分页次数及 HTTP JSON 请求/响应字节数，
不保存结果行。HTTP 字节数不包含头部或 TCP/TLS 开销；源库网络差分单独由
fixture 的 evidence 阶段记录。`FEDERATED_ACCEPTANCE_API_TIMEOUT` 只调整客户端
等待时间，不改变服务端执行预算。`report` 保留查询失败证据中的状态码和预算字段，
必须找到通过的 front-door、query、guards 证据才返回零退出码与
`functional_acceptance_pass=true`，完整验收仍由
协调矩阵签收。元数据库 canary 可通过 `FEDERATED_ACCEPTANCE_METADATA_DB` 指定
自有隔离数据库，默认 `integrated_metadata`；切换数据库须使用新的 run name。

查询阶段 canary 对自有 ledger 元数据库做只读行数指纹：包括旧查询快照和
查询行表在内的所有监控表均须零增量，缺表不能当零。DatasetVersion/
changesets、fo_property_facts、对象/关系实例、trial objects/links、messages/
toolruns/reflection/change logs 同样不得增长；驱动自身合法登记的
join-assertions/assets 表不计入。行数不变只是一项信号，不能证明已有行值、
日志、对象存储、TEMP 或 WAL 中没有明细，报告始终保留
`no_detail_persistence_proven=false`。查询和 guards 任一失败或未执行，命令
退出码非零；即使阶段通过，仍保留 `full_e2e_pass=false`，不代替完整验收矩阵。

## 文档与仓库结构

```bash
node scripts/ci/check-markdown-links.mjs --self-test
node scripts/ci/check-markdown-links.mjs
bash scripts/ci/check-repository-hygiene.sh
git diff --check
```

链接检查同时验证活跃文档能从 `docs/README.md` 到达，以及需求、ADR、迭代
记录是否进入各自索引；仓库卫生检查验证主要目录 README、唯一锁文件、过程
产物和个人路径边界。前端 feature boundary 还会检查生产模块从 `main.tsx`
可达、没有循环依赖，并只允许 ADR 登记的兼容入口不可达。

## 迁移专项证据

目录或导入路径变化必须额外保存：

- 变更前后测试收集数量；
- OpenAPI/路由/RBAC diff；
- Alembic 单 head、新库升级和现存库副本升级；
- Celery task registry；
- Docker Compose config 与生产镜像 build；
- 受影响导航的真实浏览器旅程；
- staging 健康检查与回滚演练。

完整强制矩阵见仓库根目录 [AGENTS.md](../../AGENTS.md)。

## 必需依赖验收

正常启动的 PostgreSQL、Redis/Celery worker、Neo4j、MinIO 和 n8n 必须在隔离
真实环境验收；Chromium CDP 也必须用真实服务验证完整 readiness，但其连通失败
不应终止 API 进程。`ENVIRONMENT=test` 下的 SQLite、mock broker、临时对象目录
或假的 CDP/n8n 响应只证明确定性契约，不证明真实服务 ready。

必须覆盖失败关闭行为：数据库不切 SQLite、入队失败不切 API 线程、图失败不切
NetworkX/SQL、对象写入失败不切本地目录。关键词搜索应验证 PostgreSQL 后端；
语义及统一 semantic 模式应验证 `501 semantic_search_unsupported`。LLM 独立于
启动门禁，在模型配置页完成配置后再运行对应 external E2E。

## 变更类型矩阵

| 变更类型 | 强制门禁 | 额外证据 |
|---|---|---|
| 仅文档 | Markdown 自测/链接检查、仓库卫生、`git diff --check` | 无源码测试 |
| 后端功能/重构 | 受影响 pytest、后端完整回归 | API/RBAC/异步专项 |
| 配置中心 | 配置中心完整回归 | 后端本地配置集成 |
| 前端功能 | unit、feature boundary、分类、lint、build、mocked E2E | 受影响 stack 旅程 |
| 路由/导航/RBAC | 后端完整回归、lint/build、mocked | 多角色真实浏览器验证 |
| Alembic/ORM | 后端完整回归、单 head、新库升级 | 现存库副本升级 |
| Compose/Actions/部署脚本 | infra 测试、前端门禁、生产镜像 | staging 与回滚 |
| 目录迁移 | 所有相关完整门禁 | 收集数、路由、任务注册前后对比 |
| 外部服务协议 | mocked 回归仍执行 | 对应 external/live 验收 |

真实链路脚本按变更选择：

- API Hub：`backend/scripts/api_hub_http_proxy_live_e2e.py`；
- 数据管家浏览器：`backend/scripts/steward_companion_e2e.py`；
- n8n/LLM：`backend/scripts/steward_live_e2e.py`、
  `steward_api_hub_live_e2e.py`；
- Chromium CDP：`backend/scripts/steward_companion_e2e.py`；
- 探索真实 LLM：`backend/scripts/exploration_live_e2e.py`；
- 本体助手复盘（47 属性/时间桶/Top10/零结果/window_distinct）：
  `backend/scripts/ontology_assistant_recap_e2e.py`（需 18036 API 与 NATS
  executor；脚本自管 MySQL/DBX/模型夹具）；
- 文件网关/MinIO：`backend/scripts/steward_file_asset_live_e2e.py`；
- Sentinel：`scripts/data/run_sentinel_real_data_e2e.py`；
- Sentinel CEP（事件日志/时间算子/序列缺失/窗口聚合）：`scripts/data/run_sentinel_cep_e2e.py`（须在隔离 staging 运行，直写实例在 production 环境被拒绝）；
- WeKnora 原生服务与托管 MCP canary：
  `backend/scripts/weknora_service_e2e.py`（仅在一次性隔离栈内运行，
  `OPENONTOLOGY_WEKNORA_E2E=1` 显式开启；当前为合成验收：bootstrap 后
  模型/知识库/MCP 端点零创建、注册关闭、原生 UI 可达、只读端点经平台
  登记后凭据加密保存、token 轮换后旧 token 立即失效、凭据变更即撤销
  受约束登记；不包含模型推理与真实文档检索）。托管初始化（缺模型不空壳、
  已有端点只列目录）、接入/轮换、目录与调用前漂移 fail-closed、断开不删
  上游等真实验收须在隔离环境按
  [WeKnora 配置流程](../operations/configuration.md#weknora-共享知识库v090)
  执行并保存证据，不得以合成 canary 或离线单测替代；托管行服务层边界
  （插件社区不可见不可触达、通用更新仅启停/执行确认、测试走 WeKnora
  验证链、删除只本地撤销）见
  [test_weknora_mcp_boundaries.py](../../backend/tests/super_assistant/test_weknora_mcp_boundaries.py)；
- MinIO：`backend/tests/object_storage/test_minio_live.py`。
