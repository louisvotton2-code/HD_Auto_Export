import { Amount } from '../../core/decimal';
import { compareManufactureAnniversary, daysInMonth, parseCustomsDate } from '../../core/dates';
import { needsTajikTariffInputs, tajikDocumentedManufactureYear, TAJIK_GENERAL_TARIFF } from '../../core/tajik-input';
import { tariffLine } from '../../core/tariff-line';
import type { CalendarDate, ReferencePolicyFacts, ReferencePolicyResult } from '../../core/types';

export const TJ_REFERENCE_VERSION = 'tj-personal-2026.12.02-v5';
export const TJ_REFERENCE_SOURCE = 'https://tajtrade.tj/procedure/356?l=ru';

const clearanceBands = [
  { belowUsd: 101, feeUsd: 0 }, { belowUsd: 5001, feeUsd: 10 }, { belowUsd: 10001, feeUsd: 20 },
  { belowUsd: 50001, feeUsd: 70 }, { belowUsd: 100001, feeUsd: 150 },
];

// Tax Code art. 397(4), and the annual budget calculation-unit amounts.
const annualRates: Partial<Record<number, { vatPercent: number; recyclingUnit: number }>> = {
  2026: { vatPercent: 14, recyclingUnit: 78 },
  2027: { vatPercent: 13, recyclingUnit: 81 },
};
const recyclingUnits = 144;

function electricExemption({ input, ageMonths }: ReferencePolicyFacts, customs: CalendarDate): boolean | null {
  const year = tajikDocumentedManufactureYear(input);
  if (year !== null) {
    const years = customs.year - year;
    if (years !== 1) return years === 0;
    // On January 1, every production date from the previous year still qualifies.
    return customs.month === 1 && customs.day === 1 ? true : null;
  }
  const anniversary = compareManufactureAnniversary(input, ageMonths, 1);
  if (anniversary !== null) return anniversary <= 0;
  // On the first of the anniversary month, every day in that month still qualifies.
  if (customs.day === 1) return true;
  if (customs.day > daysInMonth(customs.year - 1, customs.month)) return false;
  return null;
}

export function calculateTjReference(facts: ReferencePolicyFacts): ReferencePolicyResult {
  const { input } = facts;
  const unavailable = (reason: string) => ({ reason, lines: [], additionalCosts: [] });
  const customs = parseCustomsDate(input.customsDate);
  const rates = customs && annualRates[customs.year];
  if (!rates) return unavailable('tj_rule_date_outside_reference');
  const manufactureYear = tajikDocumentedManufactureYear(input) ?? Number(input.manufactureDate.slice(0, 4));
  if (manufactureYear < 2013) return unavailable('tj_age_limit');

  const electric = input.powertrain === 'bev';
  if (!electric && !needsTajikTariffInputs(input.country, input.powertrain)) {
    return unavailable('powertrain_rules_pending');
  }
  const exempt = electric && electricExemption(facts, customs);
  if (exempt === null) return unavailable('tj_electric_age_review');
  const tariff = electric ? TAJIK_GENERAL_TARIFF : input;

  const usd = new Amount(input.usdRate!);
  // The declared customs value is entered directly, with no automatic CIF adjustment.
  const value = new Amount(input.price).mul(input.transactionRate);
  const valueUsd = value.div(usd);
  const feeUsd = clearanceBands.find(({ belowUsd }) => valueUsd.lt(belowUsd))?.feeUsd ?? 450;
  const fee = usd.mul(feeUsd);
  const dutyRate = new Amount(exempt ? '0' : tariff.tjDutyPercent!);
  const exciseRate = new Amount(exempt ? '0' : tariff.tjExcisePercent!);
  const duty = value.mul(dutyRate).div(100);
  const valueExcise = value.mul(exciseRate).div(100);
  const cc = new Amount(electric ? 0 : input.displacementCc);
  const minimum = new Amount(electric ? 0 : input.tjExciseMinimum!);
  const eur = new Amount(electric ? 0 : input.euroRate);
  const excise = electric ? valueExcise : Amount.max(valueExcise, cc.mul(minimum).mul(eur));
  const exciseDetails = { value: value.toFixed(), rate: exciseRate.toFixed() };
  const exciseLine = electric
    ? tariffLine('excise', excise, exempt ? '0' : `${value} × ${exciseRate}%`,
      exempt ? 'TJ.evExcise' : 'TJ.exciseByValue', exciseDetails)
    : tariffLine('excise', excise, `max(${value} × ${exciseRate}%, ${cc} × ${minimum} × ${eur})`,
      'TJ.excise', { ...exciseDetails, cc: cc.toFixed(), minimum: minimum.toFixed(), eur: eur.toFixed() });
  const recycling = new Amount(recyclingUnits).mul(rates.recyclingUnit);
  // Arts. 250 and 283 use different bases. Import clearance and recycling are
  // charged during clearance, so both are included in the ordinary VAT base.
  const vatBase = value.add(duty).add(excise).add(fee).add(recycling);
  const vat = exempt ? new Amount(0) : vatBase.mul(rates.vatPercent).div(100);
  return {
    lines: [
      tariffLine('duty', duty, exempt ? '0' : `${value} × ${dutyRate}%`, exempt ? 'TJ.evDuty' : 'TJ.duty', {
        value: value.toFixed(), rate: dutyRate.toFixed(),
      }),
      exciseLine,
      tariffLine('customsFee', fee, `${feeUsd} × ${usd}`, 'TJ.fee', { feeUsd, usd: usd.toFixed() }),
      tariffLine('recycling', recycling, `${recyclingUnits} × ${rates.recyclingUnit}`, 'TJ.recycling', {
        units: recyclingUnits, unit: rates.recyclingUnit, year: customs.year,
      }),
      tariffLine('vat', vat, exempt ? '0' : `(${value} + ${duty} + ${excise} + ${fee} + ${recycling}) × ${rates.vatPercent}%`,
        exempt ? 'TJ.evVat' : 'TJ.vat', { value: vatBase.toFixed(), rate: rates.vatPercent, year: customs.year }),
    ],
    additionalCosts: [],
  };
}
