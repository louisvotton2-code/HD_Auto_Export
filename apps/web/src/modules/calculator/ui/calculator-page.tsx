'use client';

import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { useLocale, useTranslations } from 'next-intl';
import type { Locale } from '@/i18n/routing';
import { NavigationLink as Link } from '@/shared/ui/navigation-link';
import { siteConfig } from '@/shared/config/site';
import { Icon } from '@/shared/ui/icon';
import { CountryFlag } from '@/shared/ui/country-flag';
import { useDestinationCountry } from '@/shared/ui/use-destination-country';
import { DestinationCountryUrlObserver } from '@/shared/ui/destination-country-url-observer';
import { formatDisplayAmount } from '@/shared/lib/display-amount';
import { DecimalDisplayInput } from './decimal-display-input';
import { fieldDisplayPrecision } from './field-display-precision';
import { powerBasis } from '../application/power-basis';
import { DocumentedCalculatorFields } from './documented-calculator-fields';
import { NumericDateInput } from './numeric-date-input';
import { useValueHighlight } from '@/shared/ui/interaction-motion';
import { countries, type CountryRecord } from '../config/countries';
import { type CalculationInput, type CalculationResult, type Powertrain } from '../index';
import { convertTransactionPrice, getTajikTariffDefaults, KAZAKHSTAN_ESTIMATE_DEFAULTS } from '../application/defaults';
import { getClearanceDate, visitYearForDefault } from '../application/current-date';
import { readStoredEstimateRates, readVehicleEstimateFragment } from '../application/estimate-seed';
import { calculateEstimateForManufactureDate } from '../application/manufacture-range';
import { januaryRangeNote, manufactureRangeCopy } from '../application/manufacture-range-copy';
import { vehicleEstimateInput, vehicleEstimateMissingLabel } from '../application/vehicle-estimate';
import {
  CALCULATOR_DRAFT_STORAGE_KEY,
  CALCULATOR_POWERTRAINS,
  LEGACY_CALCULATOR_DRAFT_STORAGE_KEY,
  createCalculatorFormInput,
  restoreCalculatorDraft,
  type StoredCalculatorDraft,
} from '../application/draft';
import { convertImportAmountToUsd } from '../application/display-currency';
import { normalizePageInput, usesAssessedPrice, showsEuroRate, usesEngineDisplacement } from '../application/page-input';
import { calculatorErrorKey, calculatorReasonKey } from '../application/calculator-status';
import { needsTajikTariffInputs, tajikDocumentedManufactureYear, TAJIK_TARIFF_FIELDS, type TajikTariffField } from '../core/tajik-input';
import { getCopyQuoteFacts, type CopyQuoteText } from '../application/copy-quote';
import { CountryPolicyNotes } from './country-policy-notes';
import { FeeLine } from './fee-line';
import { ResultStamp } from './result-stamp';
import { ManufactureRangeResult } from './manufacture-range-result';
import { useCalculatorCompletion } from './use-calculator-completion';
import { feeLabelKey, formatFeeFormula, formatMethodParameters } from '../application/fee-presentation';
import type { CalculationLine } from '../core/types';
import {
  deriveRates,
  EXCHANGE_RATE_ATTRIBUTION,
  type ExchangeRateSnapshot,
} from '../infrastructure/exchange-rates';

type InputField =
  | 'price'
  | 'displacementCc'
  | 'powerHp'
  | 'manufactureDate'
  | 'customsDate'
  | 'freight'
  | 'insurance'
  | 'transactionRate'
  | 'euroRate'
  | 'usdRate'
  | TajikTariffField;

