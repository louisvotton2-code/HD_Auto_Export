import { describe, expect, it } from 'vitest';
import { createDefaultInput } from '../../application/defaults';
import { calculateImportEstimate } from '../../core/calculate';
import type { CalculationInput } from '../../core/types';

const quote = (changes: Partial<CalculationInput> = {}) => calculateImportEstimate({
  ...createDefaultInput('BY', '2026-11-15'),
  price: '15000', displacementCc: '2000', transactionRate: '3.5', euroRate: '3.5',
  manufactureDate: '2023-11', ...changes,
});
const amounts = (result: ReturnType<typeof quote>) => Object.fromEntries(result.lines.map(({ id, amount }) => [id, amount]));

describe('Belarus personal-use import estimate', () => {
  it.each([
    ['2023-11', '15000', '25200.00', '624.92', '25944.92'],
    ['2021-11', '', '18900.00', '1282.02', '20302.02'],
    ['2021-10', '', '33600.00', '1282.02', '35002.02'],
  ])('matches the official combined tax example and adds the national fees for %s', (manufactureDate, price, duty, recycling, total) => {
    const result = quote({ manufactureDate, price });
    expect(result).toMatchObject({ currency: 'BYN', status: 'reference', total });
    expect(amounts(result)).toEqual({ duty, customsFee: '120.00', recycling });
  });

  it.each(['petrol','diesel','hev','phev'] as const)('applies the ordinary personal-use table for %s', powertrain => {
    expect(quote({ powertrain }).total).toBe('25944.92');
    expect(quote({ powertrain, price: '' }).missingFields).toContain('price');
    expect(quote({ powertrain, customsDate: '2026-11-16', price: '' }).total).toBe('20302.02');
  });

  it('uses the published day or July 1 if only the verified year is known', () => {
    expect(quote({ manufactureDate: '2023-11', manufactureDay: '2023-11-14' }).total).toBe('20302.02');
    const knownYear = quote({ manufactureDate: '', manufactureYear: '2023' });
    expect(knownYear).toMatchObject({ total: '20302.02', assumptions: ['eaeu_documented_year'] });
  });

  it.each([
    ['bev', '2024-12', '0.00', '9744.92'],
    ['bev', '2021-11', '0.00', '10402.02'],
    ['bev', '2021-10', '13800.00', '24202.02'],
    ['erev', '2024-12', '13800.00', '23544.92'],
    ['erev', '2021-10', '13800.00', '24202.02'],
  ] as const)('uses the standard 15%% out-of-quota duty for %s and the correct VAT at %s', (powertrain, manufactureDate, vat, total) => {
    const result = quote({ powertrain, manufactureDate, price: '20000', transactionRate: '3', euroRate: '', displacementCc: '' });
    expect(result).toMatchObject({ status: 'reference', total });
    expect(amounts(result)).toMatchObject({ duty: '9000.00', vat });
  });

  it('covers the enacted national fee schedule and withholds unsupported periods and identities', () => {
    expect(quote({ customsDate: '2026-04-28' })).toMatchObject({ reason: 'by_rule_date_outside_reference', total: null });
    expect(quote({ customsDate: '2026-04-29' }).total).toBe('25944.92');
    expect(quote({ customsDate: '2027-12-31', powertrain: 'bev' }).total).toBe('9277.02');
    expect(quote({ customsDate: '2028-01-01' })).toMatchObject({ reason: 'by_rule_date_outside_reference', total: null });
    expect(quote({ importerType: 'company' })).toMatchObject({ reason: 'company_rules_pending', total: null });
  });

  it('keeps separately stated freight and insurance outside the personal-use estimate', () => {
    expect(quote({ freight: '2000', insurance: '300' }).total).toBe(quote().total);
  });
});
