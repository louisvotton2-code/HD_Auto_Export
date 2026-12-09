import { eaeuMethodMessages } from '../eaeu-method-messages';

export const ruMethodMessages = {
  zh: {
    ...eaeuMethodMessages.zh,
    dutyElectric:
      '纯电车型按折合车价 {value} RUB 的 {percentage}% 计征关税，结果四舍五入至整 RUB。',
    customsFee:
      '折合车价 {value} RUB 落入超过 {lower}、不超过 {upper} RUB 的手续费档，收取固定 {fee} RUB，而非按比例计算。',
    customsFeeTop:
      '折合车价 {value} RUB 超过最高分档门槛 {lower} RUB，收取固定手续费 {fee} RUB。',
    electricExcise:
      "按认证的 30 分钟功率 {hp} hp 选取每马力 {rate} RUB 的消费税档，功率乘该单价为应计额。",
    electricVat:
      "车价 {value} RUB、关税 {duty} RUB 和消费税 {excise} RUB 相加，再按 22% 计进口增值税。",
    recyclingConcession:
      "功率 {hp} hp 折合 {kw} kW，按车龄和个人自用优惠条件选取系数 {coefficient}，乘以基数 {base} RUB。",
    recyclingTable:
      "功率 {hp} hp 折合 {kw} kW，按功率、车型和车龄选取系数 {coefficient}，乘以基数 {base} RUB。",
  },
  en: {
    ...eaeuMethodMessages.en,
    dutyElectric:
      'For a battery electric vehicle, duty is {percentage}% of the converted vehicle price of {value} RUB, rounded to whole RUB.',
    customsFee:
      'The converted vehicle price of {value} RUB falls above {lower} and up to {upper} RUB, so the fixed clearance fee is {fee} RUB rather than a percentage.',
    customsFeeTop:
      'The converted vehicle price of {value} RUB exceeds the highest threshold of {lower} RUB, so the fixed clearance fee is {fee} RUB.',
    electricExcise:
      "Certified 30-minute power of {hp} hp selects an excise rate of {rate} RUB per hp. Multiply that rate by the rated power.",
    electricVat:
      "Add the vehicle value of {value} RUB, duty of {duty} RUB and excise of {excise} RUB. Import VAT is 22% of that sum.",
    recyclingConcession:
      "The entered {hp} hp converts to {kw} kW. The vehicle age and personal-use concession give a coefficient of {coefficient}, applied to the base of {base} RUB.",
    recyclingTable:
      "The entered {hp} hp converts to {kw} kW. Multiply the coefficient of {coefficient} for this power, vehicle type, and age by the base of {base} RUB.",
  },
  ru: {
    ...eaeuMethodMessages.ru,
    dutyElectric:
      'Для электромобиля пошлина составляет {percentage}% от стоимости автомобиля {value} RUB с округлением до целых RUB.',
    customsFee:
      'Стоимость автомобиля {value} RUB попадает в диапазон свыше {lower} до {upper} RUB включительно: фиксированный сбор составляет {fee} RUB, а не процент от стоимости.',
    customsFeeTop:
      'Стоимость автомобиля {value} RUB превышает верхний порог {lower} RUB: применяется фиксированный сбор {fee} RUB.',
    electricExcise:
      "По максимальной 30-минутной мощности {hp} л. с. выбирается ставка акциза {rate} RUB за л. с., которая умножается на мощность.",
    electricVat:
      "Стоимость {value} RUB, пошлина {duty} RUB и акциз {excise} RUB образуют базу ввозного НДС по ставке 22%.",
    recyclingConcession:
      "Введённые {hp} л. с. соответствуют {kw} кВт. С учётом возраста и льготы для личного ввоза база {base} RUB умножается на коэффициент {coefficient}.",
    recyclingTable:
      "Введённые {hp} л. с. соответствуют {kw} кВт. Коэффициент {coefficient} для этой мощности, типа машины и возраста умножается на базу {base} RUB.",
  },
} as const;
