import { documentedFields, invalidDocumentedFields } from '../core/documented-facts';
import { powerBasis } from './power-basis';
import { getCountryByCode } from '../config/countries';
import { CALCULATOR_POWERTRAINS, isEnginePowerPrefill, retiredDocumentaryFields } from './draft';
import { vehicleEstimateSteering, type VehicleEstimateDraft } from './vehicle-estimate';
import { CENTRAL_ASIA_EXCHANGE_CURRENCIES, EXCHANGE_CURRENCIES, LEGACY_EXCHANGE_CURRENCIES, REFERENCE_FX_SNAPSHOT, type ExchangeRateSnapshot } from '../infrastructure/exchange-rates';
import { parseCustomsDate, parseManufactureMonth } from '../core/dates';
import { TAJIK_TARIFF_FIELDS } from '../core/tajik-input';
import { readManufactureEstimate } from './manufacture-estimate';
import { isManufactureMonthRange } from './manufacture-range';

const key = 'hd-estimate';
const maxLength = 6000;
const seedKeys = ['version', 'sourceId', 'input', 'rates'] as const;
const inputKeys = [
  'country', 'importerType', 'powertrain', 'price', 'currency', 'displacementCc', 'powerHp',
  'manufactureDate', 'customsDate', 'freight', 'insurance', 'steering',
  'transactionRate', 'euroRate', 'usdRate', 'condition',
] as const;

export type VehicleEstimateSeed = {
  version: 1;
  sourceId: string;
  input: VehicleEstimateDraft;
  rates: ExchangeRateSnapshot;
  enginePowerPrefill?: true;
  customsDateEdited?: true;
};

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}
function exactKeys(value: Record<string, unknown>, keys: readonly string[]): boolean {
  return Object.keys(value).length === keys.length && keys.every((name) => Object.hasOwn(value, name));
}
function decimal(value: unknown, positive = false): boolean {
  return typeof value === 'string' && /^\d{1,18}(?:\.\d{1,12})?$/.test(value)
    && (!positive || Number(value) > 0);
}

export function parseEstimateRates(value: unknown): ExchangeRateSnapshot | null {
  if (!record(value) || !exactKeys(value, ['status', 'source', 'asOf', 'rates'])
    || !(value.status === 'reference' && value.source === 'reference_snapshot'
      || value.status === 'live' && value.source === 'open.er-api.com')
    || typeof value.asOf !== 'string' || !parseCustomsDate(value.asOf)
    || !record(value.rates)
    || value.rates.USD !== '1') return null;
  const tiers = [EXCHANGE_CURRENCIES, CENTRAL_ASIA_EXCHANGE_CURRENCIES, LEGACY_EXCHANGE_CURRENCIES];
  const currencies = tiers.find(tier => exactKeys(value.rates as Record<string, unknown>, tier));
  if (!currencies) return null;
  for (const currency of currencies) {
    const rate = value.rates[currency];
    // The existing reference cross-rate keeps Decimal's 40 significant digits.
    if (typeof rate !== 'string' || !/^\d{1,18}(?:\.\d{1,40})?$/.test(rate)
      || Number(rate) <= 0) return null;
  }
  const snapshot = value as ExchangeRateSnapshot;
  if (currencies === EXCHANGE_CURRENCIES) return snapshot;
  return { ...snapshot, rates: { ...REFERENCE_FX_SNAPSHOT.rates, ...snapshot.rates } };
}

/** A same-country saved draft retains its display/conversion snapshot, including GE/USD. */
export function readStoredEstimateRates(raw: string | null, country: string): ExchangeRateSnapshot | null {
  if (!raw || raw.length > 12_000) return null;
  try {
    const value: unknown = JSON.parse(raw);
    return record(value) && record(value.input) && value.input.country === country
      ? parseEstimateRates(value.rates) : null;
  } catch { return null; }
}

