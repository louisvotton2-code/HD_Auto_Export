import type { PublicVehicle, PublicVehicleInline } from '@hd/contracts/public';
import type { CalculationInput, CountryCode, Powertrain } from '../index';
import { Amount } from '../core/decimal';
import { deriveRates, type ExchangeRateSnapshot } from '../infrastructure/exchange-rates';
import { getCountryByCode } from '../config/countries';
import { convertTransactionPrice, DEFAULT_STEERING, getTajikTariffDefaults, KAZAKHSTAN_ESTIMATE_DEFAULTS } from './defaults';
import { powerBasis } from './power-basis';
import { vehicleManufactureFacts } from './manufacture-estimate';
import { keepCountrySpecificFacts } from '../core/documented-facts';

/** The UI can leave unknown enums empty; the core's required-field checks accept empty text. */
export type VehicleEstimateDraft = Omit<CalculationInput, 'powertrain' | 'condition' | 'steering'> & {
  powertrain: Powertrain | '';
  condition: 'new' | 'used' | '';
  steering: 'left' | 'right' | '' | undefined;
};

const supportedPowertrains = new Set(['petrol', 'diesel', 'hev', 'phev', 'erev', 'bev']);

export type VehicleEstimateSource = PublicVehicle & Pick<PublicVehicleInline, 'technicalDetails'>;

function positivePower(value: number | null | undefined): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0;
}

export function vehicleEstimatePower(vehicle: VehicleEstimateSource) {
  const { powerHp, powertrain } = vehicle.facts;
  // Public power fields do not certify the 30-minute motor output, or its sum with ICE power.
  if (powerBasis(powertrain) !== 'power') return null;
  if (positivePower(powerHp)) return { hp: String(powerHp), source: 'reported' as const };
  if (!supportedPowertrains.has(powertrain) || powertrain === 'bev') return null;

  const { engineHp, engineKw } = vehicle.technicalDetails?.power ?? {};
  if (positivePower(engineHp)) return { hp: String(engineHp), source: 'engineHp' as const };
  if (!positivePower(engineKw)) return null;

  // Keep enough precision for fee brackets and stay within the full calculator draft format.
  const hp = new Amount(engineKw).times('1.35962').toDecimalPlaces(12);
  return hp.gt(0) ? { hp: hp.toFixed(), source: 'engineKw' as const } : null;
}

function vehicleTransactionPrice(vehicle: VehicleEstimateSource) {
  const projected = vehicle.displayPrice?.status === 'ready' ? vehicle.displayPrice.money : null;
  const money = projected?.currency === 'USD' ? projected : vehicle.price.money;
  const currency = money?.currency === 'CNY' ? 'CNY' : 'USD';
  const price = money && (money.currency === 'USD' || money.currency === 'CNY') ? money.amount : '';
  return { price, currency } as const;
}

// A visible field can use the default without turning it into an explicit vehicle fact.
function initialSteering(country: CountryCode) {
  return getCountryByCode(country)?.needsSteering ? undefined : '';
}

export function createVehicleEstimateDraft(
  vehicle: VehicleEstimateSource,
  country: CountryCode,
  date: string,
  rates: ExchangeRateSnapshot,
): VehicleEstimateDraft {
  const facts = vehicle.facts;
  const { price, currency } = vehicleTransactionPrice(vehicle);
  return {
    country,
    importerType: 'individual',
    powertrain: supportedPowertrains.has(facts.powertrain) ? facts.powertrain as Powertrain : '',
    price,
    currency,
    displacementCc: facts.engineCc !== null && facts.engineCc > 0 ? String(facts.engineCc) : '',
    powerHp: vehicleEstimatePower(vehicle)?.hp ?? '',
    ...vehicleManufactureFacts(vehicle),
    ...(facts.registrationStatus === 'never_registered' || facts.registrationStatus === 'registered'
      ? { vehicleRegistration: facts.registrationStatus } : {}),
    ...(facts.mileageKm != null ? { mileageKm: String(facts.mileageKm) } : {}),
    customsDate: date,
    freight: '',
    insurance: '',
    steering: initialSteering(country),
    ...(country === 'KZ' ? { kzEmissionClass: KAZAKHSTAN_ESTIMATE_DEFAULTS.kzEmissionClass } : {}),
    condition: facts.registrationStatus === 'never_registered'
      ? 'new'
      : facts.registrationStatus === 'registered' ? 'used' : '',
    ...getTajikTariffDefaults(country),
    ...deriveRates(rates, country, currency),
  };
}

export function retargetVehicleEstimateDraft(
  input: VehicleEstimateDraft,
  country: CountryCode,
  rates: ExchangeRateSnapshot,
  vehicle: VehicleEstimateSource,
): VehicleEstimateDraft {
  let price = input.price;
  if ((input.country === 'TJ' || input.country === 'BY') && country !== input.country) {
    const published = vehicleTransactionPrice(vehicle);
    price = published.currency === input.currency
      ? published.price
      : convertTransactionPrice(published.price, published.currency, input.currency, rates);
  }
  const enteringKazakhstan = country === 'KZ' && input.country !== country;
  return keepCountrySpecificFacts({
    ...getTajikTariffDefaults(country),
    ...input,
    steering: input.country === country ? input.steering : input.steering || initialSteering(country),
    ...(enteringKazakhstan ? KAZAKHSTAN_ESTIMATE_DEFAULTS : {}),
    ...(country === 'AL' ? { condition: vehicle.facts.registrationStatus === 'never_registered' ? 'new' as const : 'used' as const } : {}),
    price,
    country,
    importerType: 'individual' as const,
    ...deriveRates(rates, country, input.currency),
  });
}

export function vehicleEstimateSteering(draft: VehicleEstimateDraft) {
  return draft.steering ?? (getCountryByCode(draft.country)?.needsSteering ? DEFAULT_STEERING : '');
}

/** Empty enum text remains missing to the existing core. */
export function vehicleEstimateInput(draft: VehicleEstimateDraft): CalculationInput {
  return { ...draft, steering: vehicleEstimateSteering(draft) } as CalculationInput;
}

export function vehicleEstimateIdentity(vehicle: VehicleEstimateSource): string {
  return JSON.stringify([vehicle.id, vehicle.facts, vehicle.price, vehicle.displayPrice, vehicle.manufacture, vehicleEstimatePower(vehicle)]);
}

export function vehicleEstimateMissingLabel(locale: string): string {
  return locale === 'zh' ? '请选择' : locale === 'ru' ? 'Выберите' : 'Select';
}
