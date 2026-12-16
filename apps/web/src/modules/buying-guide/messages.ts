/** Buying guidance is content only; it does not create orders or accept payments. */
const en = {
  navLabel: 'How to buy',
  metaTitle: 'How to buy a car from China',
  metaDescription:
    'Learn how to buy a car from China with HD Auto Export, from checking its condition and signing the contract to payment, shipping, customs and pickup.',
  description: 'From choosing your car online to picking it up at your destination.',
  processLabel: 'Purchase overview',
  stepLabel: 'Step {number}',
  phases: {
    select: {
      title: 'Selection and inspection',
      summary: 'Browse → Ask → Inspect',
    },
    contract: {
      title: 'Contract and payment',
      summary: 'Sign → Pay in part or in full',
    },
    transport: {
      title: 'Export and shipping',
      summary: 'Prepare → Ship → Track',
    },
    balance: {
      title: 'Arrival and settlement',
      summary: 'Notice → Check balance → Pay if due',
    },
    handover: {
      title: 'Customs and pickup',
      summary: 'Clearance → Check → Sign',
    },
  },
  steps: {
    choose: {
      title: 'Choose a car online',
      body: 'Browse the listings and compare prices, mileage and features to find a car that suits you.',
    },
    consult: {
      title: 'Talk to a sales advisor',
      body: 'Share the listing and your destination. Confirm the vehicle details, price, shipping method and pickup location with your advisor.',
    },
    inspection: {
      title: 'Check the condition',
      body: 'Review any available inspection report and a detailed video of the car to check its exterior, interior and mileage.',
    },
    contract: {
      title: 'Sign the contract',
      body: 'Review the vehicle details, payment schedule and delivery terms, then sign online or in person at a delivery center.',
    },
    deposit: {
      title: 'Pay an advance or the full price',
      body: 'Depending on the model, pay a percentage of the vehicle price in advance or pay in full. Your contract specifies the payment terms.',
    },
    export: {
      title: 'Export and dispatch',
      body: 'We prepare the car, handle the export paperwork in China and arrange for loading as agreed.',
    },
    shipping: {
      title: 'Track your shipment',
      body: 'Ask your sales advisor for shipping updates. If they send you a link to your order portal, you can also track the car there.',
    },
    notice: {
      title: 'Review the arrival notice',
      body: 'Before the car reaches the agreed port or terminal, you’ll receive an arrival notice. Check the arrival details and any outstanding balance against your contract.',
    },
    balance: {
      title: 'Pay any remaining balance',
      body: 'If you paid in full, no further vehicle payment is due. Otherwise, check that your advance was credited, pay the balance and upload proof of payment as directed by your advisor.',
    },
    customs: {
      title: 'Clear customs',
      body: 'We provide the agreed export documents to help with clearance. You or your broker handle import clearance and pay the applicable duties, taxes and fees.',
    },
    receive: {
      title: 'Inspect and collect your car',
      body: 'Once customs releases the car, inspect it at the agreed pickup location and check the keys and documents before signing for it.',
    },
  },
  termsEyebrow: 'YOUR SHIPPING OPTIONS',
  termsTitle: 'Shipping and delivery terms',
  termsDescription:
    'We’ll agree on the route, handover point and costs with you before you sign. Your contract will specify the Incoterms 2010 rule and the exact port or place.',
  seaTitle: 'Sea freight',
  seaIntro: 'Choose CIF if you want us to arrange sea freight and insurance. If you prefer to book through your own forwarder, consider FOB.',
  cifTitle: 'We arrange shipping',
  cifBody:
    'The contract names the destination port where the vehicle will arrive.',
  cifPoints: {
    freight: 'We pay the sea freight to the agreed destination port.',
    insurance: 'We insure the vehicle in transit. The policy sets out the coverage and limits.',
    customs: 'We handle export clearance. You handle import clearance and pay duties and taxes. Check other destination port charges separately.',
  },
  fobTitle: 'You arrange shipping',
  fobBody:
    'The contract names the port where we load your vehicle onto the vessel.',
  fobPoints: {
    freight: 'We load the vehicle onto the vessel you select. You pay the sea freight.',
    insurance: 'You arrange any cargo insurance you need.',
    customs: 'We handle export clearance. You handle import clearance and pay duties and taxes.',
  },
  landTitle: 'Road, rail and multimodal transport',
  landIntro: 'If you nominate the carrier, consider FCA. If we arrange transport, compare CPT, CIP and DAP to see who pays for insurance and where delivery takes place.',
  land: {
    fca: { title: 'Free Carrier', body: 'The seller clears the vehicle for export and hands it over at the agreed point to the carrier you nominate. You arrange and pay for onward transport.' },
    cpt: { title: 'Carriage Paid To', body: 'The seller hands the vehicle to the carrier and pays for transport to the named destination. You arrange any insurance you need.' },
    cip: { title: 'Carriage and Insurance Paid To', body: 'As with CPT, the seller pays for transport to the named destination. The seller also arranges cargo insurance. Check the policy for coverage and limits.' },
    dap: { title: 'Delivered at Place', body: 'The seller delivers the vehicle to the named destination ready for unloading. You handle unloading, import clearance, duties and taxes.' },
  },
  moreTerms: 'Other Incoterms 2010 rules',
  reference: 'These definitions are for reference. Confirm availability with your sales advisor. Your contract specifies the agreed terms and costs.',
  otherModes: 'Any mode of transport',
  otherSea: 'Sea and inland waterway transport',
  other: {
    exw: 'Ex Works. The seller makes the vehicle available at the named place. The buyer normally handles loading, export clearance and transport.',
    dat: 'Delivered at Terminal. The seller delivers the vehicle unloaded at the agreed terminal. The buyer handles import clearance and duties.',
    ddp: 'Delivered Duty Paid. The seller delivers to the agreed destination, clears the vehicle for import and pays duties and taxes. The buyer unloads it.',
    fas: 'Free Alongside Ship. The seller delivers the vehicle alongside the nominated vessel at the named port. The buyer arranges loading and sea freight.',
    cfr: 'Cost and Freight. The seller loads the vehicle on board and pays freight to the destination port. The buyer arranges any insurance needed.',
  },
  faqEyebrow: 'A FEW THINGS TO KNOW',
  faqTitle: 'Frequently asked questions',
  faqDescription: 'The details that help you plan your purchase.',
  faq: {
    destinations: {
      question: 'How can I check if you can ship a car to my country?',
      answer:
        'Send our sales team the vehicle link and your destination. We’ll check the route and local import requirements before you order. You can ask about Russia, Kazakhstan, Uzbekistan, Georgia, Armenia, Kyrgyzstan, Albania or other destinations.',
    },
    deposit: {
      question: 'How much do I pay after signing?',
      answer:
        'Depending on the model, you pay a percentage in advance or the full price. We deduct the entire advance from the vehicle price. Your contract specifies the percentage, payment deadlines and terms for cancellations and refunds.',
    },
    customs: {
      question: 'Who handles import clearance and what costs should I plan for?',
      answer:
        'We provide the agreed export documents. You or your broker handle import clearance. Check duties, taxes, port charges, registration and local delivery costs separately. Our calculator estimates import charges only. Customs determines the final amount due.',
    },
    insurance: {
      question: 'Is the vehicle insured in transit?',
      answer:
        'Under CIF or CIP, the seller arranges cargo insurance. Check what the policy covers and excludes before shipping. Under FOB, FCA or CPT, you arrange any insurance you need. For other modes of transport, confirm the insurance arrangements with our sales team.',
    },
  },
  ctaEyebrow: 'START WITH A CONVERSATION',
  ctaTitle: 'How can we get the car to you?',
  ctaDescription:
    'Tell us your preferred model, budget and pickup location. We’ll check availability and discuss the route and costs with you.',
  ctaContact: 'Contact HD Auto Export',
  ctaCalculator: 'Estimate import fees',
} as const;

