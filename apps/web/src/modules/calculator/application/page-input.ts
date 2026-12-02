import { needsTajikTariffInputs } from '../core/tajik-input';
import { applyDocumentedYear } from '../core/documented-facts';
import type { CountryRecord } from '../config/countries';
import { usesBelarusSeparateRates } from '../policies/by/reference';
import type { CalculationInput, Powertrain } from '../core/types';

export function usesAssessedPrice(country: string, powertrain: unknown) {
  return country === 'TJ' || country === 'BY' || (country === 'KZ' && powertrain === 'bev');
}

export function usesEngineDisplacement(country: string, powertrain: Powertrain | '') {
  return powertrain !== 'bev' && !(powertrain === 'erev' && (country === 'KG' || country === 'BY'));
}

export function showsEuroRate(country: CountryRecord, powertrain: Powertrain | '') {
  if (!country.needsEuroRate) return false;
  if (country.code === 'TJ') return needsTajikTariffInputs(country.code, powertrain);
  return country.code !== 'BY' || !usesBelarusSeparateRates(powertrain);
}

/**
 * Hidden legacy identity values must not leak across country pages. The v0.1 core
 * still requires an identity; `individual` here is the reference adapter's value,
 * not a claim that a country without a selector covers both legal identities.
 * API callers keep their explicit identity and are never normalized by this helper.
 */
export function normalizePageInput(
  input: CalculationInput,
  country: CountryRecord,
): CalculationInput {
  return applyDocumentedYear({
    ...input,
    country: country.code,
    // The KZ goods form accepts the complete customs value in its single price field.
    // Transport saved on another country's form must not be silently added to it.
    ...(country.code === 'KZ' && input.powertrain === 'bev' ? { freight: '0', insurance: '0' } : {}),
    importerType:
      country.hasImporterChoice && input.country === country.code
        ? input.importerType
        : 'individual',
  });
}
