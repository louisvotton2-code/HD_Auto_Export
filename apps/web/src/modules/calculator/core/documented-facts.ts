import { parseCustomsDate } from './dates';
import type { CalculationInput, CountryCode } from './types';

type Validator = (value: string, input: Record<string, unknown>) => boolean;
const positiveLocalValue = (value: string) => /^\d{1,18}(?:\.\d{1,2})?$/.test(value) && Number(value) > 0;
const checks = {
  manufactureDay: (s, i) => Boolean(parseCustomsDate(s)) && s.slice(0, 7) === i.manufactureDate,
  manufactureYear: s => /^[1-9]\d{3}$/.test(s),
  vehicleRegistration: s => s === 'never_registered' || s === 'registered',
  mileageKm: s => /^\d{1,10}$/.test(s),
  seatCount: s => /^[1-9]\d?$/.test(s),
  alRegistrationValueAll: positiveLocalValue,
  alVatImportTaxable: s => s === 'yes',
  alEmissionEligible: s => s === 'yes' || s === 'no',
  amCustomsValueAmd: positiveLocalValue,
  amEvQuotaApproved: s => s === 'yes',
  kgCommodityCode: s => ['8703231983', '8703231988', '8703241091', '8703241092', '8703241098'].includes(s),
  kgRegistrationMarketValueKgs: positiveLocalValue,
  kgHybridRegistrationRelief: s => s === 'eligible',
  kzEmissionClass: s => s === 'meets_class_5' || s === 'below_class_5' || s === '',
  uzClassicRecyclingExemption: s => s === 'approved',
  geChinaOriginPreference: s => s === 'approved',
  gePriorScheduleEligible: s => s === 'approved',
  geVehicleClass: s => s === 'classic' || s === 'sport',
  steeringConverted: s => s === 'yes',
  kzDeclaration: s => ['personal', 'goods', 'wto'].includes(s),
  ruPowerBasis: s => s === 'declared',
  ruPersonalRelief: s => s === 'eligible' || s === 'ineligible',
} satisfies Partial<Record<keyof CalculationInput, Validator>>;

const countrySpecificFacts = {
  UZ: ['uzClassicRecyclingExemption'],
  KG: ['kgCommodityCode', 'kgRegistrationMarketValueKgs', 'kgHybridRegistrationRelief'],
  KZ: ['kzEmissionClass'],
  AM: ['amCustomsValueAmd', 'amEvQuotaApproved'],
  GE: ['geVehicleClass'],
  AL: ['alVatImportTaxable', 'alEmissionEligible'],
} as const satisfies Partial<Record<CountryCode, readonly (keyof CalculationInput)[]>>;

export function keepCountrySpecificFacts<T extends Pick<CalculationInput, 'country'>>(input: T): T {
  const facts = { ...input };
  const keys = facts as Partial<CalculationInput>;
  for (const [owner, fields] of Object.entries(countrySpecificFacts)) {
    if (owner !== facts.country) for (const field of fields) delete keys[field];
  }
  return facts;
}

export const documentedFields = Object.keys(checks) as Array<keyof typeof checks>;
export function invalidDocumentedFields(input: Record<string, unknown>) {
  return documentedFields.filter(key => {
    const value = input[key];
    return value !== undefined && (typeof value !== 'string' || !checks[key](value, input));
  });
}

/** Decision 74: a verified year with no month is July 1 on a personal EAEU declaration. */
export function applyDocumentedYear(input: CalculationInput): CalculationInput {
  if (input.manufactureDate || input.manufactureDay !== undefined || !input.manufactureYear || !/^[1-9]\d{3}$/.test(input.manufactureYear)
    || input.importerType !== 'individual' || !['KG', 'KZ', 'RU', 'AM', 'BY'].includes(input.country)
    || (input.country !== 'BY' && !['petrol', 'diesel', 'hev', 'phev'].includes(input.powertrain)) || (input.country === 'KZ' && input.kzDeclaration && input.kzDeclaration !== 'personal'))
    return input;
  return { ...input, manufactureDate: input.manufactureYear + '-07', manufactureDay: input.manufactureYear + '-07-01' };
}
