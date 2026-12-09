import { personalCombustionDuty } from '../eaeu-personal';
import { Amount, roundedAmount } from '../../core/decimal';
import { compareManufactureAnniversary } from '../../core/dates';
import type {
  CalculationLine,
  ReferencePolicyFacts,
  ReferencePolicyResult,
} from '../../core/types';
import { russianRecyclingBand } from './recycling-rates';

export const RU_REFERENCE_VERSION = 'ru-personal-2026.12.08-v3';

// Article 193(1)(27–33), Tax Code (RUB/hp). The last two columns are 2026 and 2027.
// https://publication.pravo.gov.ru/document/0001202511280017
const EXCISE_PER_HP = [
  [90, 0, 0], [150, 64, 67], [200, 613, 638], [300, 1004, 1044],
  [400, 1711, 1779], [500, 1771, 1842], [Infinity, 1829, 1902],
] as const;

// Resolution 1637, paragraphs 1 and 6, as amended by Resolution 1638 from 2026-01-01.
// This schedule is in force without an annual coefficient.
const CLEARANCE_BANDS = [
  { limit: '200000', fee: '1231' },
  { limit: '450000', fee: '2462' },
  { limit: '1200000', fee: '4924' },
  { limit: '2700000', fee: '13541' },
  { limit: '4200000', fee: '18465' },
  { limit: '5500000', fee: '21344' },
  { limit: '10000000', fee: '49240' },
] as const;

export function calculateRuReference(facts: ReferencePolicyFacts): ReferencePolicyResult {
  const { input } = facts;
  const year = input.customsDate.slice(0, 4);
  if (year !== '2026' && year !== '2027')
    return { reason: 'rule_date_outside_reference', lines: [], additionalCosts: [] };
  if (input.powertrain === 'erev') {
    return { reason: 'powertrain_rules_pending', lines: [], additionalCosts: [] };
  }
  const value = new Amount(input.price).mul(input.transactionRate);
  const electric = input.powertrain === 'bev';
  const duty: CalculationLine = electric
    ? { id: 'duty', amount: roundedAmount(value.mul('0.15')), formula: `round(${value} × 0.15)`,
        method: { key: 'RU.dutyElectric', params: { value: value.toFixed(), percentage: 15 } } }
    : personalCombustionDuty('RU', facts);

  const clearanceBand = CLEARANCE_BANDS.find((item) => value.lte(item.limit));
  const fee = clearanceBand?.fee ?? '73860';
  const clearanceIndex = clearanceBand
    ? CLEARANCE_BANDS.indexOf(clearanceBand)
    : CLEARANCE_BANDS.length;
  const hp = new Amount(input.powerHp);
  const cc = electric ? new Amount(0) : new Amount(input.displacementCc);
  // The public form uses metric hp. Compare the converted power at the table's kW precision.
  const powerKw = hp.div('1.35962').toDecimalPlaces(2);
  const { rates2026, rates2027, concession } = russianRecyclingBand(
    powerKw, cc, electric, input.ruPersonalRelief !== 'ineligible',
  );
  const anniversary = compareManufactureAnniversary(input, facts.ageMonths, 3);
  // On the first day of the anniversary month, no manufacture day can be over three years old.
  if (anniversary === null && !input.customsDate.endsWith('-01')) {
    return { reason: 'ru_recycling_age_review', lines: [], additionalCosts: [] };
  }
  const [fresh, aged] = year === '2026' ? rates2026 : rates2027;
  const recyclingCoefficient = anniversary === 1 ? aged : fresh;
  const assumptions = ['ru_recycling_payment_date_assumed'];
  if (concession && !input.ruPersonalRelief) assumptions.push('ru_personal_relief_assumed');
  if (input.powertrain === 'hev' || input.powertrain === 'phev') assumptions.push('ru_hybrid_certified_power');
  const taxes = [duty];
  if (electric) {
    assumptions.push('ru_certified_electric_power');
    const [, rate2026, rate2027] = EXCISE_PER_HP.find(([limit]) => hp.lte(limit))!;
    const rate = year === '2026' ? rate2026 : rate2027;
    const excise = roundedAmount(hp.mul(rate));
    const vatBase = value.add(duty.amount).add(excise);
    taxes.push(
      { id: 'excise', amount: excise, formula: `round(${hp} × ${rate})`,
        method: { key: 'RU.electricExcise', params: { hp: hp.toFixed(), rate } } },
      { id: 'vat', amount: roundedAmount(vatBase.mul('0.22')), formula: `round((${value} + ${duty.amount} + ${excise}) × 0.22)`,
        method: { key: 'RU.electricVat', params: { value: value.toFixed(), duty: duty.amount, excise } } },
    );
  }
  return {
    assumptions,
    lines: [
      ...taxes,
      {
        id: 'customsFee',
        amount: fee,
        formula: `clearance_band(${value.toString()}) = ${fee}`,
        method: {
          key: clearanceBand ? 'RU.customsFee' : 'RU.customsFeeTop',
          params: {
            value: value.toString(),
            lower: clearanceIndex === 0 ? '0' : CLEARANCE_BANDS[clearanceIndex - 1].limit,
            ...(clearanceBand ? { upper: clearanceBand.limit } : {}),
            fee,
          },
        },
      },
      {
        id: 'recycling',
        amount: roundedAmount(new Amount('20000').mul(recyclingCoefficient)),
        formula: `20000 × ${recyclingCoefficient}`,
        method: {
          key: concession ? 'RU.recyclingConcession' : 'RU.recyclingTable',
          params: {
            hp: hp.toFixed(), kw: powerKw.toFixed(2), coefficient: recyclingCoefficient, base: '20000',
          },
        },
      },
    ],
    additionalCosts: [],
  };
}
