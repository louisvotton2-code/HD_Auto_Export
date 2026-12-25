'use client';

import { useId } from 'react';
import { useTranslations } from 'next-intl';
import type { VehicleEstimateDraft } from '../application/vehicle-estimate';
import type { CalculationInput } from '../core/types';

type Field = 'kgCommodityCode' | 'kzEmissionClass' | 'amEvQuotaApproved'
  | 'alVatImportTaxable' | 'vehicleRegistration' | 'mileageKm';

export function DocumentedCalculatorFields({ input, errors, fieldClass, onChange }: {
  input: CalculationInput | VehicleEstimateDraft;
  errors: Record<string, string>;
  fieldClass: string;
  onChange: (field: Field, value: string | undefined) => void;
}) {
  const t = useTranslations('CalculatorDocs');
  const prefix = useId();
  const confirmed = [['yes', t('confirmed')]] as const;

  function select(field: Field, options: readonly (readonly [string, string])[]) {
    const id = `${prefix}-${field}`;
    return <div className={fieldClass}>
      <label htmlFor={id}>{t(field)}</label>
      <select id={id} name={field} value={input[field] ?? ''}
        aria-invalid={Boolean(errors[field])}
        aria-describedby={field === 'kzEmissionClass' ? `${id}-hint` : undefined}
        onChange={event => onChange(field, field === 'kzEmissionClass' ? event.target.value : event.target.value || undefined)}>
        <option value="">{t('unconfirmed')}</option>
        {options.map(([value, label]) => <option key={value} value={value}>{label}</option>)}
      </select>
      {field === 'kzEmissionClass' && <small id={`${id}-hint`}>{t('kzEmissionEstimateHint')}</small>}
    </div>;
  }

  return <>
    {input.country === 'KG' && input.importerType === 'company' && input.powertrain === 'petrol' && Number(input.displacementCc) > 2800
      && select('kgCommodityCode', ['8703231983', '8703231988', '8703241091', '8703241092', '8703241098'].map(code => [code, code] as const))}
    {input.country === 'KZ' && input.customsDate >= '2026-12-30' && select('kzEmissionClass', [
      ['meets_class_5', t('meetsClass5')], ['below_class_5', t('belowClass5')],
    ])}
    {input.country === 'AM' && input.powertrain === 'bev' && input.customsDate.startsWith('2026-')
      && select('amEvQuotaApproved', confirmed)}
    {input.country === 'AL' && input.powertrain === 'bev' && <>
      {select('alVatImportTaxable', confirmed)}
      {input.alVatImportTaxable === 'yes' && <>
        {select('vehicleRegistration', [['never_registered', t('neverRegistered')], ['registered', t('registered')]])}
        <div className={fieldClass}>
          <label htmlFor={`${prefix}-mileageKm`}>{t('mileageKm')} · km</label>
          <input id={`${prefix}-mileageKm`} name="mileageKm" type="text" inputMode="numeric" value={input.mileageKm ?? ''}
            aria-invalid={Boolean(errors.mileageKm)} autoComplete="off"
            onChange={event => onChange('mileageKm', event.target.value || undefined)} />
        </div>
      </>}
    </>}
  </>;
}
