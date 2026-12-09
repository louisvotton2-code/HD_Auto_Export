import { calculateImportEstimate } from './calculate';
import { daysInMonth, parseCustomsDate, parseManufactureMonth } from './dates';
import { tajikDocumentedManufactureYear } from './tajik-input';
import { Amount } from './decimal';
import type { CalculationInput, CalculationResult } from './types';

export type ManufactureMonthRange = { from: string; to: string };
export type ManufactureQuoteScenario = {
  manufactureDate: string;
  input: CalculationInput;
  result: CalculationResult;
};
export type ManufactureRangeCalculation = {
  kind?: 'tajik-electric-age' | 'uzbek-tariff-age' | 'russian-recycling-age';
  range: ManufactureMonthRange;
  evaluatedMonths: number;
  incompleteMonths: number;
  minimum: ManufactureQuoteScenario | null;
  maximum: ManufactureQuoteScenario | null;
  /** Only complete ranges expose a total; diagnostics never expose partial bounds. */
  result: CalculationResult;
};

// Bound untrusted fragments and synchronous UI work without truncating a source range.
export const MAX_MANUFACTURE_RANGE_MONTHS = 2400;

export function isManufactureMonthRange(value: unknown): value is ManufactureMonthRange {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  if (Object.keys(record).length !== 2 || typeof record.from !== 'string' || typeof record.to !== 'string') return false;
  const from = parseManufactureMonth(record.from);
  const to = parseManufactureMonth(record.to);
  if (!from || !to) return false;
  const months = (to.year - from.year) * 12 + to.month - from.month + 1;
  return months > 0 && months <= MAX_MANUFACTURE_RANGE_MONTHS;
}

/** Evaluate each possible month with the SAME inputs and existing tax rules. */
export function calculateManufactureRange(
  input: CalculationInput,
  range: ManufactureMonthRange,
): ManufactureRangeCalculation {
  if (!isManufactureMonthRange(range)) {
    const result = calculateImportEstimate({ ...input, manufactureDate: '' });
    return {
      range, evaluatedMonths: 0, incompleteMonths: 0, minimum: null, maximum: null,
      result: { ...result, status: 'invalid', total: null, lines: [], additionalCosts: [],
        fieldErrors: { ...result.fieldErrors, manufactureDate: 'invalid_month' } },
    };
  }
  const first = parseManufactureMonth(range.from)!;
  const last = parseManufactureMonth(range.to)!;
  const start = first.year * 12 + first.month - 1;
  const end = last.year * 12 + last.month - 1;
  const dates = Array.from({ length: end - start + 1 }, (_, index) => {
    const month = start + index;
    return `${String(Math.floor(month / 12)).padStart(4, '0')}-${String(month % 12 + 1).padStart(2, '0')}`;
  });
  return evaluateManufactureDates(input, range, dates);
}

/** Reference-only scenarios when the vehicle has no evidence of a manufacture month. */
export function calculateRecentJanuaryEstimates(input: CalculationInput, year: number): ManufactureRangeCalculation {
  const clearanceYear = parseCustomsDate(input.customsDate)?.year;
  const latestYear = Math.min(year, clearanceYear ?? year);
  const dates = Array.from({ length: 6 }, (_, index) => `${latestYear - 5 + index}-01`);
  return evaluateManufactureDates(input, { from: dates[0], to: dates[5] }, dates);
}

/**
 * The actual day can change whether a Tajik BEV qualifies for relief. Quote both
 * legal outcomes using the extremes of the known period without storing either day.
 */
