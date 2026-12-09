export const uzMethodMessages = {
  zh: {
    registrationCore: '基础登记费为 {coefficient} × 清关日 BRV {brv} UZS。实际登记时按办理日基数计费，号牌与证书另核。',
    dutyHybridOther: '车龄按月份相差 {ageMonths} 个月。普通混动税号按 {customsUsd} USD 的 {percentage}% 计征，仅按 {usdRate} UZS/USD 换算。',
    dutyElectric: '纯电车型在当前参考口径下关税为 0，但增值税、回收费和注册费仍分别计算。',
    vat: '将车价和已填运保折合的 {value} UZS 加上未取整关税 {duty} UZS，得到增值税税基 {base} UZS；不把手续费、回收费及注册费加入该税基。按税基的 {percentage}% 计算并四舍五入至整 UZS。',
    customsFee:
      '车价及已填运保的计税价值折合 {customsUsd} USD，位于清关费表的 {lower} 至 {upper} USD 档，对应系数 {coefficient}。以当年基本计算值 BRV {brv} UZS 乘该系数。',
    customsFeeTop:
      '车价及已填运保的计税价值折合 {customsUsd} USD，落入 {lower} USD 及以上档，对应系数 {coefficient}。以当年基本计算值 BRV {brv} UZS 乘该系数。',
    dutyHybridNewYoung:
      '符合税号的混动车出厂不超过一年。计税价值 {customsUsd} USD × {percentage}% 后按 {usdRate} UZS/USD 换算。',
    dutyUsed:
      '普通燃油车出厂已满三年。计税价值 {customsUsd} USD × {percentage}%，加 {cc} cc × {perCc} USD/cc，再按 {usdRate} UZS/USD 换算。',
    dutyNewYoung:
      '普通燃油车出厂不超过一年。计税价值 {customsUsd} USD × {percentage}%，加 {cc} cc × {perCc} USD/cc，再按 {usdRate} UZS/USD 换算。',
    dutyNewOld:
      '普通燃油车出厂超过一年且未满三年。计税价值 {customsUsd} USD × {percentage}%，加 {cc} cc × {perCc} USD/cc，再按 {usdRate} UZS/USD 换算。',
    recyclingStandardYoung:
      '排量 {cc} cc 决定回收表排量档；车龄 {ageMonths} 个月，使用不超过 36 个月档，对应系数 {coefficient}。以当年基本计算值 BRV {brv} UZS 乘该系数。',
    recyclingStandardOld:
      '排量 {cc} cc 决定回收表排量档；车龄 {ageMonths} 个月，使用超过 36 个月档，对应系数 {coefficient}。以当年基本计算值 BRV {brv} UZS 乘该系数。',
    recyclingElectricYoung:
      '纯电车龄 {ageMonths} 个月，使用电动车不超过 36 个月档，对应回收系数 {coefficient}。以当年基本计算值 BRV {brv} UZS 乘该系数。',
    recyclingElectricOld:
      '纯电车龄 {ageMonths} 个月，使用电动车超过 36 个月档，对应回收系数 {coefficient}。以当年基本计算值 BRV {brv} UZS 乘该系数。',
    recyclingClassic: '官方已确认经典车资格，出厂至少 30 年，免回收处理费。',
  },
  en: {
    registrationCore: 'The basic registration charge is {coefficient} times the clearance-date BRV of {brv} UZS. The actual fee uses the BRV on the registration date. Plates and certificates are separate.',
    dutyHybridOther: 'With a calendar-month difference of {ageMonths}, the ordinary hybrid classification applies {percentage}% to USD {customsUsd}, converted at {usdRate} UZS/USD.',
    dutyElectric:
      'For a BEV, duty is zero under this reference schedule; VAT, recycling and registration fees are still calculated separately.',
    vat: 'The VAT base is vehicle price plus supplied freight and insurance, converted to {value} UZS, plus unrounded duty of {duty} UZS, totalling {base} UZS; clearance, recycling and registration fees are excluded from this base. Apply {percentage}% and round to whole UZS.',
    customsFee:
      'The customs value of the vehicle plus supplied freight and insurance is {customsUsd} USD, in the {lower}–{upper} USD customs-fee bracket, selecting coefficient {coefficient}. Multiply it by the reference basic calculation value (BRV) of {brv} UZS.',
    customsFeeTop:
      'The customs value of the vehicle plus supplied freight and insurance is {customsUsd} USD, at or above {lower} USD, selecting coefficient {coefficient}. Multiply it by the reference basic calculation value (BRV) of {brv} UZS.',
    dutyHybridNewYoung:
      'The hybrid is in a listed commodity code and no more than one year old. Apply {percentage}% to the customs value of USD {customsUsd}, then convert at {usdRate} UZS/USD.',
    dutyUsed:
      'The combustion vehicle is at least three years old. Add {cc} cc × {perCc} USD/cc to {percentage}% of the customs value of USD {customsUsd}, then convert at {usdRate} UZS/USD.',
    dutyNewYoung:
      'The combustion vehicle is no more than one year old. Add {cc} cc × {perCc} USD/cc to {percentage}% of the customs value of USD {customsUsd}, then convert at {usdRate} UZS/USD.',
    dutyNewOld:
      'The combustion vehicle is over one year and under three years old. Add {cc} cc × {perCc} USD/cc to {percentage}% of the customs value of USD {customsUsd}, then convert at {usdRate} UZS/USD.',
    recyclingStandardYoung:
      'The {cc} cc engine determines the displacement band; at {ageMonths} months, the up-to-36-month band selects recycling coefficient {coefficient}. Multiply by the reference basic calculation value (BRV) of {brv} UZS.',
    recyclingStandardOld:
      'The {cc} cc engine determines the displacement band; at {ageMonths} months, the over-36-month band selects recycling coefficient {coefficient}. Multiply by the reference basic calculation value (BRV) of {brv} UZS.',
    recyclingElectricYoung:
      'For a BEV aged {ageMonths} months, use the electric up-to-36-month band, with recycling coefficient {coefficient}. Multiply by the reference basic calculation value (BRV) of {brv} UZS.',
    recyclingElectricOld:
      'For a BEV aged {ageMonths} months, use the electric over-36-month band, with recycling coefficient {coefficient}. Multiply by the reference basic calculation value (BRV) of {brv} UZS.',
    recyclingClassic: 'A confirmed classic car at least 30 years old is exempt from the recycling fee.',
  },
  ru: {
    registrationCore: 'Базовый сбор регистрации равен {coefficient} × БРВ {brv} UZS на дату оформления. При регистрации применяется БРВ на дату услуги. Номера и свидетельство оплачиваются отдельно.',
    dutyHybridOther: 'При календарной разнице {ageMonths} мес. обычный гибрид облагается пошлиной {percentage}% от {customsUsd} USD по курсу {usdRate} UZS/USD.',
    dutyElectric:
      'Для электромобиля пошлина по текущей справочной схеме равна нулю; НДС, утилизация и регистрация рассчитываются отдельно.',
    vat: 'База НДС: автомобиль и указанные перевозка со страховкой {value} UZS + неокруглённая пошлина {duty} UZS = {base} UZS; сбор за оформление, утилизация и регистрация в базу не входят. Применяется ставка {percentage}% с округлением до целых UZS.',
    customsFee:
      'Таможенная стоимость автомобиля с указанными перевозкой и страховкой равна {customsUsd} USD и попадает в стоимостную группу {lower}–{upper} USD, коэффициент {coefficient}. Он умножается на справочную базовую расчётную величину (БРВ) {brv} UZS.',
    customsFeeTop:
      'Таможенная стоимость автомобиля с указанными перевозкой и страховкой равна {customsUsd} USD и попадает в диапазон от {lower} USD включительно, коэффициент {coefficient}. Он умножается на справочную базовую расчётную величину (БРВ) {brv} UZS.',
    dutyHybridNewYoung:
      'Гибрид соответствующего кода выпущен не более года назад. Применяется {percentage}% таможенной стоимости {customsUsd} USD с пересчётом по курсу {usdRate} UZS/USD.',
    dutyUsed:
      'С выпуска автомобиля с ДВС прошло как минимум три года. К {percentage}% таможенной стоимости {customsUsd} USD прибавляется {cc} см³ × {perCc} USD/см³. Сумма переводится по курсу {usdRate} UZS/USD.',
    dutyNewYoung:
      'С выпуска автомобиля с ДВС прошло не более года. К {percentage}% таможенной стоимости {customsUsd} USD прибавляется {cc} см³ × {perCc} USD/см³. Сумма переводится по курсу {usdRate} UZS/USD.',
    dutyNewOld:
      'С выпуска автомобиля с ДВС прошло больше года, но меньше трёх лет. К {percentage}% таможенной стоимости {customsUsd} USD прибавляется {cc} см³ × {perCc} USD/см³. Сумма переводится по курсу {usdRate} UZS/USD.',
    recyclingStandardYoung:
      'Объём {cc} см³ определяет диапазон таблицы; при возрасте {ageMonths} мес. применяется диапазон до 36 месяцев включительно, коэффициент {coefficient}. Он умножается на справочную БРВ {brv} UZS.',
    recyclingStandardOld:
      'Объём {cc} см³ определяет диапазон таблицы; при возрасте {ageMonths} мес. применяется диапазон свыше 36 месяцев, коэффициент {coefficient}. Он умножается на справочную БРВ {brv} UZS.',
    recyclingElectricYoung:
      'Электромобилю {ageMonths} мес.: применяется электрический диапазон до 36 месяцев включительно с утилизационным коэффициентом {coefficient}. Он умножается на справочную БРВ {brv} UZS.',
    recyclingElectricOld:
      'Электромобилю {ageMonths} мес.: применяется электрический диапазон свыше 36 месяцев с утилизационным коэффициентом {coefficient}. Он умножается на справочную БРВ {brv} UZS.',
    recyclingClassic: 'Классический автомобиль старше 30 лет или ровно 30 лет с подтверждённым правом на льготу освобождается от утильсбора.',
  },
} as const;
