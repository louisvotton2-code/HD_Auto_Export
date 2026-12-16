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
      body: 'Before the car reaches port, you’ll receive an arrival notice. Check the arrival details and any outstanding balance against your contract.',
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
  termsTitle: 'CIF or FOB. Choose what works for you.',
  termsDescription:
    'For a suitable sea shipment, agree the named ports and Incoterms® 2020 in your contract. Road, rail and multimodal journeys need terms suited to the route.',
  cifTitle: 'CIF · Cost, Insurance and Freight',
  cifBody:
    'Prefer us to arrange the sea leg? Under CIF, the seller contracts the freight and cargo insurance to the named destination port.',
  cifPoints: {
    freight: 'Seller arranges and pays the agreed sea freight.',
    insurance:
      'Seller arranges cargo insurance; confirm its cover, limits and exclusions in the order.',
    customs: 'Buyer handles import clearance and duties; confirm destination charges separately.',
  },
  fobTitle: 'FOB · Free On Board',
  fobBody:
    'Have your own shipping arrangement? Under FOB, the seller delivers the vehicle on board the vessel nominated by the buyer at the named shipment port.',
  fobPoints: {
    freight: 'Buyer arranges and pays for the main sea carriage.',
    insurance: 'Insurance is not included by default; the buyer arranges any required cover.',
    customs: 'Seller handles export clearance; buyer handles import clearance and duties.',
  },
  riskNote:
    'For both CIF and FOB, risk normally passes to the buyer when the vehicle is on board at the shipment port. CIF payment of freight to the destination does not extend that risk point to arrival. Confirm the applicable terms in your contract.',
  faqEyebrow: 'A FEW THINGS TO KNOW',
  faqTitle: 'Before you get started.',
  faqDescription: 'The details that help you plan your purchase.',
  faq: {
    destinations: {
      question: 'Which destinations can I ask about?',
      answer:
        'Ask us about Russia, Kazakhstan, Uzbekistan, Georgia, Armenia, Kyrgyzstan or Albania. For these and other destinations, we confirm the route and vehicle import requirements for your order before proceeding.',
    },
    deposit: {
      question: 'How much do I pay when I sign?',
      answer:
        'The model determines whether you pay a percentage in advance or the full price. Confirm the percentage, payment dates and cancellation and refund terms in your contract. Any advance counts toward the vehicle price.',
    },
    customs: {
      question: 'Who handles clearance and local costs?',
      answer:
        'You or your appointed broker handle destination import clearance. Confirm duties, port charges, registration and any local delivery costs separately. Our calculator provides a reference estimate, not a final customs bill or a complete landed price.',
    },
    insurance: {
      question: 'Is transport insurance included?',
      answer:
        'For CIF sea shipments, the seller arranges cargo insurance under the agreed terms; review the policy cover and exclusions before shipment. FOB does not include seller-arranged insurance by default. For other routes, insurance is confirmed separately.',
    },
  },
  ctaEyebrow: 'START WITH A CONVERSATION',
  ctaTitle: 'Tell us what you want to drive.',
  ctaDescription:
    'Send your preferred model, budget and destination to HD Auto Export. We can discuss the next steps and a delivery arrangement that fits your purchase.',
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
      title: '到港与结算',
      summary: '到港通知 → 核对账单 → 按需补款',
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
      title: '核对到港通知',
      body: '车辆到港前，你会收到通知。请核对到港信息，并对照合同确认是否还有尾款。',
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
  termsTitle: 'CIF 或 FOB，由你选择。',
  termsDescription:
    '适合海运的订单，在合同中约定具体港口及 Incoterms® 2020。公路、铁路及多式联运，另行选择适合实际路线的条款。',
  cifTitle: 'CIF · 成本、保险费加运费',
  cifBody: '希望由我们安排海运段？CIF 由卖方安排至指定目的港的运输，并办理货运保险。',
  cifPoints: {
    freight: '卖方安排并支付约定的海运运费。',
    insurance: '卖方办理货运保险，保障范围、限额及除外责任在订单中确认。',
    customs: '买方负责进口清关及税费，目的港费用另行核对。',
  },
  fobTitle: 'FOB · 装运港船上交货',
  fobBody: '已有自己的运输安排？FOB 由卖方在指定装运港，将车辆交到买方指定的船上。',
  fobPoints: {
    freight: '买方安排并支付海运主运输段费用。',
    insurance: '默认不含卖方代办保险，所需保险由买方安排。',
    customs: '卖方负责出口清关，买方负责进口清关及税费。',
  },
  riskNote:
    'CIF 和 FOB 通常均在车辆于装运港装上船时，将风险转移给买方。CIF 支付运费至目的港，并不表示风险到港才转移；具体适用条款请在合同中确认。',
  faqEyebrow: '购车前，先了解',
  faqTitle: '你可能还想知道。',
  faqDescription: '把关键细节聊清楚，再开始下一步。',
  faq: {
    destinations: {
      question: '可以咨询哪些目的国？',
      answer:
        '可以先咨询俄罗斯、哈萨克斯坦、乌兹别克斯坦、格鲁吉亚、亚美尼亚、吉尔吉斯斯坦和阿尔巴尼亚。这些及其他目的地的实际路线、车辆准入条件，均在订单推进前逐项确认。',
    },
    deposit: {
      question: '签约后需要支付多少车款？',
      answer:
        '不同车型的付款方式有所不同，可能需要按车价的一定比例支付预付款，也可能需要一次性付清全款。预付款全额抵扣车款。具体比例、付款期限、取消及退款条件以合同为准。',
    },
    customs: {
      question: '谁负责清关和当地费用？',
      answer:
        '目的地进口清关由你或委托的代理办理。税费、港口费用、登记和当地运输等费用需要单独确认。本站计算器只提供参考估算，不是最终海关账单或完整落地价。',
    },
    insurance: {
      question: '国际运输是否包含保险？',
      answer:
        'CIF 海运由卖方按约定办理货运保险，发运前请核对保单保障范围及除外责任。FOB 默认不包含卖方代办保险；其他运输路线的保险安排另行确认。',
    },
  },
  ctaEyebrow: '从一次沟通开始',
  ctaTitle: '说说你想开的那辆车。',
  ctaDescription:
    '把意向车型、预算和目的地发给 HD Auto Export，一起确认下一步，以及适合这次购车的交付安排。',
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
      body: 'До прибытия автомобиля в порт вы получите уведомление. Проверьте данные о прибытии и уточните, осталась ли сумма к оплате по договору.',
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
  termsTitle: 'CIF или FOB — на ваш выбор.',
  termsDescription:
    'Для подходящей морской перевозки укажите в договоре конкретные порты и Incoterms® 2020. Для автомобильных, железнодорожных и смешанных маршрутов условия подбираются отдельно.',
  cifTitle: 'CIF · Стоимость, страхование и фрахт',
  cifBody:
    'Хотите поручить нам морскую перевозку? При CIF продавец организует фрахт и страхование груза до указанного порта назначения.',
  cifPoints: {
    freight: 'Продавец организует и оплачивает согласованный морской фрахт.',
    insurance: 'Продавец оформляет страхование; покрытие, лимиты и исключения уточняются в заказе.',
    customs:
      'Покупатель оформляет импорт и платит пошлины; расходы в порту назначения уточняются отдельно.',
  },
  fobTitle: 'FOB · Свободно на борту',
  fobBody:
    'У вас уже есть перевозчик? При FOB продавец передаёт автомобиль на борту судна, назначенного покупателем, в указанном порту отгрузки.',
  fobPoints: {
    freight: 'Покупатель организует и оплачивает основную морскую перевозку.',
    insurance:
      'Страхование продавцом по умолчанию не включено; необходимое покрытие организует покупатель.',
    customs: 'Продавец оформляет экспорт, покупатель — импорт и уплату пошлин.',
  },
  riskNote:
    'При CIF и FOB риск обычно переходит к покупателю после погрузки автомобиля на судно в порту отгрузки. Оплата фрахта до порта назначения по CIF не переносит этот момент на прибытие. Применимые условия уточняйте в договоре.',
  faqEyebrow: 'ПЕРЕД ПОКУПКОЙ',
  faqTitle: 'Что ещё стоит знать.',
  faqDescription: 'Важные детали для планирования покупки.',
  faq: {
    destinations: {
      question: 'По каким странам можно обратиться?',
      answer:
        'Можно обсудить Россию, Казахстан, Узбекистан, Грузию, Армению, Кыргызстан и Албанию. Для этих и других направлений маршрут и требования к ввозу конкретного автомобиля подтверждаем до оформления заказа.',
    },
    deposit: {
      question: 'Сколько нужно заплатить после подписания договора?',
      answer:
        'В зависимости от модели вы платите часть стоимости автомобиля в качестве аванса или всю сумму сразу. Аванс полностью засчитывается в счёт оплаты автомобиля. Размер аванса в процентах, сроки оплаты, условия отмены и возврата средств указаны в договоре.',
    },
    customs: {
      question: 'Кто отвечает за таможню и местные расходы?',
      answer:
        'Импортное оформление выполняете вы или назначенный вами брокер. Пошлины, портовые сборы, регистрация и местная доставка уточняются отдельно. Наш калькулятор даёт справочную оценку, а не окончательный счёт таможни или полную стоимость с доставкой и оформлением.',
    },
    insurance: {
      question: 'Включена ли страховка перевозки?',
      answer:
        'При морской поставке CIF продавец оформляет страхование груза на согласованных условиях; до отправки уточните покрытие и исключения полиса. При FOB страхование продавцом по умолчанию не включено. Для других маршрутов его согласуют отдельно.',
    },
  },
  ctaEyebrow: 'НАЧНИТЕ С ОБСУЖДЕНИЯ',
  ctaTitle: 'Какой автомобиль вы ищете?',
  ctaDescription:
    'Напишите HD Auto Export желаемую модель, бюджет и страну назначения. Обсудим следующие шаги и подходящие условия доставки.',
  ctaContact: 'Связаться с HD Auto Export',
  ctaCalculator: 'Оценить расходы на импорт',
};

const messages = { zh, en, ru };

export function getBuyingGuideMessages(locale: 'zh' | 'en' | 'ru') {
  return { BuyingGuide: messages[locale] };
}
