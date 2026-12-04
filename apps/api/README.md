# 业务 API

BE-01/02 本地实现：独立 Fastify 服务、PostgreSQL、员工登录、车辆草稿与发布、媒体、首页配置及多语言内容。管理列表支持关键词与品牌/车型/动力/状态组合筛选，具体参数见唯一接口文档。实际验证和未覆盖项见[后端进度](../../docs/协作/后端.md)。官网和员工后台已通过 HTTP 消费 API，上一轮本地技术联调已完成，公开车型样例明确非库存；本轮增量及最终用户验收另行记录，不代表生产上线。

BE-INT-02 已增加最多50条的库存/下架批量接口与后台全库存品牌车型选项。`source.kind=demo` 明确表示非库存，保存未知库存/空核验时间/待询价及无实车事实；允许当前版本的三语待审内容展示，但公开始终 `reviewed=false`。真实 manual 的发布/审核门槛不变。前后台以[车辆接口第9节](../../docs/开发/车辆接口.md#9-be-int-02-三端接入增量)接入；批量200须逐行检查结果，不可只按HTTP状态标记全部成功。

BE-INT-03 增加车辆回收站／恢复、人工外部挂牌、公开关键词查询及固定240px缩略图。删除与首页清理同事务，恢复为未发布且未核验的草稿；媒体和不可变发布历史保留。具体接口、幂等历史回执与消费者接法见[车辆接口第10节](../../docs/开发/车辆接口.md)。本轮实现与验证状态以角色日志为准，运行中的3320是否升级须单独核对。

BE-I18N-01 已实现员工触发的中文源→英俄译文建议，保持已保存草稿及人工审核不变。用户后续选择使用现有阿里通用版国际站额度；服务端显式选择 `TRANSLATION_PROVIDER=aliyun`、`ALI_MT_REGION=ap-southeast-1`，仅调用固定新加坡HTTPS接入点。region另允许 `cn-hangzhou`，并保留其兼容默认值；不接受自定义阿里URL，不自动回退或切换站点。实际账号开通／权限／计费须按国际站核对，不能套用中国站免费额度。源码默认仍 disabled，密钥仅服务端；本地LibreTranslate适配保留但不能当作本轮业务质量已通过。配置与接口见[车辆接口第13节](../../docs/开发/车辆接口.md#13-be-i18n-01-单车译文建议与发布差异)，真实调用与联调按运行日志核对，不将HTTP stub当作服务成功。

架构见[后端架构](../../docs/开发/后端架构.md)，接口唯一说明见[车辆接口](../../docs/开发/车辆接口.md)，公共 schema 与样例见 [contracts](../../packages/contracts/README.md)。

生产新官网与同源公开 API 使用 `https://hongdingauto.com`，`www` 跳到根域，`cars` 属于旧官网。正式发布按根域生成官网配置和 API 的 `ANALYTICS_ORIGINS`，并核对后台原域及可信 Origin。当前运行版本与切换证据见后端进度。

### 供应商准入对账

先独立核验完整供应商快照的隔离还原收据。将该隔离数据库通过 `ADMISSION_AUDIT_DATABASE_URL` 传给 `node dist/external/full-sync/admission-audit-cli.js`。参数为 `--database <还原库名>`、`--snapshot-id <CSV 快照 UUID>`、`--restore-as-of <收据 UTC 时间>`、`--restore-receipt <收据 SHA-256>` 和 `--checkpoint <私有绝对目录>`。可用 `--chunk-rows` 和 `--max-chunks` 限制单次扫描。退出码 2 表示未完成，按同一还原和检查点重复运行。检查点覆盖全部行后才产生精确 CSV 差集。结果另列还原时点前一小时的触顶拒绝，及同一时点改价、撤回待应用和此前公开挂牌待投影的数量与最老年龄。CLI 只读取回环隔离库，输出聚合证据。补准入和回放由 OPS 依据当前目标的容量裁决与正式清单执行。

`apps/api/test/isolated/supplier-admission-audit.test.ts` 使用专用临时 PostgreSQL 实例单独运行。恢复对账需要数据库实例的 MVCC 视图保持静止，同一实例上的其他库并发写入也会使续扫保护生效。

## 本地启动

日常由 BE 自行启动 `pnpm dev:api`，源码变化自动重启，不交 OPS 逐次构建部署。按 [统一本地开发分工](../../docs/README.md#本地开发与部署分工) 复用已准备的开发库／媒体；下面是首次配置示例，已有环境不要重复复制 `.env`、创建库或初始化。仅新迁移需要在开发库执行，不能指向生产数据。

使用根 `.nvmrc` 指定的 Node 24.19.0 与 pnpm 11.25.0，Docker Desktop 需运行。以下从仓库根执行：

```sh
pnpm install --frozen-lockfile
pnpm hooks:check
pnpm db:up
cp apps/api/.env.example apps/api/.env
# 将 .env 中 AUTH_SECRET 替换为本机随机值；可用 openssl rand -hex 32 生成。
pnpm --filter @hd/contracts build
pnpm --filter @hd/api db:migrate
pnpm dev:api
```

本地 API 为 `http://127.0.0.1:3320`。数据库只绑定本机 55432，默认连接池 5；迁移使用独立连接，总上限仍须计入同机预算。Compose 的固定密码仅用于隔离本地开发，不能作为生产密码。`pnpm db:down` 保留卷；不要用删除卷命令处理真实数据。

`.env`、媒体 `.data/`、数据库卷、编译产物和生成接口资料均不提交。`MEDIA_ROOT` 是专用私有持久化目录，目录权限 0700、文件 0600。`MEDIA_DELIVERY=direct`（默认）由 API 发图。`nginx` 模式的裸 UUID 请求由 API 授权后，经固定内部跳转让同 UID、只读挂载的 Nginx 发图。带内容版本的公开图由 API 直接发送已核验的字节。部署协议见[车辆接口第12节](../../docs/开发/车辆接口.md)。持久化内容为经处理的展示图及派生图。

### 自录公开图片版本补录

0049 添加媒体内容摘要表。自录图片完成上传时建立三个尺寸的真实摘要，全部成功后才能公开投影一个配方及内容版本。历史已发布图片通过以下命令逐批登记。在库与媒体卷同版恢复、迁移及准备完成后由 OPS 执行。 `DATABASE_URL` 或 `DATABASE_URL_FILE` 走现有运行环境，`--database` 必须匹配目标库。生产执行要求当前发布标识和正确的绝对媒体路径。

```sh
pnpm --filter @hd/api media:backfill-versions --database <database> --limit 10
pnpm --filter @hd/api media:backfill-versions --database <database> --limit 10 --apply
```

生产镜像入口是 `node dist/media-version-cli.js`，参数相同。默认只读检查当前的有界批次。`--apply` 由活动槽串行补录，每批默认 10 张、最多 25 张。使用输出 `nextAfter` 作为下一批的 `--after`，为空时到达末尾。文件缺失或无法处理的记录继续旧地址，命令以退出码 2 提示检查；处理后可从头补漏。锁竞争或备份租约冲突时等待维护窗口再继续。`--reconcile` 也检查已有摘要，适用于媒体恢复或实际派生文件更新。只重算相关版本和目录元数据版本，保留历史发布快照和筛选版本。先使所有实际接流 API 能识别带版本地址，再开始历史补录。应用回退时旧 API 支持裸 UUID，已展示页面对新 URL 的冷启动回退需要 FE 兼容。

## 员工账号

不开放注册、模拟身份或删除员工的 HTTP 入口。账号由具有本地运维权限的人员使用受控命令建立，密码从标准输入读取，至少 12 字符，不放在命令参数或版本库中。例如在 zsh：

```sh
read -s 'HD_STAFF_PASSWORD?New staff password: '
printf '%s' "$HD_STAFF_PASSWORD" | pnpm --filter @hd/api staff create editor@example.invalid '测试编辑员' editor
unset HD_STAFF_PASSWORD
pnpm --filter @hd/api staff disable editor@example.invalid
pnpm --filter @hd/api staff enable editor@example.invalid
```

后台可用完整邮箱或 1–32 位短账号登录。短账号由小写字母、数字、下划线和连字符组成，首位须为字母或数字；系统将它映射到保留的 `staff.hd-auto.invalid` 邮箱域。邮箱和短账号都可用于 `staff create`、`enable` 和 `disable`。创建管理员时最后一个参数为 `admin`。启用或禁用都会撤销旧会话。

使用 `staff change-login <原账号或邮箱> <新账号或邮箱>` 改登录名和密码，密码同样从标准输入读取。原员工 ID、姓名和角色保留，改密成功会撤销该员工的既有会话。更改环境账号前先核对目标数据库，部署代码与账号变更分别执行。

## 构建、检查与迁移

```sh
pnpm --filter @hd/contracts check
pnpm --filter @hd/api check
pnpm --filter @hd/api test:integration
pnpm --filter @hd/api build
pnpm --filter @hd/api openapi
pnpm --filter @hd/api start
```

集成测试连接本机专用 PostgreSQL，创建随机 `hd_api_test_*` 数据库，结束后删除该测试库。默认维护连接是本地 Compose 的 `/postgres`；可用 `API_TEST_DATABASE_URL` 指向另一个本机测试实例。脚本拒绝非本机地址和非 `/postgres` 维护库，不接收生产库作为测试目标。

迁移位于 `migrations/`，SQL 是数据库结构的维护入口；Better Auth 的 Drizzle 映射在 `src/db/schema.ts`。通过 Drizzle migrator 和 advisory lock 显式应用已审 SQL，不在应用启动或构建时改库。不要对已有环境使用 schema push，也不要修改已发布迁移；下一变更追加 SQL 与 journal。生产应分别配置迁移身份和最小权限运行身份，本地 Compose 不代表生产权限验证。

#### 英俄范围内短词的可选索引

使用候选 API 构建产物生成单个索引的 PostgreSQL 安装 SQL。以下命令输出 SQL，运维可按同一版本审核后在独立的维护连接执行。

```sh
node dist/external/keyword-scope-indexes.js en cover
```

参数支持 `en`、`ru` 及 `cover`、`overflow`。生成脚本通过 `psql` 自动提交执行，按语言及索引逐个使用 `CREATE INDEX CONCURRENTLY`。脚本先核对目标叶分区，拒绝同名但定义或状态不同的索引，构建后检查定义及可用状态。生产运行采用运维既有的磁盘、备份租约和同步窗口保护。脚本独立于迁移账本，应用启动只读。

每种语言在 0054 紧凑投影与该语言的两项索引同时就绪时采用索引路径。超长文档和超宽键走互斥分支，仍按原字符串精确匹配。部分完成、旧定义或 0054 未就绪时，应用使用已有查询。已安装索引可以保留供回滚后再次启用。

v2.0.18 的发布工具在核对签版后，只给该版的迁移容器显式传入 `dist/db/migrate.js --defer-han-pair-index`。此模式只接受准确的 0049 账本或已延期的账本，要求 0050 索引缺席及 0051、0053 的在线预建，实际运行并逐项登记 0051–0053。待 OPS 受保护预建 0050 后，`--complete-han-pair-index` 执行原 0050 并登记原哈希。核查逻辑顺序按 `created_at, id`，执行顺序仍按 `id` 保留。普通迁移遇到未补的 0050 会停止。中文短词保持精确子串匹配，索引有效且有统计时才考虑走快速路径。

BE-ADUX10 增加迁移 0014：员工车辆公开草稿版本与按员工保存的十分钟预览确认。先备份并显式应用迁移，再切换 API；新版就绪检查要求该列／表存在。草稿 asking 金额和采购成本可空，发布时仍须完整业务资料、三语就绪及当前预览确认。BE-UX11 已用当前三语完整／非 stale 替代旧逐字段 approved 门槛，真实 machine/pending 不变。GET `publish-readiness`／`publication-preview` 与 POST `publication-preview/confirm` 的精确 schema、iframe 协议及 source 区别见[车辆接口第17节](../../docs/开发/车辆接口.md#17-be-adux10-发布检查与私有预览)。API 与 AD／FE 必须配套升级；旧成功发布回执可重放，新发布请求不能绕过确认。旧公开快照不会被迁移改写。

BE-UX11 追加迁移 0015（员工确认的翻译计划／分段结果）与 0016（离线检测补充／内部报告证据）。迁移必须显式执行；ready 检查对应表，不能只换 API 后仍接旧 schema。配置 JSON 原样输入先严格校验，再存规范对象；统一工作区同时保存正文和展示译文。先创建无外呼的计划，再明确费用与范围后执行，生成建议不会自动修改草稿；断线后只读 GET 恢复，不自动重试可能已收费的请求。旧 suggestion 新请求返回 422，历史成功 key 仍只读重放。公开报告只提供存在事实，安全原链接仅后台可用。完整契约和可导入样例见[第18节](../../docs/开发/车辆接口.md#18-be-ux11-配置多语工作区与真实历史)。前后台配套升级与真实翻译启用另行记录。

本轮隔离集成测试 `integration.test.ts`、`publication-preview.test.ts`、`publication-preview-revision.test.ts` 支持可选 `API_TEST_DATABASE_SOCKET`，但仍先验证本机 `API_TEST_DATABASE_URL` 和随机测试库；此变量仅测试读取，不改变生产配置校验。迁移维护 SQL 须保持车辆父行先于草稿、侧表、媒体与确认的锁顺序，或者停写执行。运行环境与新接口是否已切换以本轮日志为准。

回退须考虑新草稿数据：旧 API 不识别新保存的 asking 空金额，不能只回退二进制并继续连接已产生此类写入的库。切换前保存库／媒体快照；切换后如已有编辑，先评估兼容数据或前滚修复，不能无条件恢复旧快照丢弃新写入。公开快照的严格金额形状保持原样。

BE 可保持内部 API 开发服务运行并向 FE／AD 告知实际地址、版本和用途；3320 仅供内部开发，用户验收统一经 3363 的同源入口。API 只监听回环地址或受控私网，数据库／缓存不公开暴露；隔离自动化测试仍使用自己的随机库和临时资源，结束后释放，不改动用户预览数据。

### PM-UX13 本地接口增量

- 导入的外部车源由 0027 迁移补齐唯一 `HX<数字>`，后续由 PostgreSQL 分配，序号允许跳号。既有 `ext-<UUID>` 和详情地址沿用。后台外部车源查询支持 HX、既有短号及详情地址，原始平台、挂牌链接和来源编号仍在后台。0027 会重写外部车源表，统一联调切换时先核对目标库并安排迁移窗口，再重载 API。
- 外部公开响应继续提供 `source.kind=external`，平台字段为通用名称，`source.listingUrl` 为 `null`。导入车源通过 `identifiers.inquiryCode` 提供 HX。价格读取 `price.money` 的原始币种与金额，选择 USD 展示时读取 `displayPrice`；缺少有效汇率时返回价格转换不可用。受保护预览仍使用其原有独立契约。
- 新手录要求品牌、车型、中文源标题、配置名称、年款、动力和里程，允许 0 公里。缺省所在地为 CN、城市为空。未选择的公开报价与采购成本币种默认 CNY，金额仍为空。员工确认的配置行及已有结构化事实通过一次草稿保存提交。历史草稿原有国家照常保留，所在地未知的草稿可按原有预览、图片、库存和三语条件发布，公开值保持 null。
- `POST /api/v1/admin/media/uploads` 为手录车源接受省略 `rights` 的新上传请求，许可建立时同事务记录员工、数据库时间与图片 ID。显式声明、历史图片和外部图片的要求沿用现行规则。手动翻译继续走已保存的计划、费用确认及小时预算，集成切换可先保持翻译关闭。

### 外部目录隔离验证

0004 增加外部批次、挂牌、媒体、覆盖和试译账本。`EXTERNAL_CATALOG_MODE=synthetic` 仅接受 `HOST=127.0.0.1`、无连接选项的本机 `127.0.0.1/hd_ext_*` 测试库、非生产环境及 `TRANSLATION_PROVIDER=disabled`。默认关闭。先显式迁移新库，再使用独立端口与媒体根启动。导入需要管理员会话，可用 `@hd/contracts/fixtures.makeExternalImportFixture(200)` 作为 `/api/v1/admin/external/batches` 请求体。回归 `pnpm --filter @hd/api test:integration` 会创建并清理自己的随机库。接口、角色和后续依赖见[车辆接口第15节](../../docs/开发/车辆接口.md#15-be-ext-01-外部挂牌与试译干跑)。

已核验的 PA 私有样本可用 `pnpm --filter @hd/api external:sample --inspect-local <私有样本目录>` 重跑。命令只用本机 `/postgres` 维护连接，自动创建并清理独立 `hd_ext_real_*` 数据库。它导入固定试译组与对照组，测算100条并只输出汇总，不加载 `.env`、启动监听或调用外部服务。合成 HTTP 导入仍只允许合成供应商。

OpenAPI 由路由使用的 schema 生成到 `openapi/public.json` 和 `openapi/admin.json`，生成不需要数据库在线。二进制图片及原生登录协议另见车辆接口说明。生成产物可交给 FE/AD 导入工具，但不手工维护。根 `pnpm check` 已包含后端集成测试，先启动本地数据库；CI 使用隔离 PostgreSQL 服务。根 `pnpm build` 构建契约、API、OpenAPI 和官网。

## 运行边界

- 内部开发后台默认 `http://127.0.0.1:3318`，代理 `/api` 到 API 3320；3363 用户验收入口的 Cookie、Origin／CSRF 和代理须按实际配置另行核验。统一使用 `127.0.0.1`，不混用 localhost。官网 SSR 通过内部 HTTP 地址访问公开接口，浏览器查询与媒体通过官网同源代理读取。
- `AUTH_BASE_URL` 填后台可见 origin，不含 `/admin`；`TRUSTED_ORIGINS` 是精确 origin 列表。生产 HTTPS、host-only Cookie、`/api` 路径、HttpOnly、SameSite=Lax；只有生产启用 Secure。管理写入必须带可信 Origin。
- 默认 `TRUST_PROXY=false`，不信任转发头；本机代理可用 `loopback`。受控 Compose 代理应固定代理 IP 并填写如 `TRUST_PROXY=172.29.0.2/32`（仅示例，须与实际网络一致），也接受逗号分隔的明确 IPv4/IPv6 地址或 CIDR。网段限 IPv4 `/24`–`/32`、IPv6 `/64`–`/128`，优先单地址 `/32` 或 `/128`；整网段仅限代理专用、没有不可信容器的网络。拒绝全网、跳数、主机名、其他别名、IPv6 zone 与 IPv4 映射 IPv6 配置（映射地址请写对应 IPv4）。API 不映射宿主公开端口，Nginx 必须覆盖客户端传入的 `X-Forwarded-*`，不得直接追加不可信链。Better Auth 的限流身份只使用 Fastify 校验后的客户端 IP，不采纳调用者提供的内部 IP 头。跨域 CORS 默认关闭。代理配置能力参见 [Fastify 官方说明](https://fastify.dev/docs/latest/Reference/Server/#trustproxy)，本地运行及恢复验证由 OPS 另记。
- 存活检查 `/health/live`；就绪检查 `/health/ready` 检查数据库及迁移后的必要表。接口、登录和图片响应均 no-store；错误只含稳定 code、字段路径及 requestId，不暴露堆栈或连接信息。
- BE-INT-03分桶增量：公开JSON、公开媒体、管理业务、健康检查各按已校验来源IP限制120次／60秒，鉴权路由30次／60秒保持。健康检查不再消耗业务桶，原图／thumb及不同媒体ID共用媒体桶；429保留真实Retry-After。完整可信访客协议见[车辆接口第11节](../../docs/开发/车辆接口.md)：入口覆盖X-HD-Visitor-IP，Web在服务端开关启用且入口封闭时构造单值X-Forwarded-For，API仅信任固定proxy/Web地址。实际3320是否已启用以BE增量日志为准，不在启动脚本中自动扩大信任范围。
- `pnpm --filter @hd/api media:cleanup` 每次处理最多 100 个过期且无引用的上传对象，并清理到期幂等记录。上传许可保留 30 分钟，完成处理后未绑定图片保留 24 小时；已发布历史或草稿引用不会被删除；车辆回收站内的媒体全部保留。恢复车辆不会延长已过期上传许可或无引用媒体保留期。命令可重复执行，可靠调度、对象存储、备份恢复及监控告警待 BE-03。
- `GET /api/v1/admin/vehicles/{id}/media-uploads` 供编辑页刷新后恢复上传对象。员工登录后返回 `data.items`（已有 `MediaAssetSchema`）、`data.used` 和 `data.limit`。列表只含该车仍占用名额、尚无保存的草稿或发布引用的对象。过期且无引用的待上传许可自动释放名额，记录仍由现有清理流程处理。上传、确认完成和回收仍使用原接口。
- 人工录入的外部挂牌使用 `source.kind=external`，来源、时间与每图证据按车辆接口第10节保存；不是自有库存，当前不宣称人审。第三方自动适配及 AI 工具仍未接入。员工可明确生成翻译建议，仍须采用／保存和发布；后台自动翻译 worker 留待后续。

停止服务使用该进程的正常退出信号；不要停止其他角色的进程。真实库存、服务器、外部 API 及翻译服务须分别提供资料并按对应阶段验证。

本机后台验收环境与日常开发库分开。当前入口、专属库/媒体、账号、启动/停止方法只登记在未提交的 `docs/private/本地联调访问.md`（仓库根相对路径，权限 600）；不要据此另建或重置数据库，也不要把私有内容粘贴进公共日志。

### I18N02 / FEUX04 integration

The optional `view=localized` public projection, complete-catalog ranges/facets, protected vehicle localization sidecar routes and migration `0003_vehicle_localization` are implemented. See the authoritative vehicle contract, section 14, for exact query, length, revision, publishing and compatibility rules. Existing default public DTOs stay unchanged. `generation` and `drivetrain` belong to sidecars and remain null until supplied; no legacy fact is inferred.

Before enabling this build, stop old writers, back up the authoritative database/media, apply migrations explicitly, then check readiness. Migration 0003 separates response metadata from old vehicle receipts without discarding historical results or expiry. A rollback must pause management writes and use matching consumers because older applications do not understand sidecars. Integration tests create/drop isolated random local databases; they never migrate the acceptance inventory. Runtime/provider enablement is recorded separately in the BE role log.

## 二期容量和报价命令

容量环境使用 `NODE_ENV=test`、`EXTERNAL_CATALOG_MODE=synthetic-scale`、`TRANSLATION_PROVIDER=disabled` 和专用 `hd_ext_scale_*` 数据库。仅允许本机回环或隔离 Compose 的 `postgres-scale:5432`。连接和员工密钥可各自通过绝对路径的 `DATABASE_URL_FILE`／`AUTH_SECRET_FILE` 提供。密钥文件限所有者读取，不能与对应内联变量并用。CLI 读取进程环境，启动前先配置上述测试环境。以已经单独迁移的空库执行以下命令。

```sh
pnpm --filter @hd/api external:scale-seed --count 1000
pnpm --filter @hd/api external:fx --seed a
pnpm --filter @hd/api external:fx --health
pnpm --filter @hd/api external:scale-bench usd 20 400 --warm
pnpm --filter @hd/api external:sync --seed 1
pnpm --filter @hd/api external:sync --once
```

- 正式合成容量档位为100000／500000，每档使用新库。装载命令报告固定样本、品牌／价格分布及 `usd_toyota_a`、`usd_toyota_b`，对应 Toyota 和 $8000–$17000。合成汇率 A 为 7 CNY／USD，B 为 8 CNY／USD。可切换 `external:fx --seed b` 或 `--seed expired`。同日同组可安全重跑。
- 容量场景支持 `list`、`facets`、`common`、`rare`、`mixed` 和 `usd`。并发值为20／50／100，请求总数在并发值至10000之间。每个路径分别报告成功请求 p50／p95／p99、状态分布、成功数和错误率。测试用访客身份只存在于进程内注入，没有新增对外容量通道。代理链和真实限流通过隔离 HTTPS 另验。
- `EXTERNAL_PUBLIC_CACHE` 可选 `off`、`memory`、`redis`，默认关闭。容量 Redis 使用专用主机、账号及绝对路径的 `EXTERNAL_REDIS_PASSWORD_FILE`，仅允许 `GET/SET` 对 `<namespace>:slot:*`。缓存 TTL 由 `EXTERNAL_CACHE_TTL_MS` 控制，默认5000、最多30000毫秒；`EXTERNAL_CACHE_MAX_LOADS` 默认4、上限20。容量 API 每实例最多128个版本读取，数据库连接仍由 `DB_POOL_MAX` 限制。可在隔离环境读取 `/health/catalog-cache` 的计数。
- `external:sync --run` 持续处理事件。`--seed [generation]` 写入固定33个事件，同一代重复不入队。`--once` 执行一次有限批次。独立池由 `EXTERNAL_SYNC_POOL_MAX` 控制，默认2、范围1–5。轮询空闲间隔由 `EXTERNAL_SYNC_IDLE_MS` 控制，默认1000、范围250–10000毫秒。`--health` 返回 `ready/checkpoint/enqueued_seq`，心跳窗口为30秒。
- `external:trial-fake --seed` 生成固定100条的模拟计划；`--grant <trialId> <characters>` 只写隔离模拟额度；`--run <trialId> [limit]` 使用模拟文本。`--interrupt-after-dispatch` 可用于单独验证中断留账，修复后重跑。脚本输出 `realCalls:0`，不会写公开译文。

真实参考汇率的 `external:fx --refresh` 仅在新建回环预览库 `hd_ext_fx_preview_*`、`NODE_ENV=test`、`EXTERNAL_CATALOG_MODE=synthetic` 和 `EXTERNAL_FX_NETWORK=enabled` 下显式执行。可由隔离调度器每小时尝试，数据库限制滚动24小时最多一次外呼。失败保留原快照且不会延长有效期。页面请求和容量环境均无外呼。`--health` 返回快照及最近尝试状态，`retained` 表示已超过24小时且仍在七天有效期内；不输出汇率。健康命令读到缺失或过期仍正常退出，告警应判断状态。刷新在24小时冷却时正常退出且报告未发起；本次实际刷新失败返回非零退出码。接口与署名见[车辆接口第16节](../../docs/开发/车辆接口.md#16-be-ext-02-目录容量与美元展示)。

### 本地样本库一次性汇率刷新

在联调执行器中沿用样本 API 的私有 `DATABASE_URL` 或 `DATABASE_URL_FILE`，二选一。从仓库根执行：

```sh
NODE_ENV=development HD_DEPLOYMENT_ENV=local EXTERNAL_CATALOG_MODE=disabled \
  TRANSLATION_PROVIDER=disabled EXTERNAL_FX_NETWORK=enabled \
  pnpm --filter @hd/api external:fx --local-preview-refresh
```

目标必须是回环的 `hd_local_preview`，允许通过单个绝对路径的 `?host=` 连接 Unix socket。命令核对连接返回的数据库名后，复用 ExchangeRate-API 及数据库 24 小时额度。缺少 CNY 的响应记为失败。成功的快照由现有公开版本触发器使缓存失效，API 无需重启。若 `attempted=false`，查看 `health.nextAttemptAt` 和现有状态。缺少可用真实快照或本次外呼失败时退出 1，已有快照的有效期保持原值。命令无需设置发布身份。

## REL03 正式读取、SSR回源与额度

REL03增量不改变UX11冻结运行环境。实际main启动必须显式提供`HD_DEPLOYMENT_ENV=production|local|test`和`HD_RELEASE_ID`（40至64位小写commit，或`sha256:`镜像摘要）；缺失报配置错误。只有明确test且缓存关闭的纯测试可以使用稳定未发布默认值。发布身份参与不透明公共版本，恢复库后仍必须按旧流程轮换公共epoch，不能沿用旧缓存命名空间解释旧数据。

正式运行保持`EXTERNAL_CATALOG_MODE=disabled`，以`CATALOG_READ_MODE=staff|combined`单独选择只读员工车或合并既有外部目录，默认staff。`EXTERNAL_SYNC_MODE=off`是唯一允许值，正式模式拒绝批次导入POST；不启动worker、不拉供应商、不导入数据。既有synthetic/synthetic-scale的隔离数据库、网络和翻译关闭护栏保留，不能混用正式PUBLIC_*缓存选项。

`PUBLIC_CATALOG_CACHE=off|memory|redis`默认off。正式TTL默认/上限15000ms，`PUBLIC_CACHE_MAX_LOADS`默认/上限4；L1最多64项、16MiB，单值1MiB。Redis使用固定内部alias`redis`（原生隔离运行可127.0.0.1）、`PUBLIC_REDIS_PORT`默认6379、`PUBLIC_REDIS_USER`和绝对`PUBLIC_REDIS_PASSWORD_FILE`；`PUBLIC_CACHE_NAMESPACE`默认`hd:catalog:production`，可按环境显式设置。Redis服务由OPS设`maxmemory 128mb`和`allkeys-lru`，应用ACL只需GET/SET `<namespace>:slot:*`，不授予CONFIG权限。即使off也进行有界、回源前后DB版本核验并返回stamp，只是不保存DTO。DB断开不返回旧数据；Redis失败最多4路回源，正式模式最多16个等待key，共享原请求3秒期限，满/超时503且过期等待不发起回源；连接/超时/项大小继续有界。

FE/API以私有文件`HD_SSR_SERVICE_SECRET_FILE`共享32–256位可打印ASCII密钥；API同时配置`HD_SSR_SERVICE_PEERS`实际FE socket IP/CIDR，并在`TRUST_PROXY`中只信实际转发链。内部`/internal/public-catalog/`只提供公开GET/版本，公网代理必须拒绝整个前缀，API不能有公网端口。静态`X-HD-SSR-Key`不进入浏览器/日志/缓存；外部公开请求带同名头没有特权。内部数据桶30r/s、burst40、无排队，底层回源4；每SSR请求的version读取仍按可信访客public-json120/min，命中不豁免。多进程扩容前需重新制定共享入口/并发预算，当前服务桶按单API进程。完整路径、TTL与FE用法见车辆接口第19节。

首页的 `vehicle-filters?projection=home-models` 冷查只读取供应商首页车型配对和有效首图到期时间，再计算目录中的精确数量。迁移 `0035_home_model_filter_revision` 将已发布供应商车辆的报告证据、内嵌检测报告及问题标记更新归入全局版本，筛选缓存可继续复用。同一事务另有价格、标签等筛选相关写入时仍同时推进筛选版本。迁移只替换触发器函数，应用代码也可读取迁移前的数据库。

该投影的 5xx 和耗时至少 750 ms 的成功请求含 `homeModelsPhase` 和 `homeModelsStageMs`。用 `requestId` 对齐 `catalogReason` 和耗时。`cache_lookup_or_shared` 包括版本校验、读缓存和等待共享查询，须结合同时段的回源日志判断。阶段耗时仅进入服务日志。

迁移新增`0017_translation_budget.sql`，ready同时核对公共版本与额度单例和新表。须先停旧写入者，再显式迁移、启动新API；不能让旧内存额度进程并行写入。每次provider调用前在PG短事务锁定全局额度、以数据库时间累计过去一小时UTF-16预留并提交；失败、超时、未知结果均不退回，进程重启/engine切换不清零，DB失败则不发外呼。过去25小时以前记录仅在下一次成功预留时清理，不提前释放小时额度。新迁移对过去一小时旧计划的潜在调用分段保守按5000字符预留一小时（明确未尝试/额度拒绝除外），可能暂时阻止新翻译，不能手动清空账本绕过。

同计划/同幂等key恢复继续读持久分段和完成回执，不自动重发未知结果；新计划仍需员工费用确认，账户免费余额/实际费用未知不填0。本轮测试使用fake provider及随机隔离库，包含子进程被SIGKILL后重启，未调用真实Ali、未导入真实车源或部署。迁移后不可直接回退旧内存额度API；先停翻译写入并由OPS按保留数据方案处理。

## EXT06 固定名单正式导入与员工追溯

当前实现支持固定最多300个canonical车源、最多1000个关联来源身份的一次导入和显式追平。没有定时器、daemon或API触发导入按钮。首个canonical代表绑定后不因新任务字典排序改变；来源重新关联须人工核查，人工覆盖仍在原稳定挂牌上。不能把合成测试、历史本地20+200样例迁移成这次正式名单。

迁移顺序为0018审计快照/不可变历史 → 0019持久任务/lease/checkpoint → 0020完整来源/共享原档/媒体分段 → 0021固定canonical代表。先停旧写入器、备份和验证恢复，再显式迁移；启动不会自动迁移。新审计追加触发器会拒绝修改/删除已有历史，旧姓名和diff不回填猜测值。回退二进制前须评估新表和新媒体数量，保留新员工写入，不直接恢复旧备份覆盖新增操作。

`external:ingest` 对应 `node dist/external/ingestion/cli.js`（生产编译产物），支持prepare/catch-up/once/status/recover。使用私有DATABASE_URL_FILE和受限API密钥文件，不把密钥写命令行内容。服务身份是禁用且无登录凭据/会话的chinacarapi-ingestion-worker；触发人须是现有启用管理员，独立保存。部署worker容器初始限制0.5 CPU/512MiB，内部连接池2、网络请求1、入库批次≤200，设置INGESTION_DISK_PATH为实际数据库／暂存所在挂载点，磁盘用量75%或负载紧张时停止后台工作；70%峰值预算由OPS按真实运行测量。

```sh
node dist/external/ingestion/cli.js prepare --package /private/import --job-key ext06-300 --triggered-by EXISTING_ADMIN_ID --key-file /run/secrets/chinacarapi_key
node dist/external/ingestion/cli.js status --job JOB_UUID
node dist/external/ingestion/cli.js catch-up --job JOB_UUID --key-file /run/secrets/chinacarapi_key --max-pages 100
node dist/external/ingestion/cli.js once --job JOB_UUID --key-file /run/secrets/chinacarapi_key --max-batches 100
node dist/external/ingestion/cli.js recover --job JOB_UUID --package /private/import/new-snapshot --triggered-by EXISTING_ADMIN_ID --key-file /run/secrets/chinacarapi_key
```

包内catalog.csv保留供应商原字节；catalog-manifest.json记录version、complete=true、sha256、bytes、rows、sourceCounts、响应x-generated-at规范化的generatedAt、header；identities.json为source/externalId/canonicalId固定名单；documents.jsonl记录identity、kind、locale、observedAt、sourceUpdatedAt、相对path及sha256。raw JSON不改写；bulk多个索引可共享同文件，由BE选当前identity并保存完整原壳。完整性证明不成立拒绝发布；CSV正常结束也不把名单缺失直接当撤回。410恢复限两次，缺失成员留verification_pending，明确新来源证据到达前不能标完成。失败退出1，未完成退出2；确认state=complete且continuous=false，再核raw/canonical/public计数和逐语公开数量。

员工操作历史、轻量摘要、原文历史和公开分段契约见[车辆接口第20节](../../docs/开发/车辆接口.md#20-be-ext06-员工追溯与完整车源分段实施中)。原始shared bulk只在私有档完整保存，单车员工端点不透出其他车辆正文。源内容仅数据，不作为系统指令。原文关联在后续写入时裁剪，保留至少20个版本且不少于90天；无引用blob清理仅提供内部有界函数，未配置自动调度或本轮执行，不在请求中做全库清扫。

### 正式美元报价依赖

生产报价只接受exchange_rate_api真实来源，拒绝synthetic；缺失/过期仍待询，USD筛选不能造价。沿用[提供商公开端点](https://www.exchangerate-api.com/docs/free)，不需要密钥/付费，换算页面须保留来源链接；不对外提供汇率原始数据集。每天最多一次受控尝试，保存供应商asOf、有效期、版本，并与公开缓存失效同事务。

显式环境门禁：NODE_ENV=production、EXTERNAL_CATALOG_MODE=disabled、EXTERNAL_FX_NETWORK=enabled、EXTERNAL_FX_FORMAL_DATABASE精确等于既有库名、HD_RELEASE_ID为正式SHA/镜像digest。配置只用于运维命令；GET和worker不会自动调用汇率服务。

```sh
node dist/external/fx-cli.js --formal-refresh
node dist/external/fx-cli.js --formal-health
```

health须为fresh/retained且source=exchange_rate_api，检查CNY率与expiresAt。实际刷新失败退出非零，即使仍有有效旧报价；health可单独确认retained。失败不会清空仍有效的旧报价，也不会退还24小时请求预算；超过有效期自动待询。原--seed/--refresh测试入口仍限原有合成隔离库，不能对生产seed。以上命令由OPS在已备份、受限环境执行，文档不是实际已执行的证据。

## EXT07 全量及持续同步

EXT07 新增 `external:full-sync`（生产入口 `node dist/external/full-sync/cli.js`），接续正式来源身份与人工覆盖。旧 `external:ingest` 保留固定名单恢复用途，旧 `external:sync` 仍仅合成模式；三者不能同时写同一正式来源。先应用0022任务表、0023压缩原档/公开证据及0024固定容量样本索引迁移；API readiness检查必要表与列，0024索引另由迁移流程确认。新进程不会自行迁移数据库。

```sh
node dist/external/full-sync/cli.js configure --mode continuous --actor EXISTING_ADMIN_ID
node dist/external/full-sync/cli.js status
node dist/external/full-sync/cli.js run --max-ticks 1
node dist/external/full-sync/cli.js serve
node dist/external/full-sync/cli.js control --action pause --version CURRENT_VERSION --actor EXISTING_ADMIN_ID --key IDEMPOTENCY_UUID
```

### 正式清单外补录

先应用签版迁移 0053 和已验证的并发预建索引。生产由 OPS 使用签版 Compose 的 `compose.replay-ops.yaml` 一次性服务 `full-replay-ops` 调用。它用原部署库凭据与非 root 身份，只连接现有数据库内网。保持 profile 默认关闭。按所用正式组合加上该 overlay，用 `run --rm -T --no-deps --pull never`，保留服务定义的入口和权限。

| 操作 | 服务名后的参数 | 只读挂载 |
| --- | --- | --- |
| 核对范围 | `full-sync replay-check --plan /private/replay/plan.json` | 原计划 |
| 创建计划 | `full-sync replay-prepare --actor STAFF_ID --plan /private/replay/plan.json` | 原计划、`/private/replay/capacity.json`、`/private/replay/checked.json` |
| 状态核对 | `full-sync replay-status --replay-id PLAN_UUID` | 仅服务自带的 DB secret |

计划和回执由 OPS 从宿主私有目录以应用 UID 可读的 0600 单行文件只读挂载。`capacity.json` 使用 OPS 计算的原始 `replay-prospective-capacity-v1` 字节，计划的 `capacityReceipt` 保存其 SHA-256。`checked.json` 使用 OPS `check-basis` 生成的 `replay-prewrite-checked-v1`，与同版 `replay-check`、事件集合及原容量证明匹配。实际准备在现行观察与原生回执同时有效时执行，首批最多 25 个精确事件。入口复核已购账号余额覆盖三语与核准重试、预测磁盘占用、同代目标、管理员、worker 围栏和备份门禁。仍由恢复后的唯一 worker 根据新目标的原生容量裁决调度，保留两个同步游标与历史拒绝。

准备操作中断时，先通过原计划 UUID、实际数据库上限和清单目标核对事务结果，再恢复同一版 worker。仅回退官网或 API 时可保留兼容的新版 worker。若要退回旧 worker，按运维回退文件持有发布与备份锁、停止 worker，并验证无活动计划、残留补录工作或未准入占位成员。保留补录表和收据。互斥条件未满足时，保持使用能识别补录代际的 worker。

`configure --mode full` 执行一次全量；`continuous` 在首次全量后继续5分钟增量、每日完整CSV对账、每日账户/字典和7天详情轮巡。`run`有界执行后退出，`serve`持续调度，单进程持有数据库锁78291333；冲突退出75，命令失败1，run未完成2，成功/状态读取0。退出0不是全量完成的证明：须核状态、失败和待补齐计数。管理接口的暂停仅暂停重任务；读取和明确撤回继续工作，恢复不创建任意来源任务。

连续模式优先续跑活动快照。下一次对账以快照启动时间为基准，取完成后的下一个 24 小时时点。错过的时点跳过，完成后至少留出五分钟。对账到期且容量允许时，详情积压和已耗尽重试的单条详情不会延迟新快照。车辆在新快照应用时已标记为出现，或已在最近完成快照标记为出现，轮巡就不会因缺行排队。正常定期、访问和图片到期刷新继续按原代次和重试规则处理。

必要环境：`DATABASE_URL_FILE`、`CHINACARAPI_KEY_FILE` 指向只读私有凭据文件；`FULL_SYNC_ARCHIVE_ROOT` 是新数据盘内的绝对持久目录，不是系统临时目录。进程内部连接池2、网络并发1、总速率至多2请求/秒并持久遵守Retry-After；部署另限制0.5 CPU/512MiB。bulk从500开始，超时/响应过大递归减半，成功分批即入库。原文先压缩共享存档，事件/工作只保存引用；整页持久后才推进接收游标，实际应用独立计数。CSV先流式校验完整性，单次缺行只触发核查；明确撤回优先处理，有效备用来源可接替代表，稳定挂牌ID和人工覆盖不搬移。

容量检查区分CSV暂存与业务详情样本：下载/暂存始终受独立实盘硬限制（默认 70%）；首批最多1万条的三语详情与报告实际完成后才能申请扩量。样本满额等待报告/判定时停止推进CSV快照和获取新身份详情，继续撤回及被增量事件更新的已有样本补齐。进入 `capacity_pending` 后，仅允许SQL筛选为已有样本的详情/报告任务（至多500详情及20报告/轮）及所需当日账户额度刷新；匹配裁决通过后的下一轮恢复新增身份和快照。此路径仍受管理员暂停、实盘硬限制及供应商配额约束，不把报告未查当无报告。

`external_full_sync.capacity_estimate` 仅供内部测量与裁决绑定，不进入公开API。`snapshotId/targetRows` 取最新已完整验证的CSV；`sampleRows/detailSampleRows` 是首批固定样本数，首次放行后新增身份不再加入，撤回不补替身。门槛为CSV目标与1万的较小值。`detailSampleRows=activeDetailSampleRows+withdrawnSampleRows`；撤回单列终态，不计入 `threeLocaleCompleted/reportCompleted/confirmedNoReport`，重新挂牌须重新补齐三语及报告。`distinctProcessed` 是全库取得过详情的身份数，供后续增长时计算真实业务均值，不能一直用1万除增长后的全库大小。

`businessBytes` 是业务关系含索引/TOAST/压缩原文的实占，排除完整SQL暂存关系；`sqlStagingBytes` 单列该暂存表、索引/TOAST。`archiveDirectoryBytes/walBytes` 为观测值，`fixedBytes` 只是三项之和；`csvBytes` 是导出原始大小元数据，不重复加入文件实占。`capacity_baseline.detailSample` 只保存全体非撤回、三语与报告完整的固定样本实测，带成员/状态摘要和来源快照。相同样本后续撤回可复用该历史证据；新CSV须重新裁决，不要求重复采集已完成的同一组样本。`actualBytesPerDetail=businessBytes/distinctProcessed`，`projectedBytesPerDetail` 取当前业务均值与可信历史均值的较大者，`historicalBytesPerDetail` 给出后者。三者仅为实测单价观测，不是整盘峰值；没有128KiB默认值或6倍系数。没有完整样本或有效历史时 `sampleEvidenceSufficient=false`、预测为null。

峰值模型只有OPS的 `hd-ext07-peak-v1` 一套，逐项计当前实占、剩余增长、历史、暂存、WAL、媒体及备份/密文峰值，避免重复固定项。BE 的 `estimatedBytes` 只回显合法且匹配裁决的 `projectedPeakBytes`，不能用BE观测的 `fixedBytes` 再加一次。`FULL_SYNC_CAPACITY_APPROVED_BYTES` 如设置，仅为最终整盘峰值的额外上限，0表示不额外设限；它不能替代裁决或放行样本不足。60%告警由部署监控负责。

### 容量裁决文件与证据绑定

`FULL_SYNC_HEAVY_WORK_PAUSE_PERCENT` 控制 worker 当前实盘暂停线，支持 70 和 80，默认 70。`FULL_SYNC_PROJECTED_PEAK_PAUSE_PERCENT` 控制预测峰值，支持 70、80 和 90，默认与实盘线相同。宿主根配置分别读取 `heavyWorkPausePercent` 和 `projectedPeakPausePercent`，两侧有效门槛必须一致。生产批准的 80/90 配置下，当前实盘达到 80% 或预计峰值达到 90% 均暂停。60% 告警、独立 I/O、备份、绝对字节预算照旧。旧原生回执省略峰值字段时按实盘线读取。宿主使用独立门槛时必须写入 `projectedPeakPausePercent`，旧 worker 会拒绝这种形状。


OPS每60秒有锁测量并原子替换宿主 `/srv/hd-auto/data/full-sync-capacity/decision.json`；整个目录只读挂载至worker的 `/private/capacity`，设置 `FULL_SYNC_CAPACITY_DECISION_FILE=/private/capacity/decision.json`。worker只读，不创建/修改裁决。文件须为私有普通文件（建议0600或0640，禁止组写/其他用户权限和符号链接），不超过64KiB。原子替换目录挂载可让每次读取看到完整的新/旧文件；不能挂载单个被替换的inode。

JSON严格字段：`schemaVersion:1`、`model:"hd-ext07-peak-v1"`、`snapshotId`（UUID）、`targetRows/sampleRows`、`evidenceHash`（64位小写SHA-256）、UTC `measuredAt/expiresAt`、`decision:"allow"|"wait"|"blocked"`、`reason`、`projectedPeakBytes`（证据不足可为null）、`diskTotalBytes/currentUsedBytes`、可选 `heavyWorkPausePercent/projectedPeakPausePercent`、`components`。所有字节/数量是非负安全整数，磁盘总量必须为正且与worker实际盘相同；非null峰值不得小于当前实占。`reason` 严格采用OPS控制器四个大写固定枚举：allow对应 `SYNC_CAPACITY_VERIFIED`，blocked对应 `SYNC_CAPACITY_LIMIT`，wait对应 `SYNC_CAPACITY_INSUFFICIENT_SAMPLE` 或 `SYNC_CAPACITY_WAITING_MEASUREMENT`；未知码、大小写变化和状态不匹配均拒绝。`components` 为至多64项的平面键值，键至多64字符且字母开头，值只接受非负安全整数或至多64字符的小写字母开头的字母/数字/下划线/连字符模型代码，不接收正文、车辆信息、URL或凭据。JSON不接受额外字段。

BE 唯一生成 `evidenceHash`，OPS 原样回写。SQL 按 `source,external_id COLLATE "C"` 取固定样本，最多 10001 行，多一行用于拒绝超量。每个身份 `[source,external_id]` 及容量状态 `[source,external_id,canonical_id,state,sortedLocales,report_state]` 使用 PostgreSQL JSONB 文本、UTF-8 和 SHA-256，再依身份 C 顺序拼接定长摘要并计算 `cohortHash/stateHash`。集合、实际语言和报告状态参与绑定，来源业务序号、任务代次、同状态详情／报告复查时间保留业务用途。外层以仓库 `jsonHash` 对 `{model:"hd-ext07-evidence-v2",snapshotId,targetRows,cohortHash,stateHash,lifecycleEpoch,history}` 计算摘要。`history` 保留原有可信实测基线字段。抽样身份实际撤回或重挂时在同一事务更新持久 `lifecycleEpoch`。更换快照、目标、样本身份、容量状态或生命周期仍需对应裁决。切换本协议及回退到旧版时，worker 先生成匹配本版的新估算再等待 OPS 原样回签，旧哈希在此期间无法放行。

首次披露和恢复放行继续校验真实三语、报告观察及固定样本。新详情仍确认同一在售挂牌有报告，且上一份是实际有时间记录的终态时，保留上一份报告观察，照常排队复查。首次确认、状态不明或重挂后需要重新核实。等待分支先检查当前样本与裁决，报告或三语确实未齐时才进入受限修复。一次物理测量在同一有效绑定下最多复用 30 秒，复用时独立重读裁决文件、时效、当前磁盘和批准预算，保留原物理测量时间。真实状态变化、超过观察期限或可信基线变化会触发重新测量。现场使用原 OPS 峰值公式、配置的实盘门槛和独立备份保护。

裁决最长有效10分钟，未来时差最多60秒；每次重任务前重新读取核对时效、快照和样本绑定，不永久缓存allow。下一每日CSV尚未完整验证时仍绑定上一已验证快照，相关暂存峰值由OPS预留；新CSV验证后立即重新绑定，未取得新裁决不推进业务扩量。只有合法匹配的 allow 且预计峰值和当前真实磁盘占用分别低于各自门槛、未人工暂停且额度可用时才放行。

错误区分：样本/历史不足为 `SYNC_CAPACITY_INSUFFICIENT_SAMPLE`；缺文件、非法JSON、过期、错批次/hash或wait/blocked为 `SYNC_CAPACITY_AWAITING_DECISION`；真实预测或当前磁盘达到各自门槛为 `SYNC_CAPACITY_LIMIT`；额外峰值上限不足为 `SYNC_CAPACITY_BUDGET_CAP`。已有pending阻断一般重任务为 `SYNC_CAPACITY_PENDING`，人工暂停/当前磁盘守卫仍可能返回 `SYNC_HEAVY_PAUSED`。新的匹配allow能自动恢复，无需重启或修改环境。等待期间仍保持上述受控样本修复与撤回。

组合回归 `test/full-sync-capacity-ops.test.ts` 必须在包含BE与OPS控制器的集成版本、提供Python 3的隔离检查环境执行。它直接导入仓库 `deploy/runtime/production/capacity-decision.py` 的纯判定/原子写文件函数，用合成测量生成真实控制器输出，再交BE读取；覆盖allow、70%限制、样本不足和测量失败，不调用生产main/测量器或外部来源。不复制控制器/输出样例，也不在缺少控制器时跳过。测量失败的空绑定/零磁盘结果按等待处理，不能沿用旧allow。

### 原文保留与公开资料

0023替代EXT06的长期原文保留规则：保留当前原文和最近一版历史，历史最多7天；待处理引用、备份点及员工审计证据受保护。已有未压缩内容可读，后台有界压缩，公开请求不解压整份来源。备份必须先保护blob和document引用及CSV归档快照，保留点删除后再释放；归档、数据库与配置须一并恢复。准确备份操作及服务器实测结果由本轮OPS交付，不能以文档视为已执行。

公开API增加卡片投影、排序/出口状态、实际语言名称、完整有效VIN、生产日期依据、直接马力、分页检测与原币价格历史，见[接口第21节](../../docs/开发/车辆接口.md#21-ext07-全量同步与公开资料)。俄语返回英文时如实标contentLocale=en；供应商只给登记天数/over180Days不推断出口资格，缺少明确status保持unknown。AI仍只读取同一公开白名单，不读取原档或数据库连接。

备份引用命令（仅数据库，不调用供应商；reference限160字符的字母、数字、点、下划线、冒号、连字符）：

```sh
node dist/external/full-sync/cli.js archive-pin --reference BACKUP_NAME
node dist/external/full-sync/cli.js archive-release --reference BACKUP_NAME
```

pin保护来源document/blob和未清理CSV快照，与CSV清理共用归档锁；须在备份开始前执行。release只解除指定reference，不删除数据。备份读取与恢复仍由OPS流程执行。

批次运行日志使用 `event=external.full_sync.bulk_attempt`：只含 `source/locale/requestedCount/elapsedMs/responseBytes/resultCode/splitCode`。计时从实际发送开始，不含限速和额度等待；成功字节数取实际响应流，传输失败为null；拆批前失败与成功子批分别记录。日志不含车辆ID、URL、凭据、正文或供应商异常消息，记录失败不会触发重打请求。OPS结合容器内存峰值和持久容量样本判断500及拆批效果，无需额外探测供应商。

## EXT08 已存检测报告重投影

公开字段/语言/分类分页见[车辆接口第22节](../../docs/开发/车辆接口.md#22-ext08-详情摘要与独立检测报告)。0025为现有 `external_vehicle_evidence_sets` 添加轻量overview（summary/conclusions），status增加unknown，增加分类查询索引；旧原文、事实、媒体和来源身份不搬移。详情SQL只选summary及去掉inspection正文的旧详情，不拉取明细表或解析来源原文；独立报告页才按最多100项读取已存白名单。新来源写入会同时更新摘要/明细/版本，摘要变化触发既有公开缓存失效。

既有首万投影通过下列受控命令补齐，须由OPS在备份与0025迁移、新API准备完成后执行；新报告页面验收前确认处理结束。只读本站当前source heads并重建inspection投影，不重新导入车辆、不调用供应商或翻译、不改变库存/员工修订/媒体/价格历史/同步容量控制。每车使用原来源写锁和短事务，可与撤回协作，不会重新发布已撤车/隐藏记录。没有请求时自动补写、全库启动钩子或自动循环。

```sh
node dist/external/inspection-reproject-cli.js --apply --database EXISTING_DATABASE_NAME --limit 25
node dist/external/inspection-reproject-cli.js --apply --database EXISTING_DATABASE_NAME --limit 25 --after PREVIOUS_NEXT_CURSOR
```

读取 `DATABASE_URL_FILE`，命令指定库名必须与实际连接库名一致；生产还要求有效 `HD_RELEASE_ID`。`limit` 默认 25、最大 100，每次处理一批，返回 `{scanned,changed,nextCursor}`。`nextCursor` 非空时继续同一命令，空值表示遍历结束。失败退出 1，已完成的单车事务保留，从同一游标重试即可；重复处理同一内容不会推进版本。候选包含有详情归档的既有范围，以及仍公开且持有报告归档的挂牌。仅有报告归档时，同源绑定和三语投影校验均通过才写入。实际处理数和异常由 OPS 记录。

### 按挂牌暂停无法复核的旧检测

由 OPS 在批准的维护窗口，使用含本次检查的已审 API 成品运行。生产 API 与写入检测的供应商 worker 应使用同一套报告来源绑定校验。先用覆盖对账圈定拟处理的挂牌，核准名单按内部挂牌 UUID 保存。若来自公开编号，使用 `ext-` 后面的 UUID。可重复传 `--listing-id`，单次最多 25 个。此模式不扫描未指定的挂牌，不能与 `--after` 或 `--limit` 共用。

```sh
node dist/external/inspection-reproject-cli.js --apply --database EXISTING_DATABASE_NAME \
  --withhold-unverifiable --listing-id LISTING_UUID
```

在同一批事务内取得供应商写锁，核对挂牌仍公开、现有检测仍可读，并通过当前绑定原档尝试重建。`withheld` 表示报告状态置为 `unavailable` 且版本已变更，私有收据记录语言和更新前后的版本。`rebuildable` 表示可从绑定归档重新投影，应按上述 EXT08 流程另行回补并核对新公开明细。`skipped` 表示该挂牌无适用的已公开检测行。批次错误会回滚，重跑同一名单不重复推进版本。收据仅用于核对，不能作为直接恢复旧公开内容的依据。

暂停只改现有检测状态和版本。保留旧投影行、原始报告、挂牌、价史、员工覆盖和审计。新的摘要与内嵌和分页检测不输出被暂停的旧正文，报告存在标识按独立来源证据保留。提交会失效目录和详情缓存，既存分页游标按 409 从第一页重读。恢复必须等待可核对的同一来源报告并经过现行投影，缺档记录留待人工核对。

本轮受影响检查为contracts/schema及合成fixtures、API类型/构建/OpenAPI、报告投影单测、来源映射深层单测，以及full-sync-http/full-sync-projection/report-evidence/external-catalog数据库回归。检查在服务器准确集成SHA运行，本机未运行应用检查；按已有统一门禁复用结果，不另重复全仓检查。公开OpenAPI生成命令仍为 `pnpm --filter @hd/api openapi`。


## EXT09 双投影与运维守门

新详情只在 `projection=detail-inline-v1&view=localized` 返回有界 `inspectionInline` 与统一 `configurationInline`；无 projection 保持原 strict DTO 和数据库存储形状。完整统计沿用 `inspectionSummary`；正常明细数不是全报告正常检查数。接口定义见车辆接口 EXT09 节。实现读取已有投影，不补抓/翻译，无需重写旧 overview。

受控部署设置 `API_SERVING_MODE_FILE=/run/hd-slot/mode`。挂载目录（不单独绑定旧 inode），文件600权限，原子替换内容 `candidate`、`draining` 或 `active`；不可读/无效为candidate。未配置保持旧单槽active。非active拒绝所有非GET/HEAD以及全部auth/admin请求，包括可能续期的会话读取；拒绝早于鉴权、请求体解析及收费调用。`GET /health/serving` 的 `{mode,inFlight}` 统计已接纳的副作用请求，handler真正结束才减。先旧槽draining等0，再新槽active，不能两槽同时active；该门不代替OPS唯一writer编排。active保留公开访问热度写入并纳入inFlight；candidate/draining跳过该写入，非active缩略图请求读取原图，派生Redis缓存允许正常写入。worker仍单实例，不修改暂停状态。

迁移0026创建持久 `backup_gc_leases`。在线备份先执行 `node dist/backup-lease-cli.js acquire --reference backup:<唯一任务>`，成功后才创建pg_dump快照并归档媒体/原档；完成或明确中止后 `release --reference`。CLI使用既有DATABASE_URL或DATABASE_URL_FILE，引用不含秘密。无自动过期、幂等、只释放本reference；多引用存在时任一个均阻止GC。PG锁78291335在acquire与所有物理清理之间串行；人工媒体删除仍逻辑生效，文件等release后下次cleanup再删。媒体purge/cleanup、原档滚动清理/维护、CSV压缩后原件删除及过期CSV清理均遵守同锁；备份期间压缩完成但不可删除时保留原路径，后续重试。先更新所有执行GC的API和worker，再启用在线备份；旧版本不识别新保护。恢复的备份中包含其lease，隔离恢复验证需显式释放对应引用，生产lease不可误删。

OPS容量模型同时接受 `hd-ext07-peak-v1` 和 `hd-ext09-daily-two-v1`，样本绑定、10分钟有效期、70%硬上限与预算校验不变。本轮应用验证由OPS服务器隔离执行，本机仅编辑和Git静态检查。


## 本地持久真实样本

`pnpm --filter @hd/api external:local-preview --package <私有抓取包绝对路径>` 复用现有来源适配器，把固定名单的已抓取详情/报告写入专用 `hd_local_preview`。只允许 `NODE_ENV=development`、`HD_DEPLOYMENT_ENV=local`、回环数据库（可使用绝对路径 Unix socket）和关闭翻译；不会下载 CSV、调用供应商或启动同步 worker。

包内 `selection.json` 保存 `version:1`、固定 `batchKey:local-real-*`、最多200个 `{source,externalId}`；`documents.jsonl` 沿用来源快照加载器的相对文件路径和 SHA-256 校验。原文、数据库、凭据与媒体保留在 Git 忽略的私有目录。重放相同包复用车辆ID与回执，保留员工覆盖；旧抓取跳过，撤车立即隐藏。缺少三语详情的在售记录计入 `missing`，不伪造补全。原文响应按哈希去重，整个导入事务失败则回滚。

导入输出的 `selected/applied/unchanged/missing/withdrawn/stale` 是处理统计，`publicIds` 是本次有效在售来源记录，最终语言可见数量应读取公开目录/筛选接口。固定名单不得用同一批次名替换。实际样本、刷新时间、启动/停止与联调交接仅记录在根工作树 `docs/private/local-preview/README.md`；环境与进程按交接恢复，不能重建或清空旧库。

### 按车型准备行情报价投影

0058 添加可重建的三张窄表。生产延用延期 0050 的账本时，由发布负责人按准确 0057 账本执行 `dist/db/migrate.js --apply-market-quote-projection`。先更新运行中的首方备份和恢复助手，使用带锁超时的迁移。迁移只建结构，成功时没有任何车型启用。旧 API 和正常同步可继续使用原查询与原写入入口。

在已核对环境和数据库的正式 API 镜像内运行 `dist/market-prices/projection-maintenance.js`，使用现有迁移服务的私网连接和凭据。命令使用以下参数。

```text
begin --make MAKE --model MODEL --database DATABASE
seed --make MAKE --model MODEL --database DATABASE --generation UUID
step --make MAKE --model MODEL --database DATABASE --generation UUID [--batch-size 1..128]
status --make MAKE --model MODEL --database DATABASE
activate --make MAKE --model MODEL --database DATABASE --generation UUID
disable --make MAKE --model MODEL --database DATABASE --generation UUID
```

`begin` 返回代号。重复 `seed` 到 `filling`，每次按车型索引取至多 256 个现有挂牌 ID。重复 `step` 到 `verified`，每批核证至多 128 个挂牌的轻量字段。同一流程可按代号继续，退出 75 表示原同步写入锁正在使用，按原资源节奏后移。每批保持 1.2 秒语句、3 秒事务和 220 毫秒锁上限。默认批量 128，可在已核对同代状态并经过原磁盘和 I/O 检查后，逐次手工以 32、8 或更小批量续跑。若步骤内语句被 PostgreSQL 取消，标准错误给出 `status:"query-cancelled"`、`phase`（select、refresh、verify 或 finish）和 `batchSize`，退出 1。失败事务不提交报价、待办移除或进度变化。退出 75 仍专用于原同步写入锁忙。最小批次仍被取消时停止并核对现场。只准备已定位的车型，不启动第二个同步进程，也不取得供应商详情。

`activate` 需要已核完成的代号。在同一只读快照比对完整样本和极值，并测量无应用缓存的真实读和同步负载后逐车型启用。其它车型、未就绪或已停用代次使用准确的旧查询。已缓存统计最多保留 10 分钟，极值车辆和汇率仍用当次真实公开状态复核。紧急回退可运行同代 `disable`，并保留 0058 账本和新版备份助手。重复停用可分批清理遗留队列。首方恢复默认没有已启用车型，再按需要重建。


### 登记高成本目录关键词

`PUBLIC_KEYWORD_TERM_POSTINGS` 默认关闭。0061 迁移创建空的词条与成员表，接受已核对的 0060 账本，兼容 0050 延期与完成。带延期的环境使用 `pnpm --filter @hd/api db:migrate --apply-keyword-term-postings`。应用启动不会建表、注册词或回填。

确认现有 0054／0060 对应投影就绪后，由有迁移者权限的受控数据库作业注册词条并留存词条编号。一次最多登记 24 个。英文和俄文使用满足现有最短长度规则的字面词，中文 0060 路径使用两个汉字。公开目录在没有额外筛选时可复用已验证词条的精确总数，支持不同排序、深页和游标。按最新发布排序可同时使用有序成员取页；价格、里程等排序继续使用对应事实排序。英俄词条搭配价格或里程区间时，计数将成员关联到当前可见车辆事实再应用全部条件。未登记词、无读取权限或未就绪的投影沿用可用的精确字面查询。员工车的顺序、展示币种和浏览缓存有效期沿用原规则。

| 操作 | SQL |
| --- | --- |
| 开始维护 | `SELECT public.begin_external_keyword_term_postings('en','example term')` |
| 推进一次回填或验证 | `SELECT public.advance_external_keyword_term_postings(词条编号,128)` |
| 停止公开读取 | `SELECT public.disable_external_keyword_term_postings(词条编号)` |
| 分批清理停用词条 | `SELECT public.cleanup_external_keyword_term_postings(词条编号,128)` |

按独立短事务执行每步。沿用供应商写锁和资源护栏，维护作业设置 200 毫秒锁、1.2 秒语句及 3 秒事务预算。遇写入竞争或资源不足，保留游标并进入下个合规窗口。推进返回 `ready` 前走现有精确查询。启用应用配置前验证新表读取权限、现役 worker 写入触发器、生产备份范围和旧应用回退。停用词条立即切回原读法，数据按批清理。出现有误的公开缓存时使用既有紧急缓存屏障和代际失效流程。

### 广告来源统计

`ANALYTICS_AD_SOURCES_ENABLED` 默认关闭。空库沿用普通迁移，现有 0062 数据库可执行 `pnpm --filter @hd/api db:migrate --apply-ad-sources`，兼容已延期或已完成的 0050。0063 创建空表，无历史回填。启用后复用现有可信 IP 到站入口、密钥和同源上报。停用时旧统计继续服务，广告摘要按原有周期清理。

- 可信网关向 `POST /internal/analytics/ip-visits` 的成功 HTML 文档事件传可选 `adCode`，小时封存传可选 `adStatus`。广告码为 `S00` 至 `S99`。收到 `204` 和 `X-HD-Analytics-Ad-Source: accepted` 才确认广告已处理。缺少回执、开启或中断涉及的小时应标为 `partial`。同一 IP、同一广告滚动 60 分钟仅计一次，重复请求不续期。不同广告单独计数。
- `POST /api/v1/analytics/events` 的车辆详情浏览和 `POST /api/v1/analytics/contact-count` 的实际联系可携带同一可选 `adCode`，沿用原有资格、去重和权限。不接受完整地址或外部广告追踪标识。
- 管理员 `GET /api/v1/admin/analytics/ad-sources?startDate=YYYY-MM-DD&endDate=YYYY-MM-DD` 返回北京时间日期范围内的广告计数。两端日期包含在内，最多 90 天。只有所选范围的网关到站覆盖完整时，缺项才可显示为到站 0。详情和联系的缺项为 `null`，表示未观察到计数。
- 广告汇总保留最近 90 个北京时间日期。去重只保留密钥摘要和必要时间，摘要经过两分钟允许迟到窗口后清理，逻辑备份只保留汇总和表结构。

素材版新增 `S0_video` 至 `S99_video`。例如 `S09_video` 和 `s9_VIDEO` 规范化为 `S9_video`，与原 `S09` 分别去重和统计。同一管理员接口加 `view=creative` 读取全部原编号和素材，最多 200 项。无 `view` 的旧请求保持原编号、字段和 100 项上限。原小时封存无法证明视频素材已采集，素材视图仅返回部分覆盖或未采集。未知到站数和素材采集起始时间均为 `null`。

已有准确 0063 的数据库运行 `pnpm --filter @hd/api db:migrate --apply-ad-creative`。0064 只创建视频素材日聚合表，兼容 0050 已完成与延期，无历史回填。先迁移、启用新版备份和 API，再启用网关及官网的视频码。回退时先停止发送新视频码，保留 0064，旧 API 仍可读原报表。持续使用旧 API 时，由新版保留清理负责新聚合表。

## 目录查询的可重建投影

迁移 0065 创建车型款型和代系的三语成员，0066 创建英俄通用词典和有序成员。两者从空表开始。可复用既有发布及资源门禁，对于仍延期 0050 的账本，分别使用 `db:migrate --apply-variant-scopes`、`db:migrate --apply-dictionary-postings`。迁移和数据就绪是两个独立步骤。

**车型范围。** 维护连接绑定品牌 ID、车型 ID 及本次登记的 UUID。下面是一笔事务；位置参数由调用方绑定。先传 `start`，再逐笔传 `step`，以数据库返回的 `ready` 为准。观察 `external_variant_scopes` 中的阶段及游标。批量为 1–128，写入繁忙、磁盘受限或备份期间暂停，后续使用同一个 UUID 继续。额外过滤条件和未登记车型沿用原版聚合。

```sql
BEGIN;
SET TRANSACTION ISOLATION LEVEL READ COMMITTED;
SET LOCAL statement_timeout = '1200ms';
SELECT public.maintain_external_variant_scope($1, $2, $3, $4::uuid, $5);
COMMIT;
```

**通用词典。** 从同版仓库根运行 `pnpm --filter @hd/api exec node --import tsx ../../scripts/catalog/export-search-dictionary.ts`，将标准输出保存为拼写 JSON。每个语言使用独立的世代 UUID。API 编译产物中的 `dist/external/dictionary-postings-maintenance.js` 提供 `start --locale en --generation <uuid> --dictionary <absolute-path>`、`step --locale en --generation <uuid> --batch-size 32` 和 `status --locale en`；俄语使用 `ru`。经原文本校验的真实字面匹配才入表。启用依赖现有 `PUBLIC_KEYWORD_TERM_POSTINGS` 和相应语言源投影已就绪。可观察 `external_dictionary_state.phase/after_id/disabled_reason`，核对词典外、结构化条件、缺失权限及未就绪时的原查询。生成文件只包含词条，车辆资料留在数据库。

**回退及备份。** 款型同代调用 `disable` 再分批 `cleanup`；词典同代使用 `disable` 再分批 `clean`。原位维护只能按行清理，以便已开始的读取仍能完成。更换词库须先清完旧代成员，然后以新 UUID 重新构建。五张派生表分别为 `external_variant_scopes`、`external_variant_members`、`external_dictionary_state`、`external_dictionary_terms` 和 `external_dictionary_members`。首方备份恢复需保留 DDL，排除上述表数据；全备恢复应核查就绪标志、计数和权限。增加写入和容量由被实际收录的车型、词条与数据分布决定，按签版同窗测量后再启用。

### 自录车目录筛选

0067 只保存自录发布修订中的目录字段。库存状态、撤车和发布时间始终取当前车辆行；卡片内容取当前发布快照。已配置旧 0050 延期的环境通过 `db:migrate --apply-staff-catalog` 应用迁移。新发布、稍后写入的发布翻译与各自的目录字段在同一事务保存；原公开接口可在缺少精简记录时读取对应修订。只读数据库账号需对 `staff_catalog_publications` 和 `staff_catalog_localizations` 有 SELECT 权限才能使用精简查询。

历史自录车可按车辆主键分批准备。维护账号每批独立执行下列事务，首批传 NULL，再传上一批已提交的 `next_vehicle`，遇到 `examined = 0` 结束。允许的每批大小为 1–128。超时可用原游标重试。保留首方备份中的两张表及其外键，已填充行不会在重试时重复写入；应用回退后旧版本仍可使用原发布记录。

```sql
BEGIN;
SET LOCAL lock_timeout = '200ms';
SET LOCAL statement_timeout = '1200ms';
SELECT * FROM public.fill_staff_catalog_inputs(NULL::uuid, 32);
COMMIT;
```

### 按语种核验的字面计数

0068 建立两个空表。若账本仍延期 0050，使用 `db:migrate --apply-literal-groups`。日常查询只读，通过 `PUBLIC_LITERAL_GROUPS` 和相应语言的已核搜索投影选择读取路径。未启用、压缩率不足、数据重置、缺少读取权限或核对失败时，目录继续从可用的原始路径计算准确结果。

维护账号可运行 `node dist/external/literal-groups-maintenance.js status --locale en` 查看阶段、游标、源行数、组数、字节数和停用原因。同一语种用一个 UUID 执行 `start --locale en --generation <uuid>`，再逐次执行 `step --locale en --generation <uuid> --batch-size 128`。每次只处理 1–512 项，独立事务受 200 ms 锁等待和 1.2 秒语句限制。暂停后使用原 UUID 和已提交的游标继续。每个语种分别累计、正向核对并反向核对，原词及其品牌车型须逐字相同才计入同组。常规价格和库存可见性仍在读请求所在的数据库快照内核对。

每个语种最多 50,000 组，键逻辑大小累计 32 MiB，单键最多 8 KiB；每组平均至少代表四条源记录才允许读取。阈值约束的是逻辑数据；磁盘、索引及 WAL 另按实际采样。可用 `disable --locale en --generation <uuid>` 立即停用，再按批执行 `clean --locale en --generation <uuid> --batch-size 128` 至状态为空。API 只需已就绪视图的读取权限。首方备份保留 DDL 并排除 `external_literal_group_state` 和 `external_literal_groups` 的数据。全量恢复应核验源投影与该语言状态后决定启用。

### 目录搜索块与同步

0069 为已发布供应商车的浅分页关键词查询提供可选读模型。公开 API 的字段、筛选、分页和汇率约定沿用原接口。已装 0067 或 0068 的库可按准确账本运行 `node dist/db/migrate.js --apply-catalog-read-blocks`。0067 可以直接升至 0069。旧实验 0068 的分组读取由 `PUBLIC_LITERAL_GROUPS` 单独控制，默认关闭。

在已完成 0069 的库运行 `node dist/db/migrate.js --apply-catalog-block-predecessors` 可升级至 0070。迁移只扩展各块的变更记录。此后的每次提交在原事务保存前序记录，同一事务内的多次写入合并。读取时最多向前核对三个连续事务，按车辆身份去重，然后在本次请求的同一数据库快照读取当前公开事实。一次最多核对 64 个块，每个块的全局或单语记录各最多 32 个不同身份，整次请求最多 128 个。遇到版本断档、超额或目录代次变化时，仍用原目录 SQL。

运行回退可沿用原 API 和数据库读函数的既有参数、返回字段。保留 0070 的记录触发器随源写入运行。若需要停用记录，可走原分块跟踪开关，重新启用时取得新代次并按原流程更新文件。历史已丢弃的变更只能通过更新文件重新取得完整覆盖。 单独清空版本表会使跟踪失效。如果有查询正在使用原文件，数据库会撤销本次清空并返回 55P03，维护者应在空闲时重试。

维护命令为 `node dist/external/catalog-block-maintenance.js`。生产由运维在磁盘、I/O 和备份租约允许的时段运行。使用本地专属数据目录，维护进程挂载可写，API 挂载只读。准备目录时配置绝对路径 `PUBLIC_CATALOG_BLOCK_ROOT` 和最低保留字节数 `CATALOG_BLOCK_MIN_FREE_BYTES`。目录文件按语言和 UUID 范围划分，共 1024 块。维护进程将每块的公开检索字段、排序事实和顺序写成对齐的二进制 `.facts`。独立的 `.usd` 文件绑定事实摘要及准确汇率，供美元排序和筛选使用。API 检查长度、摘要和顺序后直接读取字节视图。

| 操作 | 参数 |
| --- | --- |
| 读取状态和当前代号 | `status` |
| 开启变更记录 | `enable --expected-epoch <当前UUID>` |
| 批量更新分散的变化桶 | `refresh-dirty --expected-epoch <当前UUID> --locale en --start-bucket 0 --count 32` |
| 在一次维护机会内依次更新指定语种 | `refresh-dirty-round --expected-epoch <当前UUID> --lanes en:0,ru:0,zh:0 --count 32` |
| 定位当前变更或更换汇率附件 | `plan-dirty` 或 `refresh-fx`，参数与下行相同 |
| 查看或生成指定范围 | `plan` 或 `refresh`，后接 `--expected-epoch <UUID> --locale en --start-bucket 0 --count 32` |
| 退回原查询 | `disable --expected-epoch <当前UUID>` |

每次推进 1–32 个桶。遇到容量、锁或语句时限，按回执 `nextBucket` 恢复。关闭和重新开启会换代。API 对较新语种资料、改价、撤回按当前只读事务核验；可证明同一代的最多 64 个变化桶和 128 个身份时，仅重查相应身份并合并计数、顺序和编号。超过预算、版本跨越、文件损坏或内存不足时使用原查询。把 `plan-dirty` 返回的事实或汇率范围交给 `refresh` 或 `refresh-fx`。本地版本索引用于发现待做的工作，公开结果仍须在请求事务中核对。更新文件通过原子替换交付。紧急隐藏继续使用现行缓存屏障。

启用读取还需配置 `PUBLIC_CATALOG_BLOCK_MAX_MIB` 和 `PUBLIC_CATALOG_BLOCK_HOST_SPARE_MIB`。前者限制每个 API 进程的分块用量。后者须从宿主可用内存扣除两个 API 的实测基础峰值及其他在途负载与保留量，再填可专用于本功能的余额。`PUBLIC_CATALOG_BLOCK_HOST_SLOTS` 默认 2。仅在另一槽运行无分块旧版或已关闭分块且已核实独占余量时设为 1。按实际部署可用 `PUBLIC_CATALOG_BLOCK_LOCALES=zh,en,ru` 限定载入语种。启动前验证各槽的块预算及 64 MiB 进程余量，运行中核验 RSS 和可用内存。内存拒绝后，管理指令须得到实际释放回执；无法确认时终止计算线程，并通过原 SQL 服务。请以完整 API 与实际输入测准，单块数据字节数无法推算进程峰值。隔离容量模式的既有 `/health/catalog-cache` 额外显示 `readBlocks` 的载入数、预算拒绝语言、尝试、命中、变化桶与身份、局部合并及回原查询次数。原 4 个回源名额、数据库连接数和请求截止时间继续生效。

后台运行 `refresh-dirty` 时，从指定桶开始环绕一周，最多选择 32 个需更新的桶。每组最多 8 个桶，在同一个只读快照核对两个版本标记和汇率。可确认变更的桶沿用原文件的公开行，只替换数据库确认的变化身份。原文件损坏、语言资料不全或历史断档时，单独回读受影响的桶。命令返回实际选中的 `plannedBuckets`、完成写入的 `updatedBuckets` 和续跑位置 `nextBucket`。完成一次环查时续跑位置为 null。磁盘或时间到限时从回执位置续跑，索引未落盘时从原起点复核。每次调用共享 8 秒工作预算，已开始的文件持久化需要等待收尾。

文件写完后，API 计算线程仍须实际载入该版本。每个公开请求在自身事务中核对已装入的版本和汇率，后台多批处理不会扩大单次前台核证的范围。该命令沿用现有维护锁与磁盘条件，无新增数据库迁移。运行频率和语种轮换由运维按实际每窗新增及完成的桶数确定。

已登记的概览附件遇到空间限制时，`overviewPendingBuckets` 列出仍须补齐的桶。事实与美元文件可先完成。下一轮经过这些桶时会重查并补写附件。重启后同样从已落盘文件和当前数据库版本核对。

多语维护指令按 `--lanes` 的顺序处理一至三个不同语种。每个语种有自己的起始桶与数量上限，整轮共享一次维护锁和 8 秒截止时间。顶层 `results` 按顺序列出实际尝试的语种。调用方按各自的 `nextBucket` 保存进度，遇到 null 时从 0 开始下一轮，未尝试的语种保留原游标。每个维护机会轮换首个语种。忙、时间到限或磁盘保护时，沿用原退避与宿主 I/O 检查。

美元附件临时不可读时，已核验的车辆事实仍可用于人民币查询。后台按桶合并失败记录，至少等待 30 秒后重试同一份文件，每 5 秒最多安排 8 桶。页内读取的数据库快照若遇到同语言目录内容在内存中被替换或释放，会在原事务内重新走 SQL。内部指标 `readBlocks.fileRetries` 为待重试桶数，`control.residentBytes` 为线程保留块字节数，`processRssBytes` 为整个 API 进程当前驻留字节数。

API 运行账号只需执行 `catalog_block_manifest(text)`、`read_catalog_block_delta(text,uuid,jsonb)` 及原有公开来源读取权限。维护账号另需访问状态和版本、按桶读页和受控切换函数。首方备份保留两张派生状态表的结构，排除表数据及可重建分块文件。恢复后在接流前切换至新的关闭代号并重新准备文件。首方恢复若状态表为空，可先运行 `disable --expected-epoch absent`。旧 API 仍可按原公开查询运行。
