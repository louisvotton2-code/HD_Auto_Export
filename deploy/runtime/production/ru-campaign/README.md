# 第三方俄语详情刷新宿主运行

本入口用于同一现役同步进程内的双来源刷新。默认保留关闭态。旧车168试点与双来源开关互斥。应用成品按独立审过的实际 worker 源码树机外制作；官网、API、后台及其他 worker 沿现有槽位。

## 安装和启动

1. 在当前受保护的角色和会话确认现役同步、备份和回退入口。保留生效的旧 fence、调用器与其校验摘要，登记实际备份、恢复、收件、迁移和现役/回退切槽调用器及其导入位置。沿用三把原锁。
2. 先用 `campaign_host_entry.py bootstrap-disabled --previous-fence <实际旧fence>` 登记关闭态，再替换现有调用器所用的模块。登记文件损坏或缺失时，模块会阻止受保护的操作。原例行备份应在关闭态保持可用。按实际调用路径核对两份生效摘要和回退前置。
3. 在已核设备准备独立、不得随业务归档回滚的宿主目录。权威控制目录只读映射给同步进程，其中仅 claims 子目录可写；broker 目录单独只读映射。SQLite 与在途标记在宿主 root 私有目录。用固定清单和已读回的数据库身份、claims 设备及 inode 生成绑定。同步容器仍持原数据库租约。
4. 将 root 配置和证明文件设为 0600。用 `initialize-ledger` 在关闭态按一次性批准的请求和 ID 预算建立独立账，并留下初始化凭据。在此过程中若中断，保全目录并核账。已有账不能重新初始化。
5. 在真实宿主证明当前恢复点实际包含此任务清单、写前凭据、原始回包、库内证明和实际公开业务数据，且备份和现役/回退入口已执行同一防护。现有首方备份不提供这一覆盖。独立签版、容量收据和明确生产放行齐备才可执行 `enable`。授权绑定实际启动身份后，由静态 systemd 单元启动 broker，候选配置仍由现有生产发布流程承载。
6. `issue` 只签固定次序的一批，单批至多 16 个身份。每次使用独立的当前容量收据和原生优先事项，保留原同步、官网、备份和 80%/90% 保护。派发前只读再核原库、当前 worker 和同一批。根配置和截止许可始终留宿主。

`--config` 指向 root 专有 JSON。基础字段为 `release`、`bindingSha256`、`fencePath`、`fenceSha256`、`controlDirectory`、`privateStateDirectory`、`brokerDirectory`、`archiveDirectory`、`composeProject`、`workerContainer`、`workerImage`、`workerInitPid`、`workerStarttime`、`workerCgroup`、`workerUid`、`workerGid`、`workerDbAddress`、`hostBoot`、`postgresContainer`、`database`、`workerRole`、`capacityAuthorization` 与 `sandbox=false`。初始化另绑定 `initialLedgerAuthorization` 和其 SHA256，启用另绑定 `enableEvidence` 和其 SHA256。容器重启后以现场受限读回更新物理身份；旧的批准和许可须按原程序对账。生产清单、真实用量、实例证据和凭据不随源码安装。

## 中断与停用

- 预留已发生、请求尚未开始时，排空准确 worker，并用 `seal-unstarted --batch <序号> --shard-sha256 <固定摘要>` 留下独立零发送回执。原预留保留。若残留的是上一批已到期许可，须确认数据库精确前序、原字节和独立记录。意图或请求证据迟到时保留现场。
- 已消费、结果未知时保留在途标记和回包。原始回包确实存在时，在原锁内用 `reconcile-reply --marker-sha256 <原标记摘要>` 核验并同步该回包，输出仅为归档证据。回包缺失时继续保护并保留现场。未查明的发送不允许重试。
- 恢复后对照独立账、恢复卷和实际 PostgreSQL。先查所选批次的真归档、公开业务状态与前序证明，再决定是否只归档续办。数据库或卷换代时，不重发旧许可。重新发单必须使用全新受审的恢复与放行证明。
- 停用前排空候选同步进程；让 broker 正常退出，按准确摘要撤销到期许可，先对账在途标记。确认数据库租约已释放后执行 `disable`，再切回原 worker 与对应调用器，复核例行备份和回退。已消费记录与回包保留。
