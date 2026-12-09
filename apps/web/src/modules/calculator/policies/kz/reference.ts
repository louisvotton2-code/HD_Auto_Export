import { daysInMonth } from '../../core/dates';
import { compareEaeuAnniversary, personalCombustionDuty } from '../eaeu-personal';
import { Amount, roundedAmount } from '../../core/decimal';
import type {
  CalculationLine,
  ReferencePolicyFacts,
  ReferencePolicyResult,
} from '../../core/types';

export const KZ_REFERENCE_VERSION = 'kz-m1-2026.12.08';

// Annual budget laws. 2027 is Law 14-I, article 8.
const MCI_BY_YEAR: Readonly<Record<string, string>> = { '2026': '4325', '2027': '4693' };
const ELECTRONIC_PASSPORT_AGE_LIMIT_DATE = '2026-09-26'; // Order 474, published September 25.
const CONVERTED_STEERING_LIMIT_DATE = '2026-12-25'; // Order 268, paragraph 87-4.
const EMISSION_CLASS_LIMIT_DATE = '2026-12-30'; // Order 293, paragraph 19-1.
const RECYCLING_BANDS = [
  { limit: '1000', coefficient: '1.5' },
  { limit: '2000', coefficient: '3.5' },
  { limit: '3000', coefficient: '5' },
  { limit: null, coefficient: '11.5' },
] as const;

function admissionReview(facts: ReferencePolicyFacts) {
  const { input, ageYears, ageMonths } = facts;
  if (input.steering === 'right'
    || (input.steeringConverted === 'yes' && input.customsDate >= CONVERTED_STEERING_LIMIT_DATE))
    return 'kz_steering_limit';
  if (input.importerType !== 'individual' || input.customsDate < ELECTRONIC_PASSPORT_AGE_LIMIT_DATE)
    return undefined;
  // An assigned day for the tariff schedule is not proof for electronic passport eligibility.
  const inferredYearStart = input.manufactureYear && input.manufactureDay === `${input.manufactureYear}-07-01`;
  if (inferredYearStart ? ageYears > 5 : ageMonths > 60) return 'kz_vehicle_age_limit';
  if (inferredYearStart && ageYears === 5) return 'kz_vehicle_age_boundary';
  if (ageMonths === 60) {
    if (input.manufactureDay) {
      if (compareEaeuAnniversary(facts, 5) > 0) return 'kz_vehicle_age_limit';
    } else {
      const [year, month] = input.manufactureDate.split('-').map(Number);
      const clearanceDay = Number(input.customsDate.slice(-2));
      if (clearanceDay > daysInMonth(year, month)) return 'kz_vehicle_age_limit';
      if (clearanceDay > 1) return 'kz_vehicle_age_boundary';
    }
  }
  if (input.customsDate >= EMISSION_CLASS_LIMIT_DATE) {
    if (input.kzEmissionClass === 'below_class_5') return 'kz_emission_class_limit';
    if (input.kzEmissionClass !== 'meets_class_5') return 'kz_emission_class_review';
  }
}