export function calculateTajikElectricAgeRange(input: CalculationInput, result: CalculationResult): ManufactureRangeCalculation | null {
  if (input.country !== 'TJ' || input.powertrain !== 'bev' || result.reason !== 'tj_electric_age_review') return null;
  const month = parseManufactureMonth(input.manufactureDate);
  const year = tajikDocumentedManufactureYear(input);
  if (!month && year === null) return null;
  const from = month ? input.manufactureDate : `${year}-01`;
  const to = month ? input.manufactureDate : `${year}-12`;
  const lastDay = month ? daysInMonth(month.year, month.month) : 31;
  function scenario(day: string): ManufactureQuoteScenario {
    const manufactureDate = day.slice(0, 7);
    const result = calculateImportEstimate({ ...input, manufactureDate, manufactureDay: day, manufactureYear: undefined });
    return { manufactureDate, input, result };
  }
  const maximum = scenario(`${from}-01`);
  const minimum = scenario(`${to}-${lastDay}`);
  if (minimum.result.total === null || maximum.result.total === null) return null;
  return {
    kind: 'tajik-electric-age', range: { from, to }, evaluatedMonths: month ? 1 : 12, incompleteMonths: 0,
    minimum, maximum, result: minimum.result,
  };
}

/** Recalculate age-sensitive fees using the earliest and latest possible production days. */
export function calculateConditionalManufactureRange(input: CalculationInput, result: CalculationResult): ManufactureRangeCalculation | null {
  const kind = result.reason === 'uz_age_boundary' ? 'uzbek-tariff-age'
    : result.reason === 'ru_recycling_age_review' ? 'russian-recycling-age' : null;
  if (kind === null) return calculateTajikElectricAgeRange(input, result);
  const month = parseManufactureMonth(input.manufactureDate);
  if (!month) return null;
  const manufactureDate = input.manufactureDate;
  const quote = (day: string) => ({
    manufactureDate, input,
    result: calculateImportEstimate({ ...input, manufactureDay: `${manufactureDate}-${day}` }),
  });
  const earliest = quote('01');
  const latest = quote(String(daysInMonth(month.year, month.month)));
  if (earliest.result.total === null || latest.result.total === null) return null;
  const firstIsLower = new Amount(earliest.result.total).lte(latest.result.total);
  const minimum = firstIsLower ? earliest : latest;
  const maximum = firstIsLower ? latest : earliest;
  return {
    kind, range: { from: manufactureDate, to: manufactureDate },
    evaluatedMonths: 1, incompleteMonths: 0, minimum, maximum, result: minimum.result,
  };
}

function evaluateManufactureDates(input: CalculationInput, range: ManufactureMonthRange, dates: string[]): ManufactureRangeCalculation {
  let minimum: ManufactureQuoteScenario | null = null;
  let maximum: ManufactureQuoteScenario | null = null;
  let failure: CalculationResult | null = null;
  let incompleteMonths = 0;
  const severity = { reference: 0, needs_review: 1, incomplete: 2, invalid: 3 };
  for (const manufactureDate of dates) {
    const scenarioInput = { ...input, manufactureDate };
    const result = calculateImportEstimate(scenarioInput);
    const conditional = calculateConditionalManufactureRange(scenarioInput, result);
    if (conditional?.minimum && conditional.maximum) {
      const { minimum: low, maximum: high } = conditional;
      if (!minimum || new Amount(low.result.total!).lt(minimum.result.total!)) minimum = low;
      if (!maximum || new Amount(high.result.total!).gt(maximum.result.total!)) maximum = high;
    } else if (result.status === 'reference' && result.total !== null) {
      const scenario = { manufactureDate, input: scenarioInput, result };
      if (!minimum || new Amount(result.total).lt(minimum.result.total!)) minimum = scenario;
      if (!maximum || new Amount(result.total).gt(maximum.result.total!)) maximum = scenario;
    } else {
      incompleteMonths++;
      if (!failure || severity[result.status] > severity[failure.status]) failure = result;
    }
  }
  if (failure) {
    // Some months cannot be priced: valid months do not become a purported complete range.
    return { range, evaluatedMonths: dates.length, incompleteMonths, minimum: null, maximum: null,
      result: { ...failure, total: null, lines: [], additionalCosts: [] } };
  }
  return { range, evaluatedMonths: dates.length, incompleteMonths: 0, minimum, maximum, result: minimum!.result };
}
