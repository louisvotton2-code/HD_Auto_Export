import type { DestinationCountryCode } from '@/shared/lib/destination-country';
import type { TajikTariffField } from './tajik-input';

export type CountryCode = DestinationCountryCode;
export type ImporterType = 'individual' | 'company';
export type Powertrain = 'petrol' | 'diesel' | 'hev' | 'phev' | 'erev' | 'bev';
export type TransactionCurrency = 'CNY' | 'USD';

/** Empty strings represent facts the user has not supplied, never a zero value. */
export interface CalculationInput extends Partial<Record<TajikTariffField, string>> {
  country: CountryCode;
  importerType: ImporterType;
  powertrain: Powertrain;
  price: string;
  currency: TransactionCurrency;
  displacementCc: string;
  powerHp: string;
  manufactureDate: string;
  customsDate: string;
  freight: string;
  insurance: string;
  steering: 'left' | 'right';
  /** Destination currency per one unit of the transaction currency. */
  transactionRate: string;
  /** Destination currency per one EUR. */
  euroRate: string;
  /** Destination currency per USD for policies with USD-denominated charges. */
  usdRate?: string;
  /** Documentary facts are optional. A model year or sales specification is not a customs ruling. */
  manufactureDay?: string;
  manufactureYear?: string;
  mileageKm?: string;
  vehicleRegistration?: 'never_registered' | 'registered';
  seatCount?: string;
  alRegistrationValueAll?: string;
  alVatImportTaxable?: 'yes';
  alEmissionEligible?: 'yes' | 'no';
  amCustomsValueAmd?: string;
  amEvQuotaApproved?: 'yes';
  kgCommodityCode?: '8703231983' | '8703231988' | '8703241091' | '8703241092' | '8703241098';
  kgRegistrationMarketValueKgs?: string;
  kgHybridRegistrationRelief?: 'eligible';
  kzEmissionClass?: 'meets_class_5' | 'below_class_5' | '';
  uzClassicRecyclingExemption?: 'approved';
  geChinaOriginPreference?: 'approved';
  gePriorScheduleEligible?: 'approved';
  geVehicleClass?: 'classic' | 'sport';
  steeringConverted?: 'yes';
  kzDeclaration?: 'personal' | 'goods' | 'wto';
  ruPowerBasis?: 'declared';
  ruPersonalRelief?: 'eligible' | 'ineligible';
  /** Preserved for older calculator drafts that contain this field. */
  condition?: 'new' | 'used';
}

export interface CalculationLine {
  id: string;
  amount: string;
  /** A human-readable mathematical expression, without localized prose. */
  formula: string;
  /** Policy-selected explanation and actual operands; language is supplied by UI. */
  method?: {
    key: string;
    params: Record<string, string | number>;
  };
}

export interface CalculationExtraLine extends CalculationLine {
  kind: 'one_time_estimate' | 'annual';
}

export interface ReferencePolicyFacts {
  input: CalculationInput;
  ageMonths: number;
  ageYears: number;
}

export interface ReferencePolicyResult {
  lines: CalculationLine[];
  additionalCosts: CalculationExtraLine[];
  assumptions?: string[];
  reason?: string;
}

/** Status and diagnostic codes are presentation independent; the UI translates them. */
export interface CalculationResult {
  status: 'incomplete' | 'invalid' | 'needs_review' | 'reference';
  currency: string;
  lines: CalculationLine[];
  total: string | null;
  missingFields: string[];
  fieldErrors: Record<string, string>;
  reason: string | null;
  ruleVersion: string | null;
  quality: 'reference_only';
  excludedCosts: string[];
  additionalCosts: CalculationExtraLine[];
  assumptions: string[];
}

export interface CalendarDate {
  year: number;
  month: number;
  day: number;
}
