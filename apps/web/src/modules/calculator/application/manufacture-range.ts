import { calculateImportEstimate } from '../core/calculate';
import { calculateConditionalManufactureRange, calculateRecentJanuaryEstimates } from '../core/manufacture-range';
import type { CalculationInput } from '../core/types';

/** Internal import compatibility; the implementation and public facade stay in the pure core. */
export {
  calculateManufactureRange,
  calculateRecentJanuaryEstimates,
  isManufactureMonthRange,
  MAX_MANUFACTURE_RANGE_MONTHS,
} from '../core/manufacture-range';
export type {
  ManufactureMonthRange,
  ManufactureRangeCalculation,
  ManufactureQuoteScenario,
} from '../core/manufacture-range';

const manufactureDayReasons = new Set([
  'ru_recycling_age_review', 'uz_age_boundary', 'tj_electric_age_review',
  'kz_vehicle_age_boundary', 'kg_company_age_review',
]);

/** Both forms use the same date assumptions, without changing the saved values. */
export function calculateEstimateForManufactureDate(input: CalculationInput, januaryReferenceYear: number | null) {
  if (januaryReferenceYear !== null) {
    const rangeResult = calculateRecentJanuaryEstimates(input, januaryReferenceYear);
    return { rangeResult, result: rangeResult.result, showManufactureDay: false };
  }
  const result = calculateImportEstimate(input);
  const rangeResult = calculateConditionalManufactureRange(input, result);
  if (!input.manufactureDate) return { rangeResult, result: rangeResult?.result ?? result, showManufactureDay: false };
  // Keep the day editable after it has resolved the boundary. A month that
  // produces the same quote at both ends does not need an extra control.
  const monthInput = input.manufactureDay ? { ...input, manufactureDay: undefined } : input;
  const monthResult = monthInput === input ? result : calculateImportEstimate(monthInput);
  const savedDayConflicts = monthInput !== input
    && (Boolean(result.fieldErrors.manufactureDay)
      || (result.fieldErrors.manufactureDate === 'manufacture_after_customs' && !monthResult.fieldErrors.manufactureDate));
  const monthNeedsDay = Boolean(monthResult.reason && manufactureDayReasons.has(monthResult.reason));
  const monthRange = monthNeedsDay
    ? monthInput === input ? rangeResult : calculateConditionalManufactureRange(monthInput, monthResult)
    : null;
  const showManufactureDay = savedDayConflicts
    || (monthNeedsDay && (!monthRange || monthRange.minimum?.result.total !== monthRange.maximum?.result.total));
  return { rangeResult, result: rangeResult?.result ?? result, showManufactureDay };
}
