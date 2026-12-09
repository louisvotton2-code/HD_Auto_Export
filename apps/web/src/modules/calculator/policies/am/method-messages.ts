import { eaeuMethodMessages } from '../eaeu-method-messages';

export const amMethodMessages = {
  zh: {
    ...eaeuMethodMessages.zh,
    excise:
      '本参考模型对本类乘用车不另计消费税，因此本项为 0；关税、增值税和环保税仍各自计算。',
    vat:
      '增值税以计税价值 {value} AMD 加已取整关税 {duty} AMD 为税基，共 {taxableBase} AMD。乘 {rate}% 后，四舍五入至整数 AMD。',
    electricStandardDuty:
      "未使用个车配额时，按认可车价 {value} AMD 的 15% 计关税。",
    electricQuotaDuty: '按已确认的 2026 年单车配额，计税价值 {value} AMD 适用 0% 进口关税。',
    electricVatRelief:
      "这组清关日期与生产年份满足纯电进口增值税的日期条件，按免税测算。",
    unifiedVat:
      "个人自用统一税额已含应计税款，不再另加进口增值税。",
    importEnvironment:
      '环保税车龄按报关年减生产年再加一，算得 {age} 年。以 {value} AMD 为税基，按该档 {rate}% 计税。',
  },
  en: {
    ...eaeuMethodMessages.en,
    excise:
      'This reference model does not add a separate excise charge for this passenger-car category, so this line is zero; duty, VAT and environmental tax are calculated separately.',
    vat:
      'The VAT base is customs value AMD {value} plus rounded duty AMD {duty}, totaling AMD {taxableBase}. Apply {rate}% and round the result to whole AMD.',
    electricStandardDuty:
      "Without an allocated quota, standard duty is 15% of the accepted value of {value} AMD.",
    electricQuotaDuty: 'The confirmed 2026 allocation applies zero import duty to a customs value of AMD {value}.',
    electricVatRelief:
      "The clearance date and production year meet the date conditions for electric import VAT relief.",
    unifiedVat:
      "The personal-use unified charge includes the applicable import taxes. Additional VAT is zero.",
    importEnvironment:
      'Environmental tax counts the production year, for an age of {age}. Apply the {rate}% band to the customs value of AMD {value}.',
  },
  ru: {
    ...eaeuMethodMessages.ru,
    excise:
      'В этой справочной модели для данной категории легковых автомобилей отдельный акциз не начисляется, поэтому строка равна 0; пошлина, НДС и экологический налог рассчитываются отдельно.',
    vat:
      'База НДС равна сумме таможенной стоимости {value} AMD и округлённой пошлины {duty} AMD, всего {taxableBase} AMD. Применяется ставка {rate}%, результат округляется до целого AMD.',
    electricStandardDuty:
      "Без выделенной квоты пошлина составляет 15% от принятой стоимости {value} AMD.",
    electricQuotaDuty: 'В рамках подтверждённой квоты 2026 года к таможенной стоимости {value} AMD применяется нулевая ввозная пошлина.',
    electricVatRelief:
      "Дата оформления и год выпуска отвечают условиям освобождения электромобиля от ввозного НДС.",
    unifiedVat:
      "Единый личный платёж включает причитающиеся налоги. Дополнительный НДС равен нулю.",
    importEnvironment:
      'Возраст с учётом года выпуска — {age} лет. Ставка экологического налога {rate}% применяется к таможенной стоимости {value} AMD.',
  },
} as const;
