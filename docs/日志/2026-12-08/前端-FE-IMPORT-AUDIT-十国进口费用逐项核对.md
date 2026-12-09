# 十国进口费用逐项核对

核对日为北京时间 2026-12-08。`git ls-remote` 确认远端 `main` 为 `cdcd884da7e9358aec7a86394930073cf4238cd7`。从该提交解出源码，在隔离目录执行 34 套计算器单测，共 703 项通过，另以给定汇率和合成车辆复算。独立页与详情页共用税费核心。此项是官网标准报价及专项边界核对，未操作生产、未验证个车真实清关账单，未修改应用。

## 清关日期跨年

两个入口默认清关日为北京时间今天加 14 天。12 月 17 日访问仍得到 2026-12-31，12 月 18 日访问就得到 2027-01-01。核心在 2027 年仅继续尝试白俄罗斯、塔吉克斯坦规则，另八国统一返回 `rule_date_outside_reference`，不给总价。保留报价日期实际含义，按目的国复核新年度法律、系数、配额、准入和汇率口径后再放开。俄罗斯、哈萨克斯坦已有可确认的年度数值变化，不能直接沿用旧值。

## 乌兹别克斯坦

- 确认同一车辆选新旧会错档。普通燃油车按生产日至进口时点分为不超过一年、超过一年但未满三年、满三年。排量、燃料和确切税号决定适用行。以完税价 USD 33,000、2,000 cc 汽油、2025-11 产、2026-12-08 进口为例，正确关税为 USD 14,900。现版选二手后变 USD 19,200，连同 12% VAT 多 57,792,000 UZS（USD/UZS 12,000），完税价和其他项目相同。符合列明税号的一年内混动也被当前选项误导到 30%（应为 15%）。只有年月且遇到跨档月份时，才需要列两档或核具体出厂日。增程按实际税号另核。[分类第 ПП-181 号附件第 87 章](https://lex.uz/uz/docs/7533457) · [官方现行税表第 ПП-3818 号](https://lex.uz/uz/docs/3802363)
- VAT 核对为完税价加应征关税等法定项目，本抽测没有消费税。若输入为成交价，尚未包含的到境运保才应加计。普通申报手续费表与现版相符，恰 USD 1,000,000 取 25 BRV，按 440,000 UZS/BRV 得 11,000,000 UZS。提前申报可能有另行优惠，样例用普通费率。[税法第 254、258 条](https://lex.uz/ru/docs/4674893) · [海关法第 304 条](https://lex.uz/mact/2876352) · [第 55 号手续费](https://lex.uz/docs/7357270) · [第 PF-115 号计费基数](https://www.lex.uz/uz/docs/-8283656)
- 普通纯电关税 0，回收处理费不超过三年为 120 BRV，超过三年为 210 BRV。相同完税价值下，恰三周年现算 52,800,000 UZS，超一天为 92,400,000 UZS，均相符。登记本项普通车 6.84 BRV，纯电及符合口径的混动车 1.5 BRV，现版另列正确。号牌、证书按实际办理另计。原装、非经营且已获认定的 30 年以上经典乘用车可免回收费，现版没有该专项分支。[第 52 号回收处理费修订](https://lex.uz/docs/7361559?ONDATE=01.05.2025+00) · [第 347 号含专项豁免](https://lex.uz/ru/docs/4848953) · [登记费第 2303 号](https://lex.uz/uz/docs/-1918264)

## 吉尔吉斯斯坦

- 企业进口 2,998 cc、2026-03 产的新汽油乘用车，符合 8703231988 的样例以 870,000 KGS 完税价、零额额外运保、100 KGS/EUR 复算。官网统一用 15%，合计 254,040 KGS。按该税号 12.5% 及同一 VAT、手续费应为 229,680 KGS，多收 24,360 KGS。企业适用行取决于税号和车型，不能把 12.5% 推广到全部新车。四年车龄、1,998 cc 私人自用的样例统一税 539,460 KGS，与联盟表相符。[联盟税则第 87 章](https://eec.eaeunion.org/comission/department/catr/ett/ru.2022/ru.87_2022_22.01.2026.pdf) · [个人统一征收第 107 号决定](https://docs.eaeunion.org/documents/317/8824/)
- 另列的首登费将车辆价格普遍乘 5%，但规则使用官方核价，合格混动减半，纯电免登记本项。USD 10,000、87 KGS/USD 的个人纯电样例错误另列 43,500 KGS。12 月 8 日所查官网显示 2026 年免关税配额已用完，样例标准 15% 有依据。不要提前采用第 444 号令附生效条件的个人固定清关费。串联增程的归类及纯电增值税临界期应核报关税号和日期。[首登第 760 号规则](https://cbd.minjust.gov.kg/51-671/edition/60754/ru) · [海关配额计数](https://customs.gov.kg/site/ru/master/customskg/) · [联盟议定书状态](https://docs.eaeunion.org/documents/236/7896/)

## 哈萨克斯坦

- 个人自用与一般商品申报已分流。常规商品路径纯电样例 USD 10,000、500 KZT/USD、2024-11 产、2026-12-08 进口，现版 1,825,743 KZT，与标准 15% 关税、16% VAT、一般手续和注册费用口径相符。2027 年 MRP 已宣布从 4,325 升到 4,693，现版转待核，不能继续用 2026 年常数。[关税](https://www.gov.kz/org/kgd/activities/10380?lang=ru) · [VAT 税基](https://adilet.kz/ru/laws/nk/st-467/) · [登记费](https://adilet.kz/ru/laws/nk/st-615/) · [2027 年预算签署公告](https://www.akorda.kz/ru/glavoy-gosudarstva-podpisan-zakon-respubliki-kazahstan-o-respublikanskom-byudzhete-na-2027-2029-gody-301022) · [预算第 8 条](https://prg.kz/document/?doc_id=33803038)
- 准入遗漏。第 474 号令对相关个人自用进口车辆的电子护照要求出厂不超过五年。2020-01 产、1,998 cc、2026-12-08 中国直入的个人普通车辆仍得到 8,237,561 KZT 的常规结果。应将电子护照、符合条件的特别渠道与费用分开判断，并按生效日核新道路准入要求。企业商品燃油的完整税额仍为人工核价。[第 474 号令](https://old.adilet.zan.kz/kaz/docs/V2600039966/compare/rus) · [税务部门说明](https://www.gov.kz/org/kgd-almaty/press/news/details/1335898?lang=ru) · [第 293 号令](https://old.adilet.zan.kz/rus/docs/V2600040257)

## 塔吉克斯坦

- 对标准中国原产个人乘用车，普通关税用 10%。核读第 335 号附件第 78 行，消费税按完税价 14%，有排量时不低于每 cc EUR 0.20。普通 VAT 2026 年 14%、2027 年 13%，按完税价加应征关税、消费税及清关征收的费用。清关费取美元档位，回收费为 144 个计算单位，2026 每单位 78 TJS、2027 每单位 81 TJS。录入值应是海关认可完税价。官方第 470 号正文、后续修订及贸易门户互核，11 月第 744 号改的是 2710/2711 燃料；普通进口关税仍按先前核对过的税号表，本轮原始附件下载受限。[关税第 470 号](https://mmih.adlia.tj/Search/DocumentView?DocumentId=166633) · [官方贸易门户](https://tajikistan.tradeportal.org/procedure/355?l=ru) · [消费税附件](https://edavlat.tj/api/files_storage/3483) · [税法第 250、251、283、286、397 条](https://ncz.tj/node/1605) · [回收费第 476 号](https://www.andoz.tj/docs/postanovleniya-pravitelstvo/Qaror_476_2025_tj.pdf#page=50) · [2027 年预算](https://jumhuriyat.tj/9525-onuni-umurii-toikiston-dar-borai-bueti-davlatii-umurii-toikiston-baroi-soli-2027.html)
- USD 20,000、10 TJS/USD、11 TJS/EUR 的标准样例 2026 为 96,322.48 TJS、2027 为 94,211.32 TJS，均与现版吻合。2025-12-08 产纯电于 2026-12-08 进口，恰满一年仍免三税，支付 11,932 TJS 手续与回收费。提前一天生产则超龄，合计 96,322.48 TJS。仅知年月时已有临界双案。最低消费税也通过复算，1,800 cc、货值 USD 1,000 的合规 PHEV 取 3,960 TJS 消费税。2013 年前的车辆按第 355 号规则拦截。企业新车减免、增程等专项另核。[海关法第 345 条](https://mmih.adlia.tj/SEARCH/DocumentView?DocumentId=25601&compareid=25601) · [第 355 号决定](https://tajtrade.tj/media/%D0%9F%D0%9F%D0%A0%D0%A2%20355.pdf)

## 土库曼斯坦

- 个人自用、2026 年产、合规原厂左舵、完税价 70,000 TMT、USD/TMT 3.5，普通汽油与插混排量 1,998 cc。现版综合费 3,637.90／2,937.90／140.00 TMT，分别对应汽油、插混、纯电。基本关税价档和排量下限、插混关税减半、纯电关税零、排量消费税和 0.2% 清关费吻合。这些样例未证明临界年、改舵原始记录、企业或增程归类。[海关税则第 61 项](https://www.customs.gov.tm/index.php/ru/customs-info/customs-fees/duties) · [税法第 119 条](https://mejlis.gov.tm/single-code/10?lang=ru) · [清关费](https://www.customs.gov.tm/index.php/ru/customs-info/customs-fees/fees) · [个人车辆准入](https://customs.gov.tm/ru/customs-info/for-individuals)

## 白俄罗斯

- 直接按当地居民个人自用普通进口核对。2,000 cc、3.50 BYN/EUR，三年内档用 EUR 15,000 货值，官方工具已有对账与本地复算得 25,944.92／20,302.02／35,002.02 BYN 三个年龄档。60,000 BYN、三年内的纯电和符合对应海关税号的串联增程分别为 9,744.92／23,544.92 BYN。样例未发现差异。特殊减免、配额，或经其他联盟成员国先清关的差额需核资格。2026 配额状态不能推作 2027 状态。[白俄海关官方计算器](https://www.customs.gov.by/calc/) · [回收费及进口说明](https://nalog.gov.by/news/35105/) · [总统第 428 号令](https://president.gov.by/ru/documents/ukaz-no-428-ot-11-dekabra-2025-g)

## 俄罗斯

- 2026 回收费仍有多档错算。超过三年的 3,200 cc／510 hp，现算 4,759,200 RUB，应为 5,200,800，少 441,600。3,998 cc／510 hp 同龄现算 6,187,200，应为 6,885,600，少 698,400。1,998 cc／495 hp 同龄现算 3,796,800，应为 3,468,000，多 328,800。2,500 cc／510 hp 的已核案例 4,572,000 RUB 正确，2027 已发布系数为 251.46，即 5,029,200 RUB。应按认证 kW 及法定表逐档复核，而非继续按整数 hp 和旧上限推断。纯电进口的标准税项与个人统一关税一般样例本轮有依据。实际优惠资格和电驱认证 30 分钟功率须从文件确认。[俄第 1713 号决定](https://publication.pravo.gov.ru/document/0001202511010019) · [第 1291 号现行系数表](https://www.kontur-extern.ru/info/normativ/document/1/504562-postanovlenie-pravitelstva-rf-ot-26-12-2013-n-1291) · [联邦税务局 2026 税改](https://www.nalog.gov.ru/new2026/)

## 格鲁吉亚

- 2026-04-02 后普通车辆测试相符。2020 年产 2,000 cc 原厂左舵油车 3,280 GEL，同条件左舵插混 1,480 GEL，左、右舵纯电分别 150、3,150 GEL，均含 150 GEL 基础清关服务。早前六年禁入已撤，仍需核排放准入。原产地优惠须满足中格协定及单证与运输条件。经核为经典车的特例未覆盖，例如 1995 年产 2,000 cc，现版消费税 9,000 GEL，经典车税率为 2,000 GEL。专业运动用车亦有专项。[格《税法》第 188、197 条](https://www.matsne.gov.ge/en/document/view/1043717?publication=246) · [第 105 号决定](https://matsne.gov.ge/ka/document/view/6812293) · [经典车资格](https://matsne.gov.ge/ka/document/view/6826283)

## 亚美尼亚

- 已证实官网环保税与税委会工具的年份算法不同。税委会工具把生产当年算第一年，2023 年产、2026 年进口、海关核价 4,000,000 AMD，结果 160,000 AMD。官网为 80,000 AMD。在已给应计运保时，现版没有把它纳入环保税核价，和官方工具的税基也不同。个人统一税仍单独按相应规则。2026 纯电 VAT 日期优惠在样例匹配，关税目前按 15% 标准情形，有资格且获得配额可免，当前剩余额度未核实。2027 优惠不得从 2026 外推。[官方税委会计算器](https://exim.src.am/en/transport) · [税法第 64、165、171 条](https://www.arlis.am/hy/acts/228326) · [2026 配额调整](https://www.arlis.am/hy/acts/229857/print/act_changes)

## 阿尔巴尼亚

- 普通标准关税 0、VAT 20%，一般登记样例 8,500 ALL。当前零公里、未注册纯电直接获得免税，缺少进口者拥有 VAT 应税主体资格的条件。对无此资格的个人自用进口，完税价 1,130,000 ALL，现版总计 8,500 ALL，标准 VAT 应为 226,000 ALL，加登记共 234,500 ALL。符合免税资格的应税主体继续核查车辆条件。另外，准入要求新车 Euro 5 且有 CoC、在国外已登记的二手车 Euro 4 起。低价能否作为完税价由海关确认，替代估值不自行套固定排量最低表。[VAT 法第 3、51、56 条](https://tatime.gov.al/wp-content/uploads/2026/09/Ligji-Nr.-92-2014-Per-tatimin-mbi-vleren-e-shtuar-ne-Republiken-e-Shqiperise-i-ndryshuar.pdf#page=22) · [税务总局书面答复](https://tatime.gov.al/wp-content/uploads/2026/10/Regjistri-i-kerkesave-dhe-pergjigjeve-2025.pdf#page=29) · [交通部门准入](https://www.dpshtrr.al/mjete/importi-i-mjetit/mjetet-qe-lejohen-te-importohen-ne-republiken-e-shqiperise) · [海关估值说明](https://dogana.gov.al/d/171/219/0/1714/njoftim-per-shtyp-mbi-manualin-e-ri-per-proceduren-e-vleresimit-ne-zhdoganimin-e-automjeteve)

## 报价限度

复算汇率为固定输入。官网现有默认汇率取市场数据或参考快照，报关应使用当地法定时点的汇率及核定完税价格。配额剩余、申报方式、车辆认证与准入、专项减免及所有税号的穷举均未作为已通过项。
