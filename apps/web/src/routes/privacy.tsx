import { createFileRoute } from '@tanstack/react-router';
import type { IsoDate } from '@repo/shared';
import { PageLayout } from '../components/site/PageLayout';
import { POLICY_DATE, privacyPolicy, type PolicyBlock } from '../content/privacy';
import { formatDateLong } from '../lib/format';
import { pageHead } from '../lib/seo';
import { BUSINESS } from '../lib/venue';
import { m } from '../paraglide/messages.js';
import { getLocale } from '../paraglide/runtime.js';

export const Route = createFileRoute('/privacy')({
  head: ({ match }) => pageHead(m.seo_title_privacy(), m.seo_desc_privacy(), match.pathname),
  component: PrivacyPage
});

const LINK =
  'text-cream-soft underline decoration-grey-cool underline-offset-4 transition-colors hover:text-golden hover:decoration-golden';

function Block({ block }: { block: PolicyBlock }) {
  if (block.kind === 'text') return <p>{block.text}</p>;
  if (block.kind === 'list') {
    return (
      <ul className="flex list-disc flex-col gap-2 pl-5 marker:text-golden">
        {block.items.map(item => (
          <li key={item}>{item}</li>
        ))}
      </ul>
    );
  }
  if (block.kind === 'contact') {
    return (
      <ul className="flex flex-col gap-1.5">
        <li>
          <a href={`mailto:${BUSINESS.email}`} className={LINK}>
            {BUSINESS.email}
          </a>
        </li>
        <li>
          <a href={`tel:${BUSINESS.phone.replaceAll(' ', '')}`} className={LINK}>
            {BUSINESS.phone}
          </a>
        </li>
      </ul>
    );
  }
  return (
    <ul className="grid gap-3 md:grid-cols-2">
      {block.cards.map(card => (
        <li key={card.title} className="card p-4 md:p-5">
          <h3 className="font-bold text-creme">{card.title}</h3>
          <dl className="mt-2.5 flex flex-col gap-2 text-sm">
            {card.facts.map(fact => (
              <div key={fact.term}>
                <dt className="text-[13px] text-grey-cool">{fact.term}</dt>
                <dd>{fact.text}</dd>
              </div>
            ))}
          </dl>
        </li>
      ))}
    </ul>
  );
}

function PrivacyPage() {
  const policy = privacyPolicy(getLocale());
  return (
    <PageLayout title={m.privacy_title()} width="medium">
      <article className="anim-reveal flex flex-col gap-9 leading-relaxed text-cream-soft md:gap-11">
        <p className="text-sm text-grey-cool">
          {m.privacy_version({ date: formatDateLong(POLICY_DATE as IsoDate) })}
          {policy.note === null ? null : <> · {policy.note}</>}
        </p>
        {policy.sections.map(section => (
          <section key={section.title} className="flex flex-col gap-3.5">
            <h2 className="text-xl font-bold text-creme md:text-2xl">{section.title}</h2>
            {section.blocks.map((block, index) => (
              // The blocks of a section never change order: its index is its identity
              // eslint-disable-next-line react/no-array-index-key
              <Block key={index} block={block} />
            ))}
          </section>
        ))}
      </article>
    </PageLayout>
  );
}
