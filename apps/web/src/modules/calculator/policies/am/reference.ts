import { Amount, roundedAmount } from '../../core/decimal';
import type { CalculationLine, ReferencePolicyFacts, ReferencePolicyResult } from '../../core/types';
import { personalCombustionDuty } from '../eaeu-personal';

export const AM_REFERENCE_VERSION = 'am-personal-2026.12.08';
export const AM_REFERENCE_SOURCE = 'https://exim.src.am/ru/transport';

// RA Tax Code, Article 171: tax on imported vehicles, classified by production year.
const ENVIRONMENTAL_BANDS = [[3, 2], [5, 4], [10, 6], [15, 12], [Infinity, 24]] as const;

export function calculateAmReference(facts: ReferencePolicyFacts): ReferencePolicyResult {
  const { input, ageYears } = facts;
  if (input.powertrain === 'erev') {
    return { reason: 'powertrain_rules_pending', lines: [], additionalCosts: [] };
  }
  const electric = input.powertrain === 'bev';
  if (electric && input.customsDate > '2026-12-31') {
    return { reason: 'am_ev_rules_pending', lines: [], additionalCosts: [] };
  }
  const quotaApproved = electric && input.amEvQuotaApproved === 'yes';
  // Decision 1971-N takes effect on January 22 and is separate from VAT relief.
  if (quotaApproved && (input.customsDate < '2026-01-22' || input.manufactureDate < '2024-01')) {
    return { reason: 'am_ev_quota_ineligible', lines: [], additionalCosts: [] };
  }

  const declaredValue = new Amount(input.price).mul(input.transactionRate);
  const assessedValue = input.amCustomsValueAmd ? new Amount(input.amCustomsValueAmd) : null;
  const electricValue = assessedValue ?? declaredValue;
  const environmentalValue = assessedValue ?? declaredValue.add(
    new Amount(input.freight || 0).add(input.insurance || 0).mul(input.transactionRate),
  );
  const electricRate = quotaApproved ? '0' : '0.15';
  const duty: CalculationLine = electric
    ? { id: 'duty', amount: roundedAmount(electricValue.mul(electricRate)), formula: `round(${electricValue} × ${electricRate})`,
        method: { key: quotaApproved ? 'AM.electricQuotaDuty' : 'AM.electricStandardDuty', params: { value: electricValue.toFixed() } } }
    : personalCombustionDuty('AM', facts);

  // Tax Code Article 64(58.1, 58.2); VAT relief has its own dates, independent of tariff quota.
  const evVatRelief = electric && (input.customsDate < '2026-02-01' || input.manufactureDate >= '2024-01');
  const vat: CalculationLine = {
    id: 'vat', amount: '0', formula: '0',
    method: { key: evVatRelief ? 'AM.electricVatRelief' : 'AM.unifiedVat', params: {} },
  };
  if (electric && !evVatRelief) {
    const vatBase = electricValue.add(duty.amount);
    vat.amount = roundedAmount(vatBase.mul('0.2'));
    vat.formula = `round((${electricValue} + ${duty.amount}) × 0.20)`;
    vat.method = { key: 'AM.vat', params: { value: electricValue.toFixed(), duty: duty.amount, taxableBase: vatBase.toFixed(), rate: 20 } };
  }
  // The SRC vehicle calculator counts the production year in the environmental band.
  const environmentalAge = ageYears + 1;
  const [, rate] = ENVIRONMENTAL_BANDS.find(([limit]) => environmentalAge <= limit)!;
  const assumptions: string[] = [];
  if (electric && !quotaApproved) assumptions.push('am_electric_standard_duty');
  if (!assessedValue) assumptions.push('am_environmental_value_assumed');
  return {
    assumptions,
    lines: [
      duty,
      { id: 'excise', amount: '0', formula: '0', method: { key: 'AM.excise', params: {} } },
      vat,
      { id: 'environmental', amount: roundedAmount(environmentalValue.mul(rate).div(100)), formula: `round(${environmentalValue} × ${rate} / 100)`,
        method: { key: 'AM.importEnvironment', params: { age: environmentalAge, value: environmentalValue.toFixed(), rate } } },
    ],
    additionalCosts: [],
  };
}