export function CalculatorPage({
  country,
  initialDate,
  initialRates,
}: {
  country: CountryRecord;
  initialDate: string;
  initialRates: ExchangeRateSnapshot;
}) {
  const t = useTranslations('Calculator');
  const tc = useTranslations('Countries');
  const tf = useTranslations('Fees');
  const te = useTranslations('Errors');
  const tr = useTranslations('Reasons');
  const ta = useTranslations('Assumptions');
  const tm = useTranslations('FeeMethods');
  const td = useTranslations('FeeDisplay');
  const tq = useTranslations('CopyQuote');
  const locale = useLocale();
  const preference = useDestinationCountry(country.code);
  const [activeRates, setActiveRates] = useState(initialRates);
  const [input, setInput] = useState(() => createCalculatorFormInput(country, initialDate, initialRates));
  const [referenceYear, setReferenceYear] = useState(visitYearForDefault(initialDate));
  const [customsDateEdited, setCustomsDateEdited] = useState(false);
  const [manualRates, setManualRates] = useState(false);
  const [enginePowerPrefill, setEnginePowerPrefill] = useState(false);
  const [ready, setReady] = useState(false);
  const [advanced, setAdvanced] = useState(true);
  const [keyboardOpen, setKeyboardOpen] = useState(false);
  const [copyState, setCopyState] = useState<'idle' | 'copied' | 'failed'>('idle');
  const [expandedFees, setExpandedFees] = useState<Set<string>>(new Set());
  const [touched, setTouched] = useState<Set<string>>(new Set());
  const countryNavRef = useRef<HTMLElement>(null);
  const pendingSeedRef = useRef<ReturnType<typeof readVehicleEstimateFragment>>(null);

  useEffect(() => {
    const raw: StoredCalculatorDraft = { current: null };
    try {
      raw.current = sessionStorage.getItem(CALCULATOR_DRAFT_STORAGE_KEY);
      if (!raw.current) raw.legacy = sessionStorage.getItem(LEGACY_CALCULATOR_DRAFT_STORAGE_KEY);
    } catch {
      /* Optional draft: unavailable storage keeps the current route's defaults. */
    }
    // The exported HTML contains the build date; fresh browser defaults use the visit date.
    // An explicitly selected clearance date takes precedence over a fresh visit default.
    // Keep the consumed seed until its state is persisted; React development effects may replay.
    const fragment = readVehicleEstimateFragment(window.location.hash, country.code)
      ?? (pendingSeedRef.current?.seed.input.country === country.code ? pendingSeedRef.current : null);
    pendingSeedRef.current = fragment;
    const rates = fragment?.seed.rates ?? readStoredEstimateRates(raw.current, country.code) ?? initialRates;
    const visitDate = getClearanceDate(new Date());
    setReferenceYear(visitYearForDefault(visitDate));
    const restored = restoreCalculatorDraft(raw, country, visitDate, rates);
    setActiveRates(rates);
    setCustomsDateEdited(Boolean(fragment ? fragment.seed.customsDateEdited : restored.customsDateEdited));
    setInput(fragment ? {
      ...getTajikTariffDefaults(country.code),
      ...(country.code === 'KZ' ? KAZAKHSTAN_ESTIMATE_DEFAULTS : {}),
      ...vehicleEstimateInput(fragment.seed.input),
      customsDate: fragment.seed.customsDateEdited ? fragment.seed.input.customsDate : visitDate,
    } : restored.input);
    setManualRates(fragment ? true : restored.manualRates);
    setEnginePowerPrefill((fragment ? fragment.seed.enginePowerPrefill : restored.enginePowerPrefill) === true);
    if (fragment) {
      // Remove only a valid consumed seed, preserving the pathname, query and other hash entries.
      try {
        window.history.replaceState(window.history.state, '', window.location.pathname + window.location.search + fragment.remainingHash);
      } catch {
        /* Optional URL cleanup must not prevent editing or calculating the validated facts. */
      }
    }
    setTouched(new Set());
    setCopyState('idle');
    setAdvanced(true);
    setExpandedFees(new Set());
    setReady(true);
  }, [country, initialDate, initialRates]);

  useEffect(() => {
    if (!ready || input.country !== country.code) return;
    pendingSeedRef.current = null;
    try {
      sessionStorage.setItem(CALCULATOR_DRAFT_STORAGE_KEY, JSON.stringify({
        input, manualRates, rates: activeRates, ...(customsDateEdited ? { customsDateEdited: true } : {}), ...(enginePowerPrefill ? { enginePowerPrefill: true } : {}),
      }));
    } catch {
      /* Optional draft. */
    }
  }, [input, customsDateEdited, manualRates, enginePowerPrefill, ready, country.code, activeRates]);

  useEffect(() => {
    const nav = countryNavRef.current;
    const active = nav?.querySelector<HTMLElement>('.country-tab.active');
    if (nav && active && nav.scrollWidth > nav.clientWidth)
      nav.scrollLeft =
        active.offsetLeft - nav.offsetLeft - (nav.clientWidth - active.clientWidth) / 2;
  }, [country.code]);

  useEffect(() => {
    const viewport = window.visualViewport;
    if (!viewport) return;
    const resize = () => setKeyboardOpen(window.innerHeight - viewport.height > 140);
    viewport.addEventListener('resize', resize);
    return () => viewport.removeEventListener('resize', resize);
  }, []);

  useEffect(() => {
    if (copyState === 'idle') return;
    const timeout = window.setTimeout(() => setCopyState('idle'), 3000);
    return () => window.clearTimeout(timeout);
  }, [copyState]);

  const normalized = useMemo(() => {
    const next = normalizePageInput(input, country);
    for (const key of [
      'price',
      'displacementCc',
      'powerHp',
      'freight',
      'insurance',
      'transactionRate',
      'euroRate',
      'usdRate',
    ] as const)
      next[key] = next[key]?.trim() ?? '';
    return next;
  }, [input, country]);
  const documentedTjYear = tajikDocumentedManufactureYear(normalized);
  const dateIsBlank = country.needsManufactureDate && normalized.manufactureDate === '' && documentedTjYear === null;
  const { rangeResult, result, showManufactureDay } = useMemo(
    () => calculateEstimateForManufactureDate(normalized, dateIsBlank ? referenceYear : null),
    [dateIsBlank, normalized, referenceYear],
  );
  const recordCalculationEdit = useCalculatorCompletion(ready && input.country === country.code &&
    result.status === 'reference' && result.total !== null);
  const rangeCopy = manufactureRangeCopy[locale as Locale];
  const tajikElectricRange = rangeResult?.kind === 'tajik-electric-age';
  const manufactureNote = rangeResult && !rangeResult.kind ? januaryRangeNote(locale as Locale, rangeResult) : undefined;
  const ageRangeNote = rangeResult?.kind === 'uzbek-tariff-age' ? rangeCopy.uzbekTariffAge
    : rangeResult?.kind === 'russian-recycling-age' ? rangeCopy.russianRecyclingAge
    : tajikElectricRange ? rangeCopy.tajikElectricAge : null;
  const showRangeMaximum = rangeResult?.maximum && (!ageRangeNote || rangeResult.maximum.result.total !== result.total);
  const totalRef = useValueHighlight(`${result.status}:${result.total}:${result.currency}`);
  const format = (amount: string) => formatDisplayAmount(amount, locale, 2);
  function usdText(amount: string) {
    const converted = convertImportAmountToUsd(amount, normalized, activeRates);
    return converted === null ? '— USD' : `≈ ${format(converted)} USD`;
  }
  const isElectric = input.powertrain === 'bev';
  const needsTajikTariff = needsTajikTariffInputs(country.code, input.powertrain);
  const needsDisplacement = usesEngineDisplacement(country.code, input.powertrain);
  const fuelGroup = !input.powertrain ? null : isElectric
    ? 'electric'
    : ['hev', 'phev', 'erev'].includes(input.powertrain)
      ? 'hybrid'
      : 'fuel';
  const scopeLabel = country.hasImporterChoice
    ? t(normalized.importerType === 'individual' ? 'personal' : 'company')
    : country.personalReference
      ? t('personal')
      : null;
  const countryName = tc(country.code);
  const pageTitle = t('pageTitle', { country: countryName });
  const titleCountryIndex = pageTitle.indexOf(countryName);
  const lines = result.lines;
  const feeDetailsId = (line: CalculationLine, additional = false) =>
    `fee-details-${country.code}-${additional ? 'extra' : 'main'}-${line.id}`;
  const visibleFeeIds = [
    ...lines.map((line) => feeDetailsId(line)),
    ...result.additionalCosts.map((line) => feeDetailsId(line, true)),
  ];
  const allFeesExpanded =
    visibleFeeIds.length > 0 && visibleFeeIds.every((id) => expandedFees.has(id));

  function toggleFee(id: string) {
    setExpandedFees((previous) => {
      const next = new Set(previous);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }

  function update<K extends keyof CalculationInput>(key: K, value: CalculationInput[K]) {
    recordCalculationEdit();
    if (key === 'customsDate') setCustomsDateEdited(true);
    const clearsEnginePower = key === 'powertrain' && powerBasis(value) !== powerBasis(input.powertrain);
    setInput((previous) => ({
      ...previous,
      [key]: value,
      ...(key === 'manufactureDate' ? { manufactureDay: undefined, manufactureYear: undefined } : {}),
      ...(clearsEnginePower ? { powerHp: '', ruPowerBasis: undefined } : {}),
      ...(key === 'powerHp' ? { ruPowerBasis: 'declared' as const } : {}),
      ...(country.needsUsdRate && previous.currency === 'USD' && key === 'transactionRate'
        ? { usdRate: value }
        : {}),
    }));
    setCopyState('idle');
    if (key === 'powerHp' || clearsEnginePower) setEnginePowerPrefill(false);
    if (key === 'transactionRate' || key === 'euroRate' || key === 'usdRate') setManualRates(true);
  }
  function changeCurrency(currency: 'CNY' | 'USD') {
    recordCalculationEdit();
    setInput((previous) => ({
      ...previous,
      currency,
      price: convertTransactionPrice(previous.price, previous.currency, currency, activeRates),
      freight: convertTransactionPrice(previous.freight, previous.currency, currency, activeRates),
      insurance: convertTransactionPrice(
        previous.insurance,
        previous.currency,
        currency,
        activeRates,
      ),
      ...deriveRates(activeRates, country.code, currency),
    }));
    setManualRates(false);
    setCopyState('idle');
  }
  function reset() {
    setCustomsDateEdited(false);
    setActiveRates(initialRates);
    const visitDate = getClearanceDate(new Date());
    setReferenceYear(visitYearForDefault(visitDate));
    setInput(createCalculatorFormInput(country, visitDate, initialRates));
    setManualRates(false);
    setTouched(new Set());
    setEnginePowerPrefill(false);
    setCopyState('idle');
    setAdvanced(true);
    setExpandedFees(new Set());
  }
  function feeLabel(line: CalculationLine) {
    const id = feeLabelKey(line);
    return tf(
      [
        'duty',
        'byUnifiedDuty',
        'customsFee',
        'recycling',
        'excise',
        'importTax',
        'vat',
        'registration',
        'plates',
        'relatedCosts',
        'luxuryExcise',
        'environmental',
        'luxuryOnce',
        'annualLuxury',
        'registrationEstimate',
      ].includes(id)
        ? id
        : 'service',
    );
  }
  function methodText(line: CalculationLine) {
    return line.method
      ? tm(line.method.key, formatMethodParameters(line.method.params, locale))
      : td('fallback');
  }
  function formulaText(line: CalculationLine) {
    return formatFeeFormula(line, result.currency, locale, {
      maximum: td('maximum'),
      lookup: td('lookup'),
      amount: td('amount'),
    });
  }
  async function copy() {
    if (result.total === null) return;
    const quoteText = (value: CopyQuoteText) =>
      'text' in value
        ? value.text
        : value.namespace === 'Calculator'
          ? t(value.key)
          : tq(value.key);
    const describe = (quoteInput: CalculationInput, quote: CalculationResult) => [
      tq('parametersTitle'),
      ...getCopyQuoteFacts(quoteInput, quote, country, activeRates, manualRates)
        .map(fact => `${quoteText(fact.label)}: ${quoteText(fact.value)}`),
      t('costBreakdown'),
      ...quote.lines.flatMap(line => [
        `${feeLabel(line)}: ${format(line.amount)} ${quote.currency} (${usdText(line.amount)})`,
        methodText(line), `${td('formula')}: ${formulaText(line)}`,
      ]),
      `${t('importTotal')}: ${format(quote.total!)} ${quote.currency} (${usdText(quote.total!)})`,
      ...(quote.additionalCosts.length ? [t('additionalCostsTitle'), ...quote.additionalCosts.flatMap(line => [
        `${feeLabel(line)}: ${format(line.amount)} ${quote.currency} (${usdText(line.amount)})`,
        methodText(line), `${td('formula')}: ${formulaText(line)}`,
      ])] : []),
      ...quote.assumptions.map(key => ta(key)),
    ];
    const quotes = rangeResult?.minimum && rangeResult.maximum
      ? [tajikElectricRange ? rangeCopy.tajikElectricMinimum : rangeCopy.minimum,
        ...describe(rangeResult.minimum.input, rangeResult.minimum.result),
        tajikElectricRange ? rangeCopy.tajikElectricMaximum : rangeCopy.maximum,
        ...describe(rangeResult.maximum.input, rangeResult.maximum.result)]
      : describe(normalized, result);
    const text = [
      `${siteConfig.name} · ${tc(country.code)}`,
      ...(country.code === 'BY'
        ? [t('byPersonalScope'), ...(input.powertrain === 'erev' ? [t('bySeriesEligibility')] : [])]
        : scopeLabel ? [scopeLabel] : []),
      ...quotes,
      ...(ageRangeNote ? [ageRangeNote] : manufactureNote ? [manufactureNote.lead + manufactureNote.period] : []),
      t('usdReferenceHint'),
      t('referenceNotice'),
    ].join('\n');
    try {
      await navigator.clipboard.writeText(text);
      setCopyState('copied');
    } catch {
      setCopyState('failed');
    }
  }
  function showResult() {
    recordCalculationEdit();
    setTouched(new Set(result.missingFields));
    if (
      result.missingFields.some((key) =>
        ['transactionRate', 'euroRate', 'usdRate', ...TAJIK_TARIFF_FIELDS].includes(key),
      )
    )
      setAdvanced(true);
    document.getElementById('calculation-result')?.scrollIntoView({
      behavior: window.matchMedia('(prefers-reduced-motion: reduce)').matches
        ? 'instant'
        : 'smooth',
      block: 'start',
    });
  }
  function field(
    key: InputField,
    label: string,
    options: { type?: 'month' | 'date'; unit?: string; children?: ReactNode; note?: ReactNode } = {},
  ) {
    const value = key === 'manufactureDate' ? normalized.manufactureDate : input[key];
    const code = result.fieldErrors[key];
    const error = code
      ? te(calculatorErrorKey(code))
      : touched.has(key) && result.missingFields.includes(key)
        ? te('required')
        : '';
    const describedBy = [error && `${key}-error`, options.note && `${key}-note`].filter(Boolean).join(' ');
    return (
      <div className={`form-field ${error ? 'has-error' : ''}`}>
        {options.type ? <NumericDateInput id={key} name={key} value={value ?? ''}
          limitToCurrentYear={key === 'manufactureDate'}
          precision={options.type} referenceYear={referenceYear} label={label} locale={locale as Locale} onChange={value => update(key, value)}
          optionalDay={key === 'manufactureDate' && input.manufactureDate && showManufactureDay ? {
            value: input.manufactureDay, invalid: Boolean(result.fieldErrors.manufactureDay),
            onChange: value => update('manufactureDay', value),
          } : undefined}
          onBlur={() => setTouched(old => new Set(old).add(key))} describedBy={describedBy || undefined} invalid={Boolean(error)} /> : <>
          <label htmlFor={key}>{label}</label>
          <div className="input-wrap">
          <DecimalDisplayInput
            precision={fieldDisplayPrecision[key]}
            id={key}
            name={key}
            type="text"
            inputMode="decimal"
            value={input[key] ?? ''}
            onChange={(event) => update(key, event.target.value)}
            onBlur={() => setTouched((old) => new Set(old).add(key))}
            aria-invalid={Boolean(error)}
            aria-describedby={describedBy || undefined}
            autoComplete="off"
            spellCheck={false}
          />
          {options.unit && <span className="input-unit">{options.unit}</span>}
          {options.children}
          </div>
        </>}
        {error && (
          <small className="field-error" id={`${key}-error`}>
            {error}
          </small>
        )}
        {options.note && <p className="manufacture-assumption" id={`${key}-note`}>{options.note}</p>}
      </div>
    );
  }

  return (
    <main id="main" className="calculator-main calculator-simple calculator-reference">
      <DestinationCountryUrlObserver />
      <section className="hero shell simple-hero" aria-labelledby="page-title">
        <nav className="country-nav" aria-label={t('destination')} ref={countryNavRef}>
          {countries.map((item) => (
            <Link
              key={item.code}
              href={`/calculator/${item.slug}/`}
              onClick={() => preference.selectCountry(item.code)}
              className={`country-tab ${country.code === item.code ? 'active' : ''}`}
              aria-current={country.code === item.code ? 'page' : undefined}
            >
              <span className="country-flag" aria-hidden="true">
                <CountryFlag countryCode={item.code} />
              </span>
              <span>{tc(item.code)}</span>
            </Link>
          ))}
        </nav>
        <div className="hero-copy">
          <span className="eyebrow">
            <span />
            {t('originLabel')}
          </span>
          <h1 id="page-title">
            {titleCountryIndex < 0 ? (
              pageTitle
            ) : (
              <>
                {pageTitle.slice(0, titleCountryIndex)}
                <span className="calculator-country-name">{countryName}</span>
                {pageTitle.slice(titleCountryIndex + countryName.length)}
              </>
            )}
          </h1>
          <p>{t('simpleDescription')}</p>
        </div>
        <span className="route-pill">
          CN <Icon name="arrow" size={16} /> {country.code}
        </span>
      </section>
      <div className="shell">
        <div className="calculator-grid">
          <section className="form-card panel" aria-labelledby="form-title" data-motion-reveal>
            <div className="card-heading">
              <div>
                <h2 id="form-title">{t('simpleFormTitle')}</h2>
                <p>{t(country.code === 'BY' ? 'byPersonalScope' : 'defaultsReady')}</p>
              </div>
              <button type="button" className="reset-button" onClick={reset} disabled={!ready}>
                <Icon name="refresh" size={14} />
                {t('restoreDefaults')}
              </button>
            </div>
            <fieldset className="form-content" disabled={!ready || input.country !== country.code}>
              {country.needsPrice && (
                <div className="price-row">
                  {field('price', t(usesAssessedPrice(country.code, input.powertrain) ? 'tjCustomsValue' : 'price'), {
                    note: country.code === 'BY' ? t('byCustomsValueHelp') : country.code === 'TJ' ? t('tjCustomsValueHelp') : undefined,
                    children: (
                      <select
                        aria-label={t('currency')}
                        className="currency-select"
                        value={input.currency}
                        onChange={(event) => changeCurrency(event.target.value as 'CNY' | 'USD')}
                      >
                        <option value="CNY">CNY ¥</option>
                        <option value="USD">USD $</option>
                      </select>
                    ),
                  })}
                </div>
              )}
              <div className="field-grid">
                {needsDisplacement && field('displacementCc', t('displacement'), { unit: 'cc' })}
                {country.needsPower &&
                  field('powerHp', t(powerBasis(input.powertrain)), { unit: 'hp' })}
                {country.needsManufactureDate &&
                  field('manufactureDate', t('manufactureDate'), {
                    type: 'month',
                    note: manufactureNote
                      ? <><strong>{manufactureNote.lead}</strong>{manufactureNote.period}</>
                      : documentedTjYear && t('tjDocumentedYear', { year: String(documentedTjYear) }),
                  })}
                {field('customsDate', t('customsDate'), { type: 'date' })}
              </div>
              <fieldset className="powertrain-field">
                <legend>{t('powertrain')}</legend>
                <div className="powertrain-grid simple-powertrain">
                  {(['fuel', 'hybrid', 'electric'] as const).map((group) => (
                    <button
                      type="button"
                      key={group}
                      className={fuelGroup === group ? 'selected' : ''}
                      aria-pressed={fuelGroup === group}
                      onClick={() =>
                        fuelGroup !== group &&
                        update(
                          'powertrain',
                          group === 'electric' ? 'bev' : group === 'hybrid' ? 'hev' : 'petrol',
                        )
                      }
                    >
                      {group === 'electric' && <Icon name="spark" size={13} />}
                      <span>
                        {t(
                          group === 'fuel' ? 'petrolDiesel' : group === 'hybrid' ? 'hybrid' : 'bev',
                        )}
                      </span>
                    </button>
                  ))}
                </div>
              </fieldset>
              {country.code === 'BY' && input.powertrain === 'erev' && <p className="condition-help">{t('bySeriesEligibility')}</p>}
              <details
                className="advanced-settings"
                open={advanced}
                onToggle={(event) => setAdvanced(event.currentTarget.open)}
              >
                <summary>
                  <span>
                    <Icon name="plus" size={16} />
                    {t('moreSettings')}
                  </span>
                  <span className="advanced-summary">
                    {scopeLabel}
                    <Icon name="chevron" size={16} />
                  </span>
                </summary>
                <div className="advanced-content">
                  <p>{t('settingsHelp')}</p>
                  <div className="field-grid">
                    {country.hasImporterChoice && (
                      <div className="form-field">
                        <label htmlFor="importerType">{t('importer')}</label>
                        <div className="input-wrap">
                          <select
                            id="importerType"
                            value={input.importerType}
                            onChange={(event) =>
                              update('importerType', event.target.value as 'individual' | 'company')
                            }
                          >
                            <option value="individual">{t('personal')}</option>
                            <option value="company">{t('company')}</option>
                          </select>
                        </div>
                      </div>
                    )}
                    <div className="form-field">
                      <label htmlFor="powertrainDetail">{t('powertrainDetail')}</label>
                      <div className="input-wrap">
                        <select
                          id="powertrainDetail"
                          value={input.powertrain}
                          onChange={(event) =>
                            update('powertrain', event.target.value as Powertrain)
                          }
                        >
                          {!input.powertrain && <option value="">{vehicleEstimateMissingLabel(locale)}</option>}
                          {CALCULATOR_POWERTRAINS.map((powertrain) => (
                            <option key={powertrain} value={powertrain}>
                              {t(powertrain)}
                            </option>
                          ))}
                        </select>
                      </div>
                    </div>
                    {country.needsSteering && (
                      <div className="form-field">
                        <label htmlFor="steering">{t('steering')}</label>
                        <div className="input-wrap">
                          <select
                            id="steering"
                            value={input.steering}
                            onChange={(event) =>
                              update('steering', event.target.value as 'left' | 'right')
                            }
                          >
                            {!input.steering && <option value="">{vehicleEstimateMissingLabel(locale)}</option>}
                            <option value="left">{t('left')}</option>
                            <option value="right">{t('right')}</option>
                          </select>
                        </div>
                      </div>
                    )}
                    {country.needsPrice &&
                      field('transactionRate', t('transactionRate'), {
                        unit: `${country.currency}/${input.currency}`,
                      })}
                    {showsEuroRate(country, input.powertrain) &&
                      field('euroRate', t('euroRate'), { unit: `${country.currency}/EUR` })}
                    {country.needsUsdRate &&
                      input.currency !== 'USD' &&
                      field('usdRate', t('usdRate'), { unit: `${country.currency}/USD` })}
                    {needsTajikTariff && TAJIK_TARIFF_FIELDS.map((key) => (
                      <div key={key}>{field(key, t(key), { unit: key === 'tjExciseMinimum' ? 'EUR/cc' : '%' })}</div>
                    ))}
                    {country.needsFreight &&
                      field('freight', t('freight'), { unit: input.currency })}
                    {country.needsFreight &&
                      field('insurance', t('insurance'), { unit: input.currency })}
                    <DocumentedCalculatorFields input={input} errors={result.fieldErrors} fieldClass="form-field"
                      onChange={(key, value) => update(key, value as never)} />
                  </div>
                  <p className="currency-auto-hint">{t('currencyAutoHint')}</p>
                  {needsTajikTariff && <p className="currency-auto-hint">{t('tjTariffHelp')}</p>}
                  {country.needsFreight && (
                    <p className="currency-auto-hint">{t('transportEstimateHelp')}</p>
                  )}
                </div>
              </details>
              {
                <div className="fx-caption" data-testid="fx-status">
                  <Icon name="clock" size={13} />
                  <span>
                    {manualRates && country.needsPrice
                      ? t('ratesManual')
                      : t(activeRates.status === 'live' ? 'ratesAuto' : 'ratesReference', {
                          date: activeRates.asOf,
                        })}
                  </span>
                  <a href={EXCHANGE_RATE_ATTRIBUTION.url} target="_blank" rel="noreferrer">
                    {EXCHANGE_RATE_ATTRIBUTION.label} <Icon name="diagonal" size={10} />
                  </a>
                </div>
              }
            </fieldset>
          </section>
          <aside className="results-column">
            <section
              className="result-card panel"
              id="calculation-result"
              aria-labelledby="result-title"
              data-motion-reveal
            >
              <div className="result-card-top">
                <img
                  className="result-brand-watermark"
                  src={siteConfig.brand.logo.src}
                  width={siteConfig.brand.logo.width}
                  height={siteConfig.brand.logo.height}
                  loading="lazy"
                  alt=""
                  aria-hidden="true"
                  draggable={false}
                />
                <h2 id="result-title">{t('resultTitle')}</h2>
                {!rangeResult && <ResultStamp input={normalized} result={result} />}
              </div>
              <div className="destination-summary">
                <span className="country-flag" aria-hidden="true">
                  <CountryFlag countryCode={country.code} />
                </span>
                <div>
                  <strong>{tc(country.code)}</strong>
                  <span>
                    CN <Icon name="arrow" size={12} /> {country.code}
                    {scopeLabel && (
                      <>
                        <i>·</i> {scopeLabel}
                      </>
                    )}
                  </span>
                </div>
                <span className="destination-code">{country.code}</span>
              </div>
              {rangeResult && <ManufactureRangeResult calculation={rangeResult} locale={locale as Locale} rates={activeRates} />}
              {rangeResult && result.status === 'reference' ? null : result.status === 'reference' && result.total !== null ? (
                <>
                  <div className="fee-details-toolbar">
                    <span>{t('costBreakdown')}</span>
                    <button
                      type="button"
                      data-testid="toggle-all-fee-details"
                      aria-expanded={allFeesExpanded}
                      aria-controls={visibleFeeIds.join(' ')}
                      onClick={() => setExpandedFees(new Set(allFeesExpanded ? [] : visibleFeeIds))}
                    >
                      {td(allFeesExpanded ? 'collapseAll' : 'expandAll')}
                      <Icon name="chevron" size={13} />
                    </button>
                  </div>
                  <div className="fee-lines">
                    {lines.map((line) => (
                      <FeeLine
                        key={line.id}
                        line={line}
                        label={feeLabel(line)}
                        amount={format(line.amount)}
                        usd={usdText(line.amount)}
                        currency={result.currency}
                        detailsId={feeDetailsId(line)}
                        expanded={expandedFees.has(feeDetailsId(line))}
                        onToggle={() => toggleFee(feeDetailsId(line))}
                      />
                    ))}
                  </div>
                  <div className="total-block" ref={totalRef}>
                    <span>{t('importTotal')}</span>
                    <div className="total-amount" data-testid="total">
                      <strong>{format(result.total)}</strong>
                      <span>{result.currency}</span>
                    </div>
                    <div className="total-usd" data-testid="total-usd">
                      {usdText(result.total)}
                    </div>
                    <small className="usd-reference-hint">{t('usdReferenceHint')}</small>
                    <p>{t('notLanded')}</p>
                  </div>
                  {result.assumptions.length > 0 && (
                    <div className="calculation-assumptions" data-testid="calculation-assumptions">
                      <ul>
                        {result.assumptions.map((key) => (
                          <li key={key}>{ta(key)}</li>
                        ))}
                      </ul>
                    </div>
                  )}
                  {result.additionalCosts.length > 0 && (
                    <section
                      className="additional-costs"
                      data-testid="additional-costs"
                      aria-labelledby="additional-costs-title"
                    >
                      <h3 id="additional-costs-title">{t('additionalCostsTitle')}</h3>
                      {result.additionalCosts.map((line) => (
                        <FeeLine
                          key={line.id}
                          line={line}
                          label={feeLabel(line)}
                          amount={format(line.amount)}
                          usd={usdText(line.amount)}
                          currency={result.currency}
                          detailsId={feeDetailsId(line, true)}
                          expanded={expandedFees.has(feeDetailsId(line, true))}
                          onToggle={() => toggleFee(feeDetailsId(line, true))}
                          additional
                        />
                      ))}
                    </section>
                  )}
                </>
              ) : (
                <div className="result-empty" data-testid="result-status">
                  <div className="empty-orbit">
                    <Icon name={result.status === 'needs_review' ? 'clock' : 'info'} size={26} />
                  </div>
                  <h3>
                    {t(
                      result.status === 'needs_review'
                        ? 'reviewTitle'
                        : result.status === 'invalid'
                          ? 'invalidTitle'
                          : 'missingTitle',
                    )}
                  </h3>
                  <p>
                    {result.status === 'needs_review' && result.reason
                      ? tr(calculatorReasonKey(result.reason))
                      : t(
                          result.status === 'invalid' ? 'invalidDescription' : 'missingDescription',
                        )}
                  </p>
                </div>
              )}
              {result.status === 'reference' && (
                <p className="formula-precision-note">{td('precision')}</p>
              )}
              <CountryPolicyNotes input={normalized} />
              <button
                type="button"
                className="copy-button"
                disabled={result.total === null}
                onClick={copy}
              >
                <Icon name={copyState === 'copied' ? 'check' : 'copy'} size={16} />
                {t(
                  copyState === 'copied'
                    ? 'copied'
                    : copyState === 'failed'
                      ? 'copyFailed'
                      : 'copy',
                )}
              </button>
              <span className="sr-only" role="status" aria-live="polite">
                {result.total !== null
                  ? `${t('importTotal')}: ${format(result.total)}${showRangeMaximum ? ` – ${format(rangeResult.maximum!.result.total!)}` : ''} ${result.currency}`
                  : t('unavailable')}
              </span>
            </section>
          </aside>
        </div>
        <section className="faq-section simple-faq" aria-labelledby="faq-title">
          <div className="section-intro">
            <h2 id="faq-title">{t('faqEyebrow')}</h2>
          </div>
          <div className="faq-list">
            {([1, 4] as const).map((n) => (
              <details key={n}>
                <summary>
                  {t(`faq${n}Q`)}
                  <Icon name="plus" size={18} />
                </summary>
                <p>{t(`faq${n}A`)}</p>
              </details>
            ))}
          </div>
        </section>
      </div>
      <div className={`mobile-result-bar ${keyboardOpen ? 'keyboard-open' : ''}`}>
        <div>
          <span>{t('importTotal')}</span>
          <strong>
            {result.total === null ? '—' : showRangeMaximum
              ? `${format(result.total)} – ${format(rangeResult.maximum!.result.total!)}` : format(result.total)}{' '}
            <small>{result.total !== null ? result.currency : ''}</small>
          </strong>
          {result.total !== null && (
            <small className="mobile-total-usd" data-testid="mobile-total-usd">
              {usdText(result.total)}{showRangeMaximum && ` – ${usdText(rangeResult.maximum!.result.total!)}`}
            </small>
          )}
        </div>
        <button type="button" onClick={showResult}>
          {t('viewResult')}
          <Icon name="arrow" size={17} />
        </button>
      </div>
    </main>
  );
}
