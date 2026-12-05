# 0069 目录块保养单次任务

宿主脚本、选择器、共同检查模块和两个 systemd 文件随版本交付。自动写入默认关闭。正常轮次使用签版 Compose 独立 `catalog-block-ops`，执行一次 `refresh-dirty-round --expected-epoch <uuid> --lanes <三语及各自游标> --count 32 --operation-id <32位十六进制操作号>`。操作号由宿主在派发前生成。三语共用一个连接、一把维护租约和八秒预算，每语种最多处理 32 个桶，按最坏 96 桶预留实际写入。至少一个语种已记录处理计划时轮换首语种。独立的概览修复轮次只执行一次 `refresh-overview`，最多 4 桶。两个轮次均使用同一个宿主检查和单次容器，不在同一个轮次补发单语命令。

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

每条 CLI 前重新检查现役和 worker 身份、系统盘发布门槛、数据盘 UUID 与 `FSROOT`、实占与余量、全部可能写入的桶数上界，以及连续两个 2 秒独立 I/O 窗。控制、块根、涉及语种的事实及美元目录、概览目录须解析到同一个实际挂载，盘内另一个同 UUID 的子挂载不能满足检查。每次读取 `/etc/hd-auto/capacity.json` 和 worker 生效的实际 80%／预计 90%。60% 为告警。每次采用当前数据设备的 busy≤60%、队列≤4。租约和同步优先条件来自实时只读查询。检查渲染配置和实际维护容器的 0.5 核、384 MiB、PIDs 48 和只读根；仅专用块目录可写。每日备份需留出已知启动窗口，从原生 systemd D-Bus 定时器读取下一次时间。定时器未在等待或距其下一次不足 180 秒时维护让路，避免例行备份撞到持锁的维护轮。

首次安装保护时，在旧备份及发布锁内用签版宿主运行 `bind-volume <数据卷实际UUID> <实际FSROOT>`。它建立 root 0700 状态目录 `/srv/hd-auto/data/catalog-block-refresh-control`，并在系统盘 `/etc/hd-auto/catalog-block-fence-volume.json` 保存卷、子路径与目录 inode。确认绑定后才切换备份及发布调用器。此后所有受保护操作核对数据挂载和状态目录属于同一挂载 ID，目录丢失或被遮盖会暂停。首轮经正常维护准入并锁定数据库及世代后，在原锁内初始化 root 0600 `resume.json`，包括 `database`、`epoch`、`cursors` 的 `zh/en/ru` 三个零值、`nextLocale` 的 `zh` 与 `staleEpoch` 的 `false`。后续继续同一文件，缺失、损坏或世代变化留现场。定时入口还须检查同版受审操作器及 root 0600 的 `/etc/hd-auto/catalog-block-refresh.enabled`。

维护容器在原数据库租约内，在块根以应用 UID/GID、0600 写入 `.packed-refresh-operation-v1`。该文件最多 16 KiB，绑定操作号、签版、实际数据库、世代及三语原游标。每语种在修改任何桶前先原子落盘并同步本轮实际计划，最多 32 个桶。语种完整结束后再同步核证回执。后续同块根的维护写入会等待该文件归并。只读状态、计划和访客查询继续。

确认容器退出并精确删除后，宿主先持久化 `resume.json` 中的 `lastOperation`、已具备完整回执的游标，以及已登记语种中实际计划且未确认的桶，再清理操作文件和 `inflight.json`。有完整回执的语种只增加回执中明确列出的概览待办。没有完整回执时保留该语种原游标，最多追加该语种已落盘计划中的 32 桶。未尝试语种保留原游标和待办。退出码为 0 却没有三语封存时，保留现场。标准输出中经核的同代失败状态只用于诊断和锁存 `stale_epoch`，游标以持久记录为准。已有待办只凭 `refresh-overview` 的同代完整回执核销。环末的 `null` 回下一轮桶 0。概览修复通过 `overviewRepairDue` 与正常三语轮次交替，停止、超时、磁盘不足或 `facts_required` 时保留尚未完成的待办。

若已登记语种的 `.registered-epoch` 缺失或指向另一代次，先在同一组锁内把该语种待核的桶持久记全，保留原游标与已有待办。只有已核的 `refresh-overview` 才能补登记并逐批核销。软链接、异地挂载、未配置语种的有效登记或写入期间登记变化会暂停本轮，保留恢复状态。回退到仅支持单语的旧维护器时，先暂停并对账 `inflight.json`。在原锁内留存新版 `resume.json`，从给旧维护器的副本移除 `overviewRepairDue` 和 `lastOperation`，保留数据库、代次、游标与 `overviewPending`。这些字段在旧态可缺省，新维护器直接续跑。

## 共同中断保护与启用阻塞

