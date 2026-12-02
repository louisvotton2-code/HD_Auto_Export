import { calculateImportEstimate } from '../core/calculate';
import { calculateRecentJanuaryEstimates, calculateTajikElectricAgeRange } from '../core/manufacture-range';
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

/** Both forms use the same date assumptions, without changing the saved values. */
export function calculateEstimateForManufactureDate(input: CalculationInput, januaryReferenceYear: number | null) {
  if (januaryReferenceYear !== null) {
    const rangeResult = calculateRecentJanuaryEstimates(input, januaryReferenceYear);
    return { rangeResult, result: rangeResult.result };
  }
  const result = calculateImportEstimate(input);
  const rangeResult = calculateTajikElectricAgeRange(input, result);
  return { rangeResult, result: rangeResult?.result ?? result };
}