export function calculateKzReference(facts: ReferencePolicyFacts): ReferencePolicyResult {
  const { input, ageYears } = facts;
  const mciAmount = MCI_BY_YEAR[input.customsDate.slice(0, 4)];
  if (!mciAmount) return { reason: 'rule_date_outside_reference', lines: [], additionalCosts: [] };
  const review = admissionReview(facts);
  if (review) return { reason: review, lines: [], additionalCosts: [] };
  const mci = new Amount(mciAmount);
  const electric = input.powertrain === 'bev';
  const cc = new Amount(electric ? '0' : input.displacementCc);
  const customsFee = mci.mul(6);
  const declaration = input.kzDeclaration
    ?? (input.importerType === 'company' || electric ? 'goods' : 'personal');
  const additionalCosts: ReferencePolicyResult['additionalCosts'] = [{
    id: 'relatedCosts', kind: 'one_time_estimate', amount: '400000', formula: '400000',
    method: { key: 'KZ.relatedCosts', params: { amount: '400000' } },
  }];
  const registrationCoefficient =
    ageYears <= 1
      ? '0.25'
      : ageYears <= 2
        ? electric
          ? '25'
          : '50'
        : electric
          ? '250'
          : '500';
  const recyclingBand = RECYCLING_BANDS.find((band) => band.limit === null || cc.lte(band.limit))!;
  const recyclingCoefficient = recyclingBand.coefficient;
  const recyclingIndex = RECYCLING_BANDS.indexOf(recyclingBand);

  const lines: CalculationLine[] = [
    {
      id: 'customsFee',
      amount: roundedAmount(customsFee),
      formula: `${mci} × 6`,
      method: { key: 'KZ.customsFee', params: { mci: mciAmount, coefficient: '6' } },
    },
    {
      id: 'registration',
      amount: roundedAmount(mci.mul(registrationCoefficient)),
      formula: `round(${mci} × ${registrationCoefficient})`,
      method: {
        key:
          ageYears <= 1
            ? 'KZ.registrationYoung'
            : `KZ.registration${electric ? 'Electric' : 'Standard'}${ageYears <= 2 ? 'Middle' : 'Old'}`,
        params: { ageYears, mci: mciAmount, coefficient: registrationCoefficient },
      },
    },
    {
      id: 'plates',
      amount: roundedAmount(mci.mul('4.05')),
      formula: `round(${mci} × (2.8 + 1.25))`,
      method: {
        key: 'KZ.plates',
        params: { mci: mciAmount, plateCoefficient: '2.8', documentCoefficient: '1.25' },
      },
    },
    {
      id: 'recycling',
      amount: electric ? '0' : roundedAmount(mci.mul(50).mul(recyclingCoefficient)),
      formula: electric ? '0' : `${mci} × 50 × ${recyclingCoefficient}`,
      method: {
        key: electric
          ? 'KZ.recyclingElectric'
          : recyclingBand.limit === null
            ? 'KZ.recyclingTop'
            : 'KZ.recycling',
        params: electric
          ? {}
          : {
              cc: cc.toString(),
              lower: recyclingIndex === 0 ? '0' : RECYCLING_BANDS[recyclingIndex - 1].limit!,
              ...(recyclingBand.limit === null ? {} : { upper: recyclingBand.limit }),
              mci: mciAmount,
              baseCoefficient: '50',
              coefficient: recyclingCoefficient,
            },
      },
    },
  ];
  // Decision 107 uses unified duties and taxes for ordinary personal combustion cars.
  if (declaration === 'personal' && input.importerType === 'individual' && !electric && input.powertrain !== 'erev') {
    lines.splice(1, 0, personalCombustionDuty('KZ', facts));
    return { lines, additionalCosts, assumptions: ['kz_personal_declaration'] };
  }
  if (declaration !== 'goods') return { reason: 'kz_declaration_review', lines, additionalCosts };

  // Tax Code art. 537 uses customs valuation for acquisition from outside the EAEU.
  const value = new Amount(input.price).add(input.freight || 0).add(input.insurance || 0).mul(input.transactionRate);
  const luxuryThreshold = mci.mul(18000);
  const luxuryTaxable = value.gte(luxuryThreshold);
  const luxuryExcise = luxuryTaxable ? new Amount(roundedAmount(value.mul('0.10'))) : new Amount(0);
  const luxuryLine: CalculationLine = {
    id: 'luxuryExcise', amount: roundedAmount(luxuryExcise),
    formula: luxuryTaxable ? `round(${value} × 0.10)` : '0',
    method: {
      key: luxuryTaxable ? 'KZ.luxuryExcise' : 'KZ.luxuryExciseZero',
      params: { value: value.toString(), threshold: luxuryThreshold.toString(), ...(luxuryTaxable ? { percentage: '10' } : {}) },
    },
  };
  if (!electric) {
    // The common tariff for combustion cars depends on the detailed commodity code.
    const engineExcise: CalculationLine = {
      id: 'excise', amount: roundedAmount(cc.gt(3000) ? cc.mul(100) : new Amount(0)),
      formula: cc.gt(3000) ? `${cc} × 100` : '0',
      method: { key: 'KZ.goodsEngineExcise', params: { cc: cc.toString() } },
    };
    return { reason: 'kz_declaration_review', lines: [...lines, engineExcise, luxuryLine], additionalCosts };
  }
  const duty = value.mul('0.15');
  const vatBase = value.add(duty).add(luxuryExcise).add(customsFee);
  lines.splice(1, 0, {
    id: 'duty', amount: roundedAmount(duty), formula: `round(${value} × 0.15)`,
    method: { key: 'KZ.goodsBevDuty', params: { value: value.toString(), percentage: '15' } },
  }, luxuryLine, {
    id: 'vat', amount: roundedAmount(vatBase.mul('0.16')), formula: `round(${vatBase} × 0.16)`,
    method: {
      key: 'KZ.vat',
      params: { value: value.toString(), duty: duty.toString(), engineExcise: '0', luxuryExcise: luxuryExcise.toString(),
        customsFee: customsFee.toString(), base: vatBase.toString(), percentage: '16' },
    },
  });
  return { lines, additionalCosts, assumptions: ['kz_standard_goods'] };
}
