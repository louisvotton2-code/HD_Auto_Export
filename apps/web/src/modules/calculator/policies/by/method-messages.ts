import { eaeuMethodMessages } from '../eaeu-method-messages';

export const byMethodMessages = {
  zh: {
    ...eaeuMethodMessages.zh,
    clearance: '个人自用乘用车清关手续固定收取 {fee} BYN。',
    recyclingYoung: '个人自用 M1 乘用车车龄不超过 3 年，回收费为 {fee} BYN。',
    recyclingOld: '个人自用 M1 乘用车车龄超过 3 年，回收费为 {fee} BYN。',
    standardDuty: '按普通进口税率，海关认可的车辆价值 {value} BYN × 15%。',
    standardVat: '海关认可价值 {value} BYN 加进口关税 {duty} BYN，按 20% 计进口增值税。',
    bevVatRelief: '符合条件且车龄不超过 5 年的纯电乘用车适用 0% 进口增值税。',
  },
  en: {
    ...eaeuMethodMessages.en,
    clearance: 'The fixed customs processing fee for a personal-use passenger car is BYN {fee}.',
    recyclingYoung: 'A personal-use M1 car up to and including three years old has a recycling fee of BYN {fee}.',
    recyclingOld: 'A personal-use M1 car over three years old has a recycling fee of BYN {fee}.',
    standardDuty: 'Apply the standard import duty of 15% to the customs-accepted value of BYN {value}.',
    standardVat: 'Apply 20% import VAT to the customs-accepted value of BYN {value} plus BYN {duty} import duty.',
    bevVatRelief: 'Qualifying battery-electric passenger cars up to and including five years old have 0% import VAT.',
  },
  ru: {
    ...eaeuMethodMessages.ru,
    clearance: 'Таможенный сбор за оформление легкового автомобиля для личного пользования составляет {fee} BYN.',
    recyclingYoung: 'Утилизационный сбор за автомобиль M1 для личного пользования не старше трёх лет составляет {fee} BYN.',
    recyclingOld: 'Утилизационный сбор за автомобиль M1 для личного пользования старше трёх лет составляет {fee} BYN.',
    standardDuty: 'Стандартная ввозная пошлина составляет 15% от принятой таможней стоимости {value} BYN.',
    standardVat: 'Для расчёта НДС к принятой таможней стоимости {value} BYN прибавляется пошлина {duty} BYN. Ставка НДС составляет 20%.',
    bevVatRelief: 'Для электромобиля не старше пяти лет при соблюдении условий действует ставка НДС 0%.',
  },
} as const;
