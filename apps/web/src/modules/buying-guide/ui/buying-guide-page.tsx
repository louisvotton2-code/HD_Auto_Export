import { getTranslations } from 'next-intl/server';
import { NavigationLink as Link } from '@/shared/ui/navigation-link';
import type { Locale } from '@/i18n/routing';
import { siteConfig } from '@/shared/config/site';
import { Icon } from '@/shared/ui/icon';
import styles from './buying-guide.module.css';

const phases = [
  { id: 'select', icon: 'car', steps: ['choose', 'consult', 'inspection'] },
  { id: 'contract', icon: 'document', steps: ['contract', 'deposit'] },
  { id: 'transport', icon: 'globe', steps: ['export', 'shipping'] },
  { id: 'balance', icon: 'credit', steps: ['notice', 'balance'] },
  { id: 'handover', icon: 'pin', steps: ['customs', 'receive'] },
] as const;
const steps = phases.flatMap(({ steps }) => [...steps]);
const questions = ['destinations', 'deposit', 'customs', 'insurance'] as const;
const otherTerms = [
  { heading: 'otherModes', codes: ['exw', 'dat', 'ddp'] },
  { heading: 'otherSea', codes: ['fas', 'cfr'] },
] as const;

function DeliveryRoute() {
  return (
    <svg
      className={styles.route}
      viewBox="0 0 216 48"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.6"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      focusable="false"
    >
      <path strokeDasharray="2 5" d="M53 30c17 0 12-18 34-18m54 18c17 0 16-18 36-18" />
      <path d="M9 34H4v-8l3-2 5-8h17l9 8 6 2 2 4v4h-5M19 34h12M8 24h29M23 16v8" />
      <circle cx="14" cy="34" r="4" />
      <circle cx="36" cy="34" r="4" />
      <path d="M94 34 89 24h43l-7 10M95 24V12h11v12m3 0v-6h18v6m-9-6v6M99 12V7m-3 0h6M88 38q5-5 11 0 5 4 11 0 5-5 11 0 5 4 11 0" />
      <path d="M197 36c-3-4-13-13-13-21a13 13 0 0 1 26 0c0 8-10 17-13 21Z" />
      <circle cx="197" cy="15" r="4.5" />
      <path d="M188 34c-13 3-5 9 9 9s22-6 9-9" />
    </svg>
  );
}

