import { describe, expect, it } from 'vitest';
import { calculateImportEstimate, type CalculationInput } from '../index';
import { createDefaultInput } from '../application/defaults';
import { calculateRecentJanuaryEstimates, calculateTajikElectricAgeRange } from './manufacture-range';

const date = '2026-11-22';
const input = (country: 'TJ' | 'TM', changes: Partial<CalculationInput> = {}): CalculationInput => ({
  ...createDefaultInput(country, date), customsDate: date, price: '20000', displacementCc: '1998', manufactureDate: '2023-01',
  transactionRate: country === 'TJ' ? '10' : '3.5', euroRate: '11', ...changes,
});
const quote = (country: 'TJ' | 'TM', changes?: Partial<CalculationInput>) => calculateImportEstimate(input(country, changes));

describe('Central Asian passenger-vehicle policies', () => {
  it('Tajikistan estimates ordinary combustion cars using the supplied rates and includes the statutory payments in VAT', () => {
    expect(quote('TJ', { tjDutyPercent: '', tjExcisePercent: '', tjExciseMinimum: '' })).toMatchObject({ status: 'incomplete', total: null, missingFields: [
      'tjDutyPercent', 'tjExcisePercent', 'tjExciseMinimum',
    ] });
    const priced = quote('TJ');
    expect(priced).toMatchObject({ status: 'reference', currency: 'TJS', total: '96322.48' });
    expect(Object.fromEntries(priced.lines.map(({ id, amount }) => [id, amount]))).toEqual({
      duty: '20000.00', excise: '28000.00', customsFee: '700.00', recycling: '11232.00', vat: '36390.48',
    });
    expect(quote('TJ', { freight: '1000', insurance: '300' }).total).toBe(priced.total);
    expect(quote('TJ', { price: '1000' }).lines.find(({ id }) => id === 'excise')?.amount).toBe('4395.60');
    expect(quote('TJ', { powertrain: 'diesel', price: '1000', tjExciseMinimum: '0.15' })
      .lines.find(({ id }) => id === 'excise')?.amount).toBe('3296.70');
    expect(quote('TJ', { tjDutyPercent: '101' })).toMatchObject({ status: 'invalid', total: null });
    expect(quote('TJ', { manufactureDate: '2012-12' })).toMatchObject({ reason: 'tj_age_limit', total: null });
  });

  it.each(['hev', 'phev'] as const)('Tajikistan uses the engine displacement floor for %s', powertrain => {
    const result = quote('TJ', { powertrain, price: '1000', displacementCc: '1800' });
    expect(result.status).toBe('reference');
    expect(result.lines.find(line => line.id === 'excise')?.amount).toBe('3960.00');
  });

  it('Tajikistan updates VAT and recycling at the 2027 clearance boundary', () => {
    expect(quote('TJ', { customsDate: '2026-12-31' }).total).toBe('96322.48');
    const result = quote('TJ', { powertrain: 'phev', customsDate: '2027-01-01' });
    expect(result).toMatchObject({ status: 'reference', total: '94211.32' });
    expect(result.lines.find(line => line.id === 'vat')).toMatchObject({
      amount: '33847.32', method: { params: { rate: 13, year: 2027 } },
    });
    expect(result.lines.find(line => line.id === 'recycling')?.amount).toBe('11664.00');
    expect(quote('TJ', { customsDate: '2028-01-01' })).toMatchObject({
      status: 'needs_review', reason: 'tj_rule_date_outside_reference', total: null,
    });
  });

  it('Tajikistan taxes older electric cars by value without a displacement floor', () => {
    const result = quote('TJ', {
      powertrain: 'bev', manufactureDate: '2023-01', euroRate: '', displacementCc: '',
      tjDutyPercent: '', tjExcisePercent: '', tjExciseMinimum: '',
    });
    expect(result).toMatchObject({ status: 'reference', total: '96322.48' });
    expect(result.lines.find(line => line.id === 'excise')).toMatchObject({
      amount: '28000.00', method: { key: 'TJ.exciseByValue' },
    });
    expect(quote('TJ', { powertrain: 'bev', manufactureDate: '2013-01' }).status).toBe('reference');
    expect(quote('TJ', { powertrain: 'erev' })).toMatchObject({ status: 'needs_review', reason: 'powertrain_rules_pending', total: null });
  });

  it('Tajikistan uses a known production year without inventing the month', () => {
    const resultForYear = (manufactureYear: string, changes: Partial<CalculationInput> = {}) => quote('TJ', {
      powertrain: 'bev', manufactureDate: '', manufactureYear, ...changes,
    });
    expect(resultForYear('2012')).toMatchObject({ reason: 'tj_age_limit', total: null });
    expect(resultForYear('2023')).toMatchObject({ status: 'reference', total: '96322.48' });
    expect(resultForYear('2026')).toMatchObject({ status: 'reference', total: '11932.00' });
    expect(resultForYear('2025')).toMatchObject({ reason: 'tj_electric_age_review', total: null });
    expect(resultForYear('2025', { customsDate: '2026-01-01' }).total).toBe('11932.00');
    expect(resultForYear('2027')).toMatchObject({ status: 'invalid', fieldErrors: { manufactureDate: 'manufacture_after_customs' } });
    expect(resultForYear('2013', { powertrain: 'hev' }).total).toBe('96322.48');
  });

  it('Tajikistan retains clearance and recycling fees for qualifying electric cars', () => {
    const young = { powertrain: 'bev', manufactureDate: '2026-02', euroRate: '' } as const;
    expect(quote('TJ', young)).toMatchObject({ status: 'reference', total: '11932.00' });
    expect(quote('TJ', { ...young, customsDate: '2027-01-01' }).total).toBe('12364.00');
    expect(quote('TJ', { ...young, manufactureDate: '2025-11' })).toMatchObject({
      status: 'needs_review', reason: 'tj_electric_age_review', total: null,
    });
    expect(quote('TJ', { ...young, manufactureDate: '2025-11', customsDate: '2026-11-01' }).total).toBe('11932.00');
  });

  it.each([
    ['2025-11-24', '11932.00'], ['2025-11-23', '11932.00'], ['2025-11-22', '96322.48'],
  ])('checks Tajik BEV relief using the certified manufacture day %s', (manufactureDay, total) => {
    expect(quote('TJ', { powertrain: 'bev', manufactureDate: '2025-11', manufactureDay, customsDate: '2026-11-23' })).toMatchObject({
      status: 'reference', total,
    });
  });

  it.each([
    [{ manufactureDate: '2026-01' }, 'tajik-electric-age'],
    [{ manufactureDate: '', manufactureYear: '2026' }, 'tajik-electric-age'],
    [{ manufactureDate: '2026-02' }, null],
    [{ manufactureDate: '2026-01', manufactureDay: '2026-01-23' }, null],
    [{ manufactureDate: '2026-01', price: '' }, null],
    [{ manufactureDate: '2026-01', importerType: 'company' }, null],
  ] as const)('shows conditional totals only when a known period crosses the one-year boundary (%o)', (facts, kind) => {
    const values = input('TJ', { powertrain: 'bev', customsDate: '2027-01-23', ...facts });
    const scenarios = calculateTajikElectricAgeRange(values, calculateImportEstimate(values));
    if (kind === null) {
      expect(scenarios).toBeNull();
      return;
    }
    expect(scenarios).toMatchObject({
      kind,
      minimum: { result: { total: '12364.00' } },
      maximum: { result: { total: '94211.32' } },
    });
    expect(values.manufactureDay).toBeUndefined();
  });

  it('includes both possible Tajik electric totals in the six-January estimate', () => {
    const values = input('TJ', { powertrain: 'bev', manufactureDate: '', customsDate: '2027-01-23' });
    const scenarios = calculateRecentJanuaryEstimates(values, 2026);
    expect(scenarios).toMatchObject({
      evaluatedMonths: 6, incompleteMonths: 0,
      minimum: { input: { manufactureDate: '2026-01' }, result: { total: '12364.00' } },
      maximum: { result: { total: '94211.32' } },
    });
    expect(scenarios.minimum?.input.manufactureDay).toBeUndefined();
    expect(scenarios.maximum?.input.manufactureDay).toBeUndefined();
  });

  it('calculates Tajik fees from equivalent USD and CNY assessed values', () => {
    const usd = quote('TJ');
    const cny = quote('TJ', { currency: 'CNY', price: '140000', transactionRate: '1.428571428571', usdRate: '10' });
    expect(cny.total).toBe(usd.total);
    expect(cny.lines.map(line => line.amount)).toEqual(usd.lines.map(line => line.amount));
  });

  it.each([['petrol', '3637.90'], ['phev', '2937.90'], ['bev', '140.00']] as const)(
    'preserves the audited production-year Turkmen fee for %s', (powertrain, total) => {
      expect(quote('TM', { manufactureDate: '2026-01', powertrain }).total).toBe(total);
    },
  );

  it('Turkmenistan uses personal value, the completed-year duty band and official border charges', () => {
    expect(quote('TM', { freight: '1000', insurance: '100' })).toMatchObject({
      status: 'reference', currency: 'TMT', total: '30237.90',
    });
    expect(quote('TM', { powertrain: 'phev' }).total).toBe('16237.90');
    expect(quote('TM', { powertrain: 'bev' }).total).toBe('140.00');
    expect(quote('TM', { price: '1000' }).lines.find(({ id }) => id === 'duty')?.amount).toBe('6993.00');
    expect(quote('TM', { manufactureDate: '2022-01' }).lines.find(({ id }) => id === 'duty')?.amount).toBe('35000.00');
    expect(quote('TM', { currency: 'CNY', transactionRate: '0.5', price: '140000', usdRate: '3.5' }).total).toBe('30237.90');
  });

  it.each([
    [{ manufactureDate: '2021-12' }, 'tm_age_limit'],
    [{ steering: 'right' }, 'tm_steering_limit'],
    [{ steering: 'left', steeringConverted: 'yes' }, 'tm_steering_limit'],
    [{ displacementCc: '3501' }, 'tm_displacement_review'],
    [{ powertrain: 'erev' }, 'powertrain_rules_pending'],
  ] as const)('does not quote a Turkmenistan restriction or unverified classification (%o)', (changes, reason) => {
    expect(quote('TM', changes)).toMatchObject({ status: 'needs_review', total: null, reason });
  });
});
