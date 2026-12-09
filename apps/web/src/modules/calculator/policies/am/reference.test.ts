import { describe, expect, it } from 'vitest';
import type { CalculationInput } from '../../core/types';
import { calculateAmReference } from './reference';

const INPUT: CalculationInput = {
  country: 'AM', importerType: 'individual', powertrain: 'petrol', price: '10000',
  currency: 'USD', displacementCc: '1998', powerHp: '', manufactureDate: '2022-11',
  customsDate: '2026-11-23', freight: '', insurance: '', steering: 'left', transactionRate: '400', euroRate: '420',
};

function calculate(changes: Partial<CalculationInput> = {}) {
  const input = { ...INPUT, ...changes };
  const [year, month] = input.manufactureDate.split('-').map(Number);
  const [customsYear, customsMonth] = input.customsDate.split('-').map(Number);
  const ageYears = customsYear - year;
  return calculateAmReference({ input, ageYears, ageMonths: ageYears * 12 + customsMonth - month });
}

const quote = (changes?: Partial<CalculationInput>) =>
  Object.fromEntries(calculate(changes).lines.map(({ id, amount }) => [id, amount]));

describe('Armenian private imports', () => {
  it('applies unified duty and environmental tax on the stated assessed base', () => {
    expect(quote()).toEqual({ duty: '2265732', excise: '0', vat: '0', environmental: '160000' });
    expect(quote({ freight: '1000', insurance: '30' })).toEqual({
      ...quote(), environmental: '176480',
    });
    expect(quote({ freight: '1000', insurance: '30', amCustomsValueAmd: '5000000' })).toEqual({
      ...quote(), environmental: '200000',
    });
    expect(calculate({ amCustomsValueAmd: '5000000' }).assumptions).not.toContain('am_environmental_value_assumed');
  });

  it.each([[0, 80000], [2, 80000], [3, 160000], [4, 160000], [5, 240000], [9, 240000],
    [10, 480000], [14, 480000], [15, 960000]])('counts the production year in the environmental band for a %i-year difference', (years, amount) => {
    expect(quote({ manufactureDate: `${2026 - years}-01` }).environmental).toBe(String(amount));
  });

  it.each([
    ['2021-01', '2026-01-31', '0'], ['2021-01', '2026-02-01', '920000'],
    ['2023-12', '2026-11-23', '920000'], ['2024-01', '2026-11-23', '0'],
  ])('separates EV quota and VAT conditions for %s cleared %s', (manufactureDate, customsDate, vat) => {
    expect(quote({ powertrain: 'bev', displacementCc: '', manufactureDate, customsDate })).toMatchObject({ duty: '600000', vat });
  });

  it('uses an allocated quota only for qualifying 2026 dates and production', () => {
    const input = { powertrain: 'bev', displacementCc: '', manufactureDate: '2024-01', amEvQuotaApproved: 'yes' } as const;
    expect(quote({ ...input, customsDate: '2026-01-22' })).toMatchObject({ duty: '0', vat: '0' });
    expect(calculate({ ...input, customsDate: '2026-01-21' }).reason).toBe('am_ev_quota_ineligible');
    expect(calculate({ ...input, manufactureDate: '2023-12' }).reason).toBe('am_ev_quota_ineligible');
    expect(calculate({ ...input, customsDate: '2027-01-01' }).reason).toBe('am_ev_rules_pending');
    expect(calculate({ customsDate: '2027-01-01' }).lines.length).toBeGreaterThan(0);
  });
});
