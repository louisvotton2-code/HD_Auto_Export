const errors: Record<string, string> = {
  invalid_option: 'invalid_number',
  invalid_decimal: 'invalid_number',
  must_be_positive: 'positive_required',
  invalid_month: 'invalid_date',
  invalid_date: 'invalid_date',
  manufacture_after_customs: 'future_manufacture',
};

const reasons: Record<string, string> = {
  company_rules_pending: 'company_pending',
  powertrain_rules_pending: 'powertrain_pending',
  recycling_rules_pending: 'power_pending',
  ru_recycling_age_review: 'ru_recycling_age_review',
  rule_date_outside_reference: 'year_pending',
  kz_declaration_review: 'kz_declaration_review',
  kz_vehicle_age_limit: 'kz_vehicle_age_limit',
  kz_vehicle_age_boundary: 'kz_vehicle_age_boundary',
  kz_emission_class_review: 'kz_emission_class_review',
  kz_emission_class_limit: 'kz_emission_class_limit',
  kz_steering_limit: 'kz_steering_limit',
  kg_commodity_code_review: 'kg_commodity_code_review',
  kg_company_age_review: 'kg_company_age_review',
  kg_personal_fee_review: 'kg_personal_fee_review',
  uz_age_boundary: 'uz_age_boundary',
  uz_classification_review: 'uz_classification_review',
  uz_classic_age_review: 'uz_classic_age_review',
  ge_classification_review: 'ge_classification_review',
  am_ev_rules_pending: 'am_ev_rules_pending',
  am_ev_quota_ineligible: 'am_ev_quota_ineligible',
  al_emissions_ineligible: 'al_emissions_ineligible',
  by_rule_date_outside_reference: 'by_date_pending',
  tj_age_limit: 'tj_age_limit',
  tj_electric_age_review: 'tj_electric_age_review',
  tj_rule_date_outside_reference: 'tj_year_pending',
  tm_age_limit: 'tm_age_limit',
  tm_steering_limit: 'tm_steering_limit',
  tm_displacement_review: 'tm_displacement_review',
};

export function calculatorErrorKey(code: string) {
  return errors[code] ?? 'invalid_number';
}

export function calculatorReasonKey(code: string | null) {
  return reasons[code ?? ''] ?? 'country_pending';
}
