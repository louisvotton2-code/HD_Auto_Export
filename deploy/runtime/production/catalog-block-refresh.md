# 0069 目录块保养单次任务

宿主脚本、选择器及两个 systemd 文件随版本交付。`AUTOMATION_INTEGRATED=False` 将带写入的自动调度保持关闭，直至生产的所有有效写入口和中断恢复验收。固定导入同目录 `catalog_block_refresh_step.step`。只运行签版 Compose 独立 `catalog-block-ops`，命令面只接受 `plan-dirty`、`refresh`、`refresh-fx` 及已登记语种的 `refresh-overview`。每次最多三条 CLI，每次规划最多返回 8 个候选、每次写最多 4 桶。有界维护入口遵循同版审查，不含启用、停用或迁移。

模板假设当班 OPS 核实 `/srv/hd-auto/staging/gateway/{release-build.lock,release.lock}` 及 `/srv/hd-auto/backups/ext07/routine.lock` 为实际生效的原锁，且都已创建。脚本按原顺序非阻塞领取，检查原锁 inode。与切流或备份撞锁的轮次即让路。DB 检查复用原 PostgreSQL 容器本地 `psql -U postgres` 的只读事务，锁超时 200ms、语句上限 1.2 秒。无供应商凭据、无第二个供应商进程。唯一同步租约、最后已闭合增量、收／应用差距、已到期急用详情及空备份租约都实时核对。首个生产评估须验证急用详情存在性条件走 `external_full_work_due` 索引。

`/etc/hd-auto/catalog-block-refresh.json` 由原 OPS 手工生成、root 所有、0600。字段须绑定实际配置，不能从示例推断。

| 字段 | 证据 |
| --- | --- |
| `release`, `apiImage`, `apiId`, `workerRevision`, `workerId`, `postgresId` | 实际 active-release 中 API 与唯一 worker 的身份、完整容器 ID、Linux/amd64 已验证镜像 ID |
| `database`, `epoch`, `blockRoot`, `dataVolumeUuid`, `dataFsRoot`, `uid`, `gid` | 已验证现役数据库、同一 epoch、生产数据盘专用块根及实际 UUID、`findmnt` 的真实 `FSROOT`、应用 UID/GID。API 只读挂载同一路径。`FSROOT` 可能是子目录，需要读当前挂载 |
| `composeFiles`, `composeEnvFile` | 原生产 Compose 文件名按生效顺序列出，最后一个是 `compose.catalog-block-ops.yaml`。环境文件在已验证的 staging 或 secrets 路径 |
| `filesSourceSha256`, `maintenanceSourceSha256`, `overviewImageSourceSha256` | 同一签版的 `catalog-block-files.ts`、`catalog-block-maintenance.ts`、`catalog-block-image.ts` 源码摘要，分别约束每文件 2 MiB、每索引 256 KiB 和每概览文件 2 KiB |
| `overviewLocales` | 可选数组，缺省为空。只有首次同代附件已逐桶核实且通过代表性查询的语种才登记。首次准备按语种、下一桶与当时准入小批推进 [`ext09-release.md`](ext09-release.md) |
| `minFreeBytes`, `otherPeakBytes` | 已批准的剩余空间下限和同窗其它写入上界，需计入正常增量与 WAL。已有现役、回退、备份的实际占用直接计入 `statvfs` |
| `maxApplyGap`, `maxTerminalAgeSeconds` | 本版要求收件／应用差距为零，同时核对同步启用。OPS 按生产五分钟增量实测批准终页时效，触线立即让路 |

每条 CLI 前重新检查现役和 worker 身份、系统盘发布门槛、数据盘 UUID 与 `FSROOT`、实占与余量、命令桶数的增量写上界，以及连续两个 2 秒独立 I/O 窗。控制和块目录须解析到同一个实际挂载，盘内另一个同 UUID 的子挂载不能满足检查。每次读取 `/etc/hd-auto/capacity.json` 和 worker 生效的实际 80%／预计 90%。60% 为告警。每次采用当前数据设备的 busy≤60%、队列≤4。租约和同步优先条件来自实时只读查询。检查渲染配置和实际维护容器的 0.5 核、384 MiB、PIDs 48 和只读根；仅专用块目录可写。每日备份需留出已知启动窗口，从原生 systemd D-Bus 定时器读取下一次时间。定时器未在等待或距其下一次不足 180 秒时维护让路，避免例行备份撞到持锁的维护轮。