export async function BuyingGuidePage({ locale }: { locale: Locale }) {
  const text = await getTranslations({ locale, namespace: 'BuyingGuide' });
  const nav = await getTranslations({ locale, namespace: 'Nav' });

  return (
    <main id="main" data-testid="buy-guide" className={styles.page}>
      <div className={styles.shell}>
        <section className={styles.hero} aria-labelledby="buy-title" data-motion-reveal>
          <h1 id="buy-title">{text('metaTitle')}</h1>
          <p className={styles.intro}>{text('description')}</p>
        </section>

        <div id="buy-process" className={styles.process}>
          <nav id="buy-map" className={styles.map} aria-labelledby="buy-map-title">
            <div className={styles.mapHeader}>
              <h2 id="buy-map-title">{text('processLabel')}</h2>
              <DeliveryRoute />
            </div>
            <ol role="list">
              {phases.map(({ id, icon }) => (
                <li key={id}>
                  <a className={styles.stop} href={`#buy-phase-${id}`}>
                    <span className={styles.node}>
                      <Icon name={icon} size={21} />
                    </span>
                    <span>
                      <strong>{text(`phases.${id}.title`)}</strong>
                      <span className={styles.summary}>{text(`phases.${id}.summary`)}</span>
                    </span>
                    <Icon name="chevron-right" size={17} className={styles.jump} />
                  </a>
                </li>
              ))}
            </ol>
          </nav>

          <div className={styles.details}>
            {phases.map(({ id, steps: phaseSteps }) => (
              <section
                key={id}
                id={`buy-phase-${id}`}
                className={styles.phase}
                aria-labelledby={`buy-heading-${id}`}
                tabIndex={-1}
              >
                <div className={styles.phaseHeader}>
                  <h2 id={`buy-heading-${id}`}>{text(`phases.${id}.title`)}</h2>
                  <a href="#buy-map" aria-label={text('processLabel')} className={styles.back}>
                    <Icon name="chevron-up" size={18} />
                  </a>
                </div>
                <ol className={styles.steps} role="list" start={steps.indexOf(phaseSteps[0]) + 1}>
                  {phaseSteps.map((step) => {
                    const number = String(steps.indexOf(step) + 1);
                    return (
                      <li
                        key={step}
                        id={`buy-step-${step}`}
                        data-testid="buy-step"
                        className={styles.step}
                      >
                        <span className={styles.stepNumber} aria-hidden="true">
                          {number.padStart(2, '0')}
                        </span>
                        <div>
                          <h3>
                            <span className="sr-only">{text('stepLabel', { number })} </span>
                            {text(`steps.${step}.title`)}
                          </h3>
                          <p data-testid={step === 'deposit' ? 'buy-deposit' : undefined}>
                            {text(`steps.${step}.body`)}
                          </p>
                        </div>
                      </li>
                    );
                  })}
                </ol>
              </section>
            ))}
          </div>
        </div>

        <section id="delivery" className={styles.delivery} aria-labelledby="delivery-title">
          <div className={styles.sectionHeading}>
            <h2 id="delivery-title">{text('termsTitle')}</h2>
            <p>{text('termsDescription')}</p>
          </div>
          <div className={styles.sectionHeading}>
            <h3 id="sea-title">{text('seaTitle')}</h3>
            <p>{text('seaIntro')}</p>
          </div>
          <div className={styles.termsGrid}>
            {(['cif', 'fob'] as const).map((term) => (
              <section
                className={styles.term}
                key={term}
                data-testid={`shipping-${term}`}
                data-motion-reveal
                aria-labelledby={`${term}-title`}
              >
                <div className={styles.termTop}>
                  <span>{term.toUpperCase()}</span>
                  <Icon name={term === 'cif' ? 'shield' : 'globe'} size={27} />
                </div>
                <h4 id={`${term}-title`}>{text(`${term}Title`)}</h4>
                <p>{text(`${term}Body`)}</p>
                <ul>
                  {(['freight', 'insurance', 'customs'] as const).map((point) => (
                    <li key={point}>
                      <Icon name="check" size={15} />
                      <span>{text(`${term}Points.${point}`)}</span>
                    </li>
                  ))}
                </ul>
              </section>
            ))}
          </div>

          <div id="land-delivery" className={styles.sectionHeading}>
            <h3 id="land-title">{text('landTitle')}</h3>
            <p>{text('landIntro')}</p>
          </div>
          <div className={styles.termsGrid}>
            {(['fca', 'cpt', 'cip', 'dap'] as const).map((term) => (
              <section key={term} className={styles.term} data-testid={`shipping-${term}`}>
                <h4><span className={styles.code}>{term.toUpperCase()}</span>{text(`land.${term}.title`)}</h4>
                <p>{text(`land.${term}.body`)}</p>
              </section>
            ))}
          </div>
          <details className={styles.reference}>
            <summary>{text('moreTerms')}</summary>
            <p>{text('reference')}</p>
            {otherTerms.map(({ heading, codes }) => (
              <section key={heading}>
                <h3>{text(heading)}</h3>
                {codes.map((term) => (
                  <p key={term}><strong>{term.toUpperCase()}</strong> {text(`other.${term}`)}</p>
                ))}
              </section>
            ))}
          </details>
        </section>

        <section
          data-testid="buy-faq"
          className={styles.faq}
          aria-labelledby="buy-faq-title"
          data-motion-reveal
        >
          <div className={styles.sectionHeading}>
            <h2 id="buy-faq-title">{text('faqTitle')}</h2>
          </div>
          <div className={styles.questions}>
            {questions.map((question) => (
              <section key={question} aria-labelledby={`buy-faq-${question}`}>
                <h3 id={`buy-faq-${question}`}>{text(`faq.${question}.question`)}</h3>
                <p>{text(`faq.${question}.answer`)}</p>
              </section>
            ))}
          </div>
        </section>

        <section className={styles.cta} aria-labelledby="buy-cta-title" data-motion-reveal>
          <h2 id="buy-cta-title">{text('ctaTitle')}</h2>
          <p>{text('ctaDescription')}</p>
          <div className={styles.actions}>
            <Link href="/cars/" className={styles.primaryButton}>
              {nav('vehicles')}
              <Icon name="arrow" size={17} />
            </Link>
            <a
              className={styles.secondaryButton}
              href={siteConfig.contacts.whatsapp.href}
              data-analytics-contact="whatsapp"
              target="_blank"
              rel="noopener noreferrer"
            >
              {text('ctaContact')}
              <Icon name="diagonal" size={17} />
            </a>
          </div>
        </section>
      </div>
    </main>
  );
}
