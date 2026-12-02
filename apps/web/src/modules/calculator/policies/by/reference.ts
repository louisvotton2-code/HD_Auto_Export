import { Amount } from '../../core/decimal';
import { tariffLine } from '../../core/tariff-line';
import type { Powertrain, ReferencePolicyFacts, ReferencePolicyResult } from '../../core/types';
import { personalCombustionDuty, throughEaeuAnniversary } from '../eaeu-personal';

export const BY_REFERENCE_VERSION = 'by-personal-2026.12.02-v1';
export const BY_REFERENCE_SOURCE = 'https://www.customs.gov.by/calc/';

export function usesBelarusSeparateRates(powertrain: Powertrain | '') {
  return powertrain === 'bev' || powertrain === 'erev';
}

/** Ordinary personal-use scope assumes a Belarusian citizen or permanent resident. */
export function calculateByReference(facts: ReferencePolicyFacts): ReferencePolicyResult {
  const { input } = facts;
  // The current national personal M1 recycling schedule took effect on April 29.
  if (input.customsDate < '2026-04-29' || input.customsDate > '2027-12-31')
    return { reason: 'by_rule_date_outside_reference', lines: [], additionalCosts: [] };

  const customsFee = new Amount(120);
  const recent = throughEaeuAnniversary(facts, 3);
  const recycling = new Amount(recent ? '624.92' : '1282.02');
  const lines = [
    tariffLine('customsFee', customsFee, customsFee.toFixed(), 'BY.clearance', { fee: customsFee.toFixed() }),
    tariffLine('recycling', recycling, recycling.toFixed(),
      recent ? 'BY.recyclingYoung' : 'BY.recyclingOld', { fee: recycling.toFixed() }),
  ];
  if (!usesBelarusSeparateRates(input.powertrain))
    return { lines: [personalCombustionDuty('BY', facts), ...lines], additionalCosts: [] };

  const value = new Amount(input.price).mul(input.transactionRate);
  const duty = value.mul('0.15');
  // Decree 92 as amended by 428: qualifying BEVs through five years get 0% VAT.
  const vatRelief = input.powertrain === 'bev' && throughEaeuAnniversary(facts, 5);
  const vat = vatRelief ? new Amount(0) : value.add(duty).mul('0.20');
  return {
    lines: [
      tariffLine('duty', duty, `${value} × 15%`, 'BY.standardDuty', { value: value.toFixed() }),
      tariffLine('vat', vat, vatRelief ? '0' : `(${value} + ${duty}) × 20%`,
        vatRelief ? 'BY.bevVatRelief' : 'BY.standardVat', { value: value.toFixed(), duty: duty.toFixed() }),
      ...lines,
    ],
    additionalCosts: [],
  };
}
