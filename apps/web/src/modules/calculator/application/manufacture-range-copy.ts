import type { Locale } from '@/i18n/routing';
import type { ManufactureRangeCalculation } from './manufacture-range';

export const manufactureRangeCopy = {
  zh: {
    january: '生产月份未填，按最近六年各年 1 月测算',
    januaryPeriod: '（{from} 至 {to}，共 {count} 种情形）。',
    tajikElectricAge: '纯电车是否超过一年取决于实际出厂日期。以下为两种清关费用，满一年当天仍适用免税。',
    tajikElectricMinimum: '出厂不超过一年（适用免税）',
    tajikElectricMaximum: '出厂超过一年（按普通税率）',
    uzbekTariffAge: '清关日与车龄分界在同一个月，已按该月可能的出厂日期核算。若金额不同，请用确切出厂日确认档位。',
    russianRecyclingAge: '清关日与三周年在同一个月。以下按可能的出厂日期显示费用范围，请用确切出厂日确认回收费。',
    unavailable: '该生产日期范围尚不能完整报价，请补充或核对下方车辆资料。不能计算的月份不会被省略后当作完整区间。',
    minimum: '最低费用', maximum: '最高费用',
    sameTotal: '六个生产月份的测算费用相同。',
    month: '生产月份', sameInputs: '两套明细使用相同车价和汇率，分别保留对应生产月份的完整计算结果。',
    suppliedPower: '已使用车辆资料中的 hp；不同类型的功率不作混用。',
    convertedEnginePower: '已将车辆资料中的发动机功率从 kW 换算为马力，可手动调整。',
  },
  en: {
    january: 'No manufacture month selected. The estimate uses January of each of the last six years',
    januaryPeriod: ' ({from} to {to}, {count} scenarios).',
    tajikElectricAge: 'The actual manufacture date determines whether the electric car is over one year old. Both outcomes are shown below. The exemption still applies on the first anniversary.',
    tajikElectricMinimum: 'One year old or less (exempt)',
    tajikElectricMaximum: 'More than one year old (standard rates)',
    uzbekTariffAge: 'The clearance date falls in a tariff anniversary month. The estimate covers the possible manufacture dates in that month. If the amounts differ, confirm the exact day.',
    russianRecyclingAge: 'The clearance date falls in the third anniversary month. The estimated range covers possible manufacture dates. Check the exact day to confirm the recycling fee.',
    unavailable: 'A complete quote is not yet available for this manufacture range. Complete or check the vehicle details below. Unpriced months are not silently excluded from the bounds.',
    minimum: 'Lowest cost', maximum: 'Highest cost',
    sameTotal: 'The estimated cost is the same for all six manufacture months.',
    month: 'Manufacture month', sameInputs: 'Both breakdowns use the same vehicle price and exchange rates and show the manufacture month for each scenario.',
    suppliedPower: 'Uses the hp supplied in the vehicle details; different power measurements are not mixed.',
    convertedEnginePower: 'Engine power from the vehicle details has been converted from kW to metric horsepower. You can edit this value.',
  },
  ru: {
    january: 'Месяц выпуска не указан. Расчёт выполнен для января каждого из последних шести лет',
    januaryPeriod: ' ({from} — {to}, {count} вариантов).',
    tajikElectricAge: 'Точная дата выпуска определяет, превышает ли возраст электромобиля один год. Ниже приведены оба варианта. В день первой годовщины льгота ещё действует.',
    tajikElectricMinimum: 'Не старше одного года (льгота)',
    tajikElectricMaximum: 'Старше одного года (обычные ставки)',
    uzbekTariffAge: 'Дата оформления приходится на месяц смены возрастной ставки. Расчёт учитывает возможные даты выпуска. Если суммы различаются, уточните день выпуска.',
    russianRecyclingAge: 'Оформление приходится на месяц трёхлетия автомобиля. Диапазон учитывает возможные даты выпуска. Уточните день для определения утильсбора.',
    unavailable: 'Полный расчёт для этого диапазона пока недоступен. Дополните или проверьте данные автомобиля ниже. Месяцы без расчёта не исключаются из границ незаметно.',
    minimum: 'Минимальные расходы', maximum: 'Максимальные расходы',
    sameTotal: 'Для всех шести месяцев выпуска расчётная стоимость одинакова.',
    month: 'Месяц производства', sameInputs: 'В обоих расчётах используются одинаковые цена автомобиля и курсы валют. Месяц производства указан для каждого варианта.',
    suppliedPower: 'Используются л. с. из данных автомобиля; разные виды мощности не смешиваются.',
    convertedEnginePower: 'Мощность двигателя из данных автомобиля переведена из кВт в л. с. Значение можно изменить.',
  },
} as const;

export function januaryRangeNote(locale: Locale, calculation: ManufactureRangeCalculation) {
  const copy = manufactureRangeCopy[locale];
  const period = copy.januaryPeriod
    .replace('{from}', calculation.range.from)
    .replace('{to}', calculation.range.to)
    .replace('{count}', calculation.evaluatedMonths.toLocaleString(locale));
  return { lead: copy.january, period };
}