持原三把锁时，先原子发布并同步 `inflight.json`。从已核的签版 Compose 服务提取一次性的容器配置，只引用原私网、同源只读秘密文件和专属块卷。每批使用独立项目、容器名和标签。先创建停止的容器，核确切镜像、命令、网络、挂载、身份和限额，持久记录 ID 与允许启动的阶段，再仅对该 ID 执行 `docker start --attach`。正常退出后复核相同的 Docker 持久库、容器状态和退出码，精确删除并验证。数据库租约与各语种写入预算沿用原值。

超时或可捕获中断先终止启动器进程组，再收拾已证明归属的容器。创建期中断时，原子记录可证明从未放行写入。迟到的停止容器按专用标签、准确 ID 和从未启动的状态单独回收。若启动阶段已持久放行，恢复时只处理记录中的 ID。Linux 启动代和进程启动时点证明原启动者已退出。恢复依据持久记录、数据盘及 Docker 身份，即使 API 或同步进程当时不可用也能进行。允许同一 Docker 持久库上的 daemon 重启，启动请求与删除撞车时保留凭据，待该 ID 的真实停止和删除完成后归并。三语凭写前记录、同代挂载与 `lastOperation` 对账。概览保持原范围待办，复核停止并删除后重试。人工批次中断后返回 `manual_recheck_required`，根据运行时状态、同代事实及准确预算重新核对，原游标按实证推进。Docker 持久库、数据挂载、登记或记录无法证实时保留现场。

同一标记接入 `storage-alert.py --release-gate`、`routine-backup.py` 和生产首方恢复核验。备份和恢复核验在原例行锁内检查。发布操作器在原三把锁内、首次变更前调用 `catalog_operation_fence.before_release_mutation()`。覆盖成品接收及导入、迁移、独立应用槽准备、切流、回退、手工块维护、历史槽冷停及镜像回收。操作器通过真实锁持有人和 inode 验证。切流或回退在实际变更前调用 `disarm_for_switch()`，待新现役身份和保护重新核对后才能启用。已退役入口保留排除证据。官网及唯一同步进程继续正常运行。

正式启用前核对实际 `systemctl show`、现役和回退入口、旧脚本的退役条件以及中断回放。定时目录 `/srv/hd-auto/releases/catalog-block-refresh` 的三个 Python 文件须逐字节匹配在用签版。系统从实际 `active-release.json` 和候选准备收据定位现役与可接流回退两个槽的 `prepare.py` 和 `cutover.py`。在原位置安装已审保护并同步更新调用器的文件摘要，保留原件及可逆方案，再对照实际命令。备份单元沿用同一配置与定时器，`ExecStart` 指到已审同版脚本，实际启动钩子也应纳入核验。应用回退继续使用向后兼容的备份入口。

启用凭据 `/etc/hd-auto/catalog-block-operations.json` 为 root 0600。`schema` 为 `1`，`release`、`database`、`epoch` 绑定目标。`servingRelease` 绑定当时实际接流的版本。首建使用候选作为目标和当前旧槽作为接流版本，两个阶段均核验真实备份入口和现役、回退操作器。自动维护要求目标与接流版本一致。`locks` 按绝对路径记录 `[主设备号,次设备号,inode]`。`programs` 覆盖 `receive`、`migrate`、`prepare`、`switch`、`rollback`、`retire`、`catalog-manual`、`backup`、`restore-finalize`，逐入口记录有效文件的 `path` 和 `sha256`。`backupArgv` 记录实际 systemd 命令。`rehearsal` 与 `rehearsalSha256` 对应 staging 下的私有演练收据。收据绑定 `schema`、`release`、`servingRelease`、`programs`，并记录逐入口实测失败关闭的 `inflightRejected` 和归并后的 `clearedAfterReconciliation`。动态启动路径或任一文件更换须重新验收，原备份仍可运行。

首次生成及手工写批次使用签版宿主脚本的 `manual <原目录命令及参数>`。它沿用同一卷、锁、磁盘、独立 I/O 与供应商优先检查，并走相同的持久创建、启动和归并。候选尚未接流时，配置可用 `incumbentApiRevision`、`incumbentApiImage` 和实际 `apiId` 证明当前旧槽及数据库秘密身份，`apiImage` 仍绑定待发布的签版。开启自动写用宿主脚本的 `enable`，成功后启动原 timer，核下一次触发、实际运行收据和保护窗。用 `disable` 撤掉启用标记，再停止 timer，已有凭据和游标继续保存。必要时用 `recover` 在原三锁内清理已存在的操作并对账。公开查询在原保护不满足或块缺证时走原 SQL。

在 `deploy/runtime` 运行 `python3 -B -m unittest test_catalog_operation_fence test_catalog_block_refresh_host test_catalog_block_refresh_step test_catalog_block_startup test_routine_backup test_first_party_data`。Linux root 隔离用例用真实文件锁验证启动器被 `SIGKILL` 后备份及发布操作仍被持久标记挡住。