type MessageShape<T> = {
  [Key in keyof T]: T[Key] extends string ? string : MessageShape<T[Key]>;
};

export type BuyingGuideMessages = MessageShape<typeof en>;

const zh: BuyingGuideMessages = {
  navLabel: '如何购车',
  metaTitle: '如何从中国购车',
  metaDescription:
    '通过 HD Auto Export 了解从中国购车的全过程，涵盖线上选车、核验车况、签约付款、出口运输、目的地清关与提车。',
  description: '从在线选车到验车签收，分五个阶段了解交付流程。',
  processLabel: '交付流程图',
  stepLabel: '第 {number} 步',
  phases: {
    select: {
      title: '选车与验车',
      summary: '在线选车 → 咨询销售 → 核对车况',
    },
    contract: {
      title: '签约与付款',
      summary: '签署合同 → 支付预付款或全款',
    },
    transport: {
      title: '出口与运输',
      summary: '整备车辆 → 出口装运 → 跟踪进度',
    },
    balance: {
      title: '到达与结算',
      summary: '到达通知 → 核对账单 → 按需补款',
    },
    handover: {
      title: '清关与提车',
      summary: '协助清关 → 现场验车 → 签收',
    },
  },
  steps: {
    choose: {
      title: '在线选车',
      body: '浏览在售车源，对比价格、里程和配置，选出符合预算和需求的车辆。',
    },
    consult: {
      title: '联系销售确认细节',
      body: '把车辆链接和目的地发给销售，确认车辆信息、报价、运输方式和交付地点。',
    },
    inspection: {
      title: '查看报告和实车视频',
      body: '向销售索取已有的检测报告和实车细节视频，核对外观、内饰和里程。',
    },
    contract: {
      title: '签订购车合同',
      body: '核对车辆信息、付款时间和交付条款后，可在线签约，也可到交付中心现场签约。',
    },
    deposit: {
      title: '支付预付款或全款',
      body: '根据所选车型，按合同约定支付一定比例的预付款或一次性支付全款。',
    },
    export: {
      title: '车辆整备与出口',
      body: '我们在中国完成车辆整备，办理出口手续，并按约定的运输方案装运。',
    },
    shipping: {
      title: '跟踪运输进度',
      body: '联系销售查询运输进度。如果销售提供了个人中心的查询链接，也可以打开链接查看。',
    },
    notice: {
      title: '核对到达通知',
      body: '车辆抵达约定港口或场站前，你会收到通知。请核对预计到达时间和地点，并对照合同确认是否还有尾款。',
    },
    balance: {
      title: '如有尾款，结清并上传凭证',
      body: '已付全款的客户无需再付车款。若已支付预付款，请确认账单已全额抵扣预付款，核对收款信息后支付尾款，并按销售指引上传付款凭证。',
    },
    customs: {
      title: '办理进口清关',
      body: '我们按约定提供出口文件，协助清关。你或受托代理负责办理进口手续并缴纳相关税费。',
    },
    receive: {
      title: '验车签收',
      body: '海关放行后，到约定地点检查车辆，核对钥匙和随车文件，确认无误后签收。',
    },
  },
  termsEyebrow: '国际运输，按需选择',
  termsTitle: '国际运输与交货条款',
  termsDescription:
    '签约前，我们会与你确认运输路线、交货地点和费用分工。合同采用 Incoterms 2010，并写明双方选定的贸易术语及具体港口或地点。',
  seaTitle: '海运',
  seaIntro: '如果希望由我们安排海运和保险，可选择 CIF。如果你已有合作的货代或船公司，可选择 FOB。',
  cifTitle: '我们安排海运',
  cifBody: '合同中写明目的港，即车辆运往的港口。',
  cifPoints: {
    freight: '我们支付运至约定目的港的海运费。',
    insurance: '我们为车辆投保货运险，具体保障范围和赔付限额以保单为准。',
    customs: '我们办理出口手续，你负责进口清关和税费。目的港的其他费用需另行确认。',
  },
  fobTitle: '你安排海运',
  fobBody: '合同中写明装运港，即车辆装船出发的港口。',
  fobPoints: {
    freight: '我们将车辆装上你指定的船舶，海运费由你支付。',
    insurance: '如需货运保险，请自行安排投保。',
    customs: '我们办理出口手续，你负责进口清关和税费。',
  },
  landTitle: '公路、铁路与多式联运',
  landIntro: '如果你指定承运人，可选择 FCA。如果由我们安排运输，可对比 CPT、CIP 和 DAP，了解各自的运费、保险和交货安排。',
  land: {
    fca: { title: '货交承运人', body: '卖方办理出口手续，在约定地点将车辆交给你指定的承运人。后续运输由你安排并支付运费。' },
    cpt: { title: '运费付至指定目的地', body: '卖方将车辆交给承运人，并支付运至指定目的地的运费。如需货运保险，请自行投保。' },
    cip: { title: '运费和保险费付至指定目的地', body: '与 CPT 相比，卖方除支付运费外，还负责办理货运保险。保障范围和赔付限额以保单为准。' },
    dap: { title: '目的地交货', body: '卖方将车辆运至约定地点，在运输工具上交货。你负责卸车、办理进口清关并缴纳相关税费。' },
  },
  moreTerms: '其他 Incoterms 2010 贸易术语',
  reference: '以下术语仅供查阅。具体路线可采用哪些条款，请与销售确认。双方的交付责任和费用分工以合同为准。',
  otherModes: '适用于各种运输方式',
  otherSea: '适用于海运和内河运输',
  other: {
    exw: '工厂交货。卖方在指定地点备好车辆，买方通常负责装车、出口手续和后续运输。',
    dat: '运输终端交货。卖方将车辆运至约定的货运站或码头，卸车后交付。买方负责进口清关和税费。',
    ddp: '完税后交货。卖方负责运至指定目的地、办理进口清关并缴纳相关税费，买方负责卸车。',
    fas: '船边交货。卖方将车辆交至装运港指定船舶的船边，买方负责装船和海运。',
    cfr: '成本加运费。卖方负责装船并支付至目的港的运费，买方按需自行投保。',
  },
  faqEyebrow: '购车前，先了解',
  faqTitle: '购车常见问题',
  faqDescription: '把关键细节聊清楚，再开始下一步。',
  faq: {
    destinations: {
      question: '怎么确认车辆能否运到我所在的国家？',
      answer:
        '把车辆链接和目的地发给销售，我们会在下单前核实运输路线和当地的车辆进口要求。你可以咨询俄罗斯、哈萨克斯坦、乌兹别克斯坦、格鲁吉亚、亚美尼亚、吉尔吉斯斯坦、阿尔巴尼亚等目的地。',
    },
    deposit: {
      question: '签约后需要支付多少车款？',
      answer:
        '根据所选车型，你需要支付一定比例的预付款或一次性付清全款。预付款会全额抵扣车款。预付比例、付款期限、取消订单和退款的条件以合同为准。',
    },
    customs: {
      question: '谁办理进口清关？还要考虑哪些费用？',
      answer:
        '我们提供约定的出口文件，进口清关由你或你委托的代理办理。请另行确认进口税费、港口费、车辆登记费和当地运费。本站计算器仅估算进口费用，实际税费以海关核定为准。',
    },
    insurance: {
      question: '运输途中有保险吗？',
      answer:
        '采用 CIF 或 CIP 时，卖方负责投保。发运前请查看保单，确认哪些情况可以理赔、哪些不在保障范围内。采用 FOB、FCA 或 CPT 时，如需保险请自行投保。其他运输方式的保险安排请与销售确认。',
    },
  },
  ctaEyebrow: '从一次沟通开始',
  ctaTitle: '想了解你的交付方案？',
  ctaDescription:
    '告诉我们你想买的车型、预算和提车地点，我们会帮你核实车源，确认运输路线和相关费用。',
  ctaContact: '联系 HD Auto Export',
  ctaCalculator: '估算进口费用',
};