控制状态目录 `/srv/hd-auto/data/catalog-block-refresh-control` 由原 OPS 预建为 root 0700。首轮经正常维护准入并锁定数据库及世代后，由 OPS 在原锁内初始化 root 0600 `resume.json`，内容包括 `database`、`epoch`、`cursors` 的 `zh/en/ru` 三个零值、`nextLocale` 的 `zh` 与 `staleEpoch` 的 `false`。后续继续同一文件，缺失、损坏或世代变化留现场，不自动从零启动。服务和 timer 检查 root 0600 标记 `/etc/hd-auto/catalog-block-refresh.enabled`，内容为 `catalog-block-refresh-v1`。仅装模板或创建标记不会解除当前的硬门。维护容器使用与在用 API 一致的只读数据库秘密文件和现役内部网络。

已登记语种先处理事实和美元。提交可能写事实的范围前，先把涉及的概览桶持久记入该语种的 `overviewPending`，接到准确事实回执才从本次候选中去掉无需补修的项。先前待办仍凭 `refresh-overview` 的同代完整回执逐桶核销。停止、超时或磁盘不足使待办保留。先用准入的手工事实修复处理 `facts_required`，再恢复对应附件。首次正式登记之前的未知缺件仍由完整的同代验真发现。本轮仍使用原写入额度，待修概览在事实和美元之后分享其余命令名额。

若已登记语种的 `.registered-epoch` 缺失或指向另一代次，先在同一组锁内把该语种待核的桶持久记全，保留原游标与已有待办。普通事实回执继续推进事实，但不能核销这份待办。已核的 `refresh-overview` 才能补登记并逐批核销。每次从该语种目录读取事实、美元或写入前复核它属于已绑定的数据挂载，概览目录使用同一检查。软链接、异地挂载或登记文件身份异常会暂停本轮。回退到旧维护器时，先暂停定时器并保留新版续跑记录，按对账流程接回，不重置游标或丢弃 `overviewPending`。

## 共同中断保护与启用阻塞

持原三把锁时，在 Compose 有机会向 Docker 发出写容器请求前，独占创建并同步 `/srv/hd-auto/data/catalog-block-refresh-control/inflight.json`，同步文件及父目录。每个批次使用独立随机名称和标签，取消 Compose 自动删除。正常退出后，由仍持锁的启动器确认同一 Docker daemon 调用身份、唯一实际容器 ID、标签、命令、状态 `exited` 与退出码，精确删除并验证后才清标记，最后同步父目录。

超时或可捕获中断先终止整个 Compose 进程组，再收拾已证明归属的容器。若当前未见容器，Docker 仍可能稍后创建，标记必须留存。超时即使已证明精确移除，仍保留可对账标记。进程被强制终止、daemon 重启、查询失败、发现多个 ID、退出或删除不确定时，同样保留。事后只能在原锁内由 OPS 与 daemon/容器的原始事件及精确 ID 对账。不得依据名称空查或持锁进程已死清除标记。恢复脚本或 timer 不自动推进未知结果的游标。

同一标记接入 `storage-alert.py --release-gate`、`routine-backup.py`、以及生产例行归档的 `verify-first-party-restore.py --finalize`。后两者在例行备份锁内检查。应用准备、切流和回退共用既有发布与备份锁。对独立应用槽、所有成品接收器、手工迁移和维护、以及历史槽冷停／恢复和镜像回收，须另核实际入口在第一次变更前、原锁内检查持久标记。已退役入口保留排除证据。正常官网及唯一同步进程继续运行。

正式启用前必须按实际 `systemctl show` 和最终签版的部署入口，把共同保护覆盖到现役与回退调用到的有效脚本、宿主备份服务以及其它会占用同一数据盘的签版接收器。用真机外的中断及守门测试证明覆盖后，才可在同版独审下移除 `AUTOMATION_INTEGRATED=False`。当前未验证这些实际调用，也未安装服务。硬禁启继续保留。

在 `deploy/runtime` 运行 `python3 -B -m unittest test_catalog_block_refresh_host test_catalog_block_refresh_step test_routine_backup`。这些定向用例通过 Mock 与纯选择器检查入口和持久状态，无需在宿主开启 systemd、Docker 或 PostgreSQL。
