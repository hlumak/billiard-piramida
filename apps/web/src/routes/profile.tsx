import { useState } from 'react';
import { Spinner } from '@heroui/react';
import { Check } from 'lucide-react';
import { createFileRoute } from '@tanstack/react-router';
import { PageLayout } from '../components/site/PageLayout';
import { AuthForms } from '../components/profile/AuthForms';
import { ProfileView } from '../components/profile/ProfileView';
import { userAuthFlag } from '../lib/auth';
import { useFlagCookie, useIsHydrated } from '../lib/hydration';
import { noindexMeta } from '../lib/seo';
import { m } from '../paraglide/messages.js';

export const Route = createFileRoute('/profile')({
  head: () => ({ meta: noindexMeta(m.seo_title_profile()) }),
  component: ProfilePage
});

function ProfilePage() {
  // The signed-in flag cookie is browser-only; both of these read false until
  // the client takes over, so SSR and the hydration render agree.
  const ready = useIsHydrated();
  const hasToken = useFlagCookie(userAuthFlag);
  // Said once, above the sign-in form the guest lands on afterwards
  const [deleted, setDeleted] = useState(false);

  return (
    <PageLayout title={m.nav_profile()} width="medium">
      {/* The room the sign-in block takes (its shortest, 570 px single column
          and 418 px side by side), held while the spinners show: growing from
          a spinner to the form pushed the footer down (Cloudflare Web Analytics
          measured CLS 0.29 on a desktop). Grows past it when needed. */}
      <div className="min-h-[570px] md:min-h-[418px]">
        {!ready ? (
          <div className="flex justify-center py-16">
            <Spinner aria-label={m.loading()} />
          </div>
        ) : hasToken ? (
          <ProfileView
            onSignedOut={() => userAuthFlag.clear()}
            onDeleted={() => {
              setDeleted(true);
              userAuthFlag.clear();
            }}
          />
        ) : (
          <>
            {deleted ? (
              <p role="status" className="mx-auto mb-6 max-w-[880px] text-center text-cream-soft">
                {m.profile_deleted()}
              </p>
            ) : null}
            <div className="anim-reveal mx-auto grid max-w-[880px] grid-cols-1 items-start gap-6 md:grid-cols-[minmax(0,1fr)_minmax(0,440px)] md:gap-10">
              <section className="md:order-first md:pt-4">
                <h2 className="text-xl font-bold md:text-2xl">{m.auth_benefits_title()}</h2>
                <ul className="mt-4 flex flex-col gap-3.5">
                  {[
                    m.auth_benefit_autofill(),
                    m.auth_benefit_devices(),
                    m.auth_benefit_optional()
                  ].map(text => (
                    <li key={text} className="flex gap-3 leading-snug text-cream-soft">
                      <span className="mt-0.5 flex size-5.5 flex-none items-center justify-center rounded-full bg-golden/16 text-golden">
                        <Check aria-hidden className="size-3.5" strokeWidth={3} />
                      </span>
                      {text}
                    </li>
                  ))}
                </ul>
              </section>
              {/* First on a phone: the form is what the visitor came for */}
              <div className="order-first md:order-last">
                <AuthForms
                  onSignedIn={() => {
                    setDeleted(false);
                    userAuthFlag.refresh();
                  }}
                />
              </div>
            </div>
          </>
        )}
      </div>
    </PageLayout>
  );
}