const ru: BuyingGuideMessages = {
  navLabel: 'Как купить',
  metaTitle: 'Как купить автомобиль из Китая',
  metaDescription:
    'Узнайте, как купить автомобиль из Китая с HD Auto Export, проверить его состояние, подписать договор, оплатить покупку и получить машину после таможни.',
  description: 'Пять этапов от выбора автомобиля до его получения.',
  processLabel: 'Этапы покупки',
  stepLabel: 'Шаг {number}',
  phases: {
    select: {
      title: 'Выбор и проверка',
      summary: 'Выбор → Консультация → Отчёт',
    },
    contract: {
      title: 'Договор и оплата',
      summary: 'Подпись → Аванс или полная оплата',
    },
    transport: {
      title: 'Экспорт и доставка',
      summary: 'Отправка → Отслеживание',
    },
    balance: {
      title: 'Прибытие и расчёт',
      summary: 'Уведомление → Проверка остатка',
    },
    handover: {
      title: 'Таможня и выдача',
      summary: 'Пошлины → Осмотр → Приёмка',
    },
  },
  steps: {
    choose: {
      title: 'Выберите автомобиль онлайн',
      body: 'Сравните цены, пробег и комплектации в каталоге и выберите подходящий автомобиль.',
    },
    consult: {
      title: 'Свяжитесь с менеджером',
      body: 'Отправьте ссылку на автомобиль и укажите пункт назначения. Уточните характеристики, цену, способ доставки и место выдачи.',
    },
    inspection: {
      title: 'Проверьте состояние автомобиля',
      body: 'Попросите у менеджера отчёт об осмотре, если он есть, и подробный видеообзор автомобиля. Оцените состояние кузова и салона, проверьте пробег.',
    },
    contract: {
      title: 'Подпишите договор',
      body: 'Проверьте данные автомобиля, график платежей и условия поставки, затем подпишите договор онлайн или лично в центре выдачи.',
    },
    deposit: {
      title: 'Внесите аванс или оплатите полную стоимость',
      body: 'В зависимости от модели внесите аванс в размере указанного в договоре процента от цены автомобиля или оплатите всю сумму сразу.',
    },
    export: {
      title: 'Подготовка и отправка',
      body: 'Мы подготовим автомобиль в Китае, оформим экспортные документы и организуем погрузку по согласованному плану.',
    },
    shipping: {
      title: 'Следите за доставкой',
      body: 'Уточните у менеджера, где находится автомобиль. Если менеджер прислал ссылку на личный кабинет, вы можете отслеживать доставку там.',
    },
    notice: {
      title: 'Проверьте уведомление о прибытии',
      body: 'До прибытия автомобиля в порт или на терминал вы получите уведомление. Проверьте данные о прибытии и уточните, осталась ли сумма к оплате по договору.',
    },
    balance: {
      title: 'Оплатите остаток, если он есть',
      body: 'Если автомобиль оплачен полностью, доплата за него не нужна. Если вы внесли аванс, проверьте, что он учтён в счёте, сверьте реквизиты и оплатите остаток. Загрузите подтверждение платежа по инструкции менеджера.',
    },
    customs: {
      title: 'Пройдите таможенное оформление',
      body: 'Мы поможем с оформлением и предоставим экспортные документы по договору. Вы или ваш брокер оформляете ввоз и платите пошлины, налоги и сборы.',
    },
    receive: {
      title: 'Примите автомобиль',
      body: 'После выпуска автомобиля таможней осмотрите его в согласованном месте выдачи. Проверьте ключи и документы, затем распишитесь в получении.',
    },
  },
  termsEyebrow: 'ВЫБЕРИТЕ УСЛОВИЯ ДОСТАВКИ',
  termsTitle: 'Международная перевозка и условия поставки',
  termsDescription:
    'До подписания договора мы согласуем с вами маршрут, место передачи автомобиля и распределение расходов. В договоре укажем выбранное условие Incoterms 2010 и точный порт или место поставки.',
  seaTitle: 'Морская перевозка',
  seaIntro: 'Если вы хотите поручить нам перевозку и страхование груза, выберите CIF. Если у вас уже есть экспедитор или судоходная компания, рассмотрите FOB.',
  cifTitle: 'Перевозку организуем мы',
  cifBody:
    'В договоре укажем порт назначения, куда прибудет автомобиль.',
  cifPoints: {
    freight: 'Мы оплачиваем морскую перевозку до согласованного порта назначения.',
    insurance: 'Мы страхуем автомобиль на время перевозки. Условия покрытия и лимиты выплат указаны в полисе.',
    customs:
      'Мы оформляем экспорт. Вы оформляете импорт и платите пошлины и налоги. Другие расходы в порту назначения уточните отдельно.',
  },
  fobTitle: 'Перевозку организуете вы',
  fobBody:
    'В договоре укажем порт отгрузки, где автомобиль погрузят на судно.',
  fobPoints: {
    freight: 'Мы грузим автомобиль на выбранное вами судно. Вы оплачиваете морскую перевозку.',
    insurance: 'При необходимости вы сами оформляете страхование груза.',
    customs: 'Мы оформляем экспорт. Вы оформляете импорт и платите пошлины и налоги.',
  },
  landTitle: 'Автоперевозки, железная дорога и мультимодальная доставка',
  landIntro: 'Если вы выбираете перевозчика, рассмотрите FCA. Если перевозку организуем мы, сравните CPT, CIP и DAP по условиям страхования и месту передачи автомобиля.',
  land: {
    fca: { title: 'Франко-перевозчик', body: 'Продавец оформляет экспорт и передаёт автомобиль выбранному вами перевозчику в согласованном месте. Вы организуете и оплачиваете дальнейшую перевозку.' },
    cpt: { title: 'Перевозка оплачена до пункта назначения', body: 'Продавец передаёт автомобиль перевозчику и оплачивает доставку до указанного пункта. При необходимости вы сами страхуете груз.' },
    cip: { title: 'Перевозка и страхование оплачены', body: 'Как и при CPT, продавец оплачивает перевозку до пункта назначения. Он также страхует груз. Покрытие и лимиты выплат указаны в полисе.' },
    dap: { title: 'Поставка в месте назначения', body: 'Продавец доставляет автомобиль в согласованное место на транспортном средстве, готовым к выгрузке. Вы отвечаете за выгрузку, оформление импорта и уплату пошлин и налогов.' },
  },
  moreTerms: 'Другие условия Incoterms 2010',
  reference: 'Эти определения приведены для справки. Уточните у менеджера, какие условия доступны для вашего маршрута. Обязанности сторон и расходы определяет договор.',
  otherModes: 'Для любых видов транспорта',
  otherSea: 'Для морского и внутреннего водного транспорта',
  other: {
    exw: 'Франко-завод. Продавец предоставляет автомобиль в указанном месте. Покупатель обычно отвечает за погрузку, оформление экспорта и перевозку.',
    dat: 'Поставка на терминале. Продавец доставляет и выгружает автомобиль на согласованном терминале. Покупатель оформляет импорт и платит пошлины и налоги.',
    ddp: 'Поставка с оплатой пошлин. Продавец доставляет автомобиль, оформляет импорт и платит пошлины и налоги. Покупатель отвечает за выгрузку.',
    fas: 'Свободно вдоль борта судна. Продавец доставляет автомобиль к борту указанного судна в порту отгрузки. Покупатель организует погрузку и перевозку.',
    cfr: 'Стоимость и фрахт. Продавец грузит автомобиль на судно и оплачивает фрахт до порта назначения. При необходимости покупатель сам страхует груз.',
  },
  faqEyebrow: 'ПЕРЕД ПОКУПКОЙ',
  faqTitle: 'Частые вопросы о покупке',
  faqDescription: 'Важные детали для планирования покупки.',
  faq: {
    destinations: {
      question: 'Как узнать, можно ли доставить автомобиль в мою страну?',
      answer:
        'Пришлите менеджеру ссылку на автомобиль и укажите место доставки. До оформления заказа мы проверим маршрут и требования к ввозу автомобиля. Можно обсудить доставку в Россию, Казахстан, Узбекистан, Грузию, Армению, Кыргызстан, Албанию и другие страны.',
    },
    deposit: {
      question: 'Сколько нужно заплатить после подписания договора?',
      answer:
        'В зависимости от модели вы платите часть стоимости автомобиля в качестве аванса или всю сумму сразу. Аванс полностью засчитывается в счёт оплаты автомобиля. Размер аванса в процентах, сроки оплаты, условия отмены и возврата средств указаны в договоре.',
    },
    customs: {
      question: 'Кто оформляет ввоз и какие расходы нужно учесть?',
      answer:
        'Мы предоставляем согласованные документы на экспорт. Ввоз оформляете вы или ваш брокер. Отдельно уточните пошлины, налоги, портовые сборы, стоимость регистрации и доставки по стране. Калькулятор даёт предварительную оценку расходов на ввоз. Сумму таможенных платежей определяет таможня.',
    },
    insurance: {
      question: 'Застрахован ли автомобиль в пути?',
      answer:
        'При CIF и CIP продавец страхует груз. До отправки проверьте, что покрывает полис и какие есть исключения. При FOB, FCA и CPT вы сами оформляете страховку, если она нужна. Для других видов перевозки уточните условия страхования у менеджера.',
    },
  },
  ctaEyebrow: 'НАЧНИТЕ С ОБСУЖДЕНИЯ',
  ctaTitle: 'Обсудим доставку автомобиля?',
  ctaDescription:
    'Сообщите нам модель, бюджет и место получения автомобиля. Мы проверим наличие и обсудим с вами маршрут и расходы.',
  ctaContact: 'Связаться с HD Auto Export',
  ctaCalculator: 'Оценить расходы на импорт',
};

const messages = { zh, en, ru };

export function getBuyingGuideMessages(locale: 'zh' | 'en' | 'ru') {
  return { BuyingGuide: messages[locale] };
}