/** Untrusted fragment data is validated independently of stored calculator drafts. */
export function parseVehicleEstimateSeed(value: unknown): VehicleEstimateSeed | null {
  if (!record(value)) return null;
  const hasEstimate = Object.hasOwn(value, 'manufactureEstimate');
  const hasRange = Object.hasOwn(value, 'manufactureRange');
  const hasEnginePowerPrefill = Object.hasOwn(value, 'enginePowerPrefill');
  const editedDate = Object.hasOwn(value, 'customsDateEdited');
  if (editedDate && value.customsDateEdited !== true) return null;
  if (!exactKeys(value, [
    ...seedKeys, ...(editedDate ? ['customsDateEdited'] : []), ...(hasEstimate ? ['manufactureEstimate'] : []), ...(hasRange ? ['manufactureRange'] : []),
    ...(hasEnginePowerPrefill ? ['enginePowerPrefill'] : []),
  ])
    || value.version !== 1 || typeof value.sourceId !== 'string'
    || !/^[A-Za-z0-9][A-Za-z0-9_-]{0,99}$/.test(value.sourceId)
    || !record(value.input)
    || !record(value.rates)) return null;
  const input = { ...value.input };
  if (hasEnginePowerPrefill && !isEnginePowerPrefill(value.enginePowerPrefill, input.powertrain, input.powerHp)) return null;
  const tariffFields = input.country === 'TJ' ? TAJIK_TARIFF_FIELDS.filter(key => Object.hasOwn(input, key)) : [];
  const evidence = documentedFields.filter(key => Object.hasOwn(input, key));
  if (!exactKeys(input, [...inputKeys, ...tariffFields, ...evidence])) return null;
  for (const field of evidence) if (retiredDocumentaryFields.has(field)) delete input[field];
  if (invalidDocumentedFields(input).length) return null;
  for (const field of tariffFields) if (input[field] !== '' && !decimal(input[field])) return null;
  for (const field of inputKeys) if (typeof input[field] !== 'string' || input[field].length > 64) return null;
  if (!getCountryByCode(String(input.country))
    || !['individual', 'company'].includes(String(input.importerType))
    || !['', ...CALCULATOR_POWERTRAINS].includes(String(input.powertrain))
    || !['USD', 'CNY'].includes(String(input.currency))
    || !['', 'left', 'right'].includes(String(input.steering))
    || !['', 'new', 'used'].includes(String(input.condition))) return null;
  for (const field of ['price', 'displacementCc', 'powerHp', 'freight', 'insurance'] as const)
    if (input[field] !== '' && !decimal(input[field])) return null;
  const unusedEuroRate = input.euroRate === '' && (input.country === 'TJ' && input.powertrain === 'bev'
    || input.country === 'BY' && (input.powertrain === 'bev' || input.powertrain === 'erev'));
  if (!decimal(input.transactionRate, true) || !decimal(input.usdRate, true)
    || (!unusedEuroRate && !decimal(input.euroRate, true))) return null;
  if ((input.manufactureDate !== '' && !parseManufactureMonth(input.manufactureDate as string))
    || (!(editedDate && input.customsDate === '') && !parseCustomsDate(input.customsDate as string))) return null;
  if (hasEstimate && !readManufactureEstimate(value.manufactureEstimate, input.manufactureDate)) return null;
  if (hasRange && (hasEstimate || input.manufactureDate !== '' || !isManufactureMonthRange(value.manufactureRange))) return null;
  const rates = parseEstimateRates(value.rates);
  if (!rates) return null;
  // Keep the facts and rates from old links, dropping obsolete date assumptions.
  return {
    version: 1,
    sourceId: value.sourceId,
    input: { ...input, ...(hasEstimate ? { manufactureDate: '' } : {}),
      ...(input.country === 'RU' && powerBasis(input.powertrain) !== 'power' && input.ruPowerBasis !== 'declared'
        ? { powerHp: '' } : {}) } as VehicleEstimateDraft,
    rates,
    ...(editedDate ? { customsDateEdited: true } : {}),
    ...(hasEnginePowerPrefill && powerBasis(input.powertrain) === 'power' ? { enginePowerPrefill: true } : {}),
  };
}

export function createVehicleEstimateFragment(seed: VehicleEstimateSeed): string | null {
  const input = { ...seed.input, steering: vehicleEstimateSteering(seed.input) };
  // Local state can retain edits for a return to TJ. Do not export them to another route.
  if (input.country !== 'TJ') for (const field of TAJIK_TARIFF_FIELDS) delete input[field];
  const parsed = parseVehicleEstimateSeed({ ...seed, input });
  if (!parsed) return null;
  const fragment = `#${key}=${encodeURIComponent(JSON.stringify(parsed))}`;
  return fragment.length <= maxLength ? fragment : null;
}

/** Preserve unrelated fragment parameters; malformed or wrong-country seeds are never consumed. */
export function readVehicleEstimateFragment(hash: string, country: string): {
  seed: VehicleEstimateSeed;
  remainingHash: string;
} | null {
  if (!hash.startsWith('#') || hash.length > maxLength) return null;
  const parts = hash.slice(1).split('&');
  const entries = parts.filter((part) => part.startsWith(`${key}=`));
  if (entries.length !== 1) return null;
  try {
    const seed = parseVehicleEstimateSeed(JSON.parse(decodeURIComponent(entries[0].slice(key.length + 1))));
    if (!seed || seed.input.country !== country) return null;
    const rest = parts.filter((part) => part !== entries[0]).join('&');
    return { seed, remainingHash: rest ? `#${rest}` : '' };
  } catch {
    return null;
  }
}
