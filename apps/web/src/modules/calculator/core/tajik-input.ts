import type { CalculationInput, Powertrain } from './types';

export const TAJIK_TARIFF_FIELDS = ['tjDutyPercent', 'tjExcisePercent', 'tjExciseMinimum'] as const;
export const TAJIK_GENERAL_TARIFF = {
  tjDutyPercent: '10',
  tjExcisePercent: '14',
  tjExciseMinimum: '0.20',
} as const satisfies Record<(typeof TAJIK_TARIFF_FIELDS)[number], string>;

export type TajikTariffField = (typeof TAJIK_TARIFF_FIELDS)[number];

export function needsTajikTariffInputs(country: string, powertrain: Powertrain | ''): boolean {
  return country === 'TJ' && (powertrain === 'petrol' || powertrain === 'diesel' || powertrain === 'hev' || powertrain === 'phev');
}


/** Verified production year only. Never substitute the model year or invent a month. */
export function tajikDocumentedManufactureYear(input: CalculationInput): number | null {
  return input.country === 'TJ' && input.manufactureDate === ''
    && typeof input.manufactureYear === 'string' && /^[1-9]\d{3}$/.test(input.manufactureYear)
    ? Number(input.manufactureYear)
    : null;
}
