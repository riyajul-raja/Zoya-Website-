import React from 'react';
import { Smartphone, KeyRound, ShieldCheck } from 'lucide-react';
import { LegalPageLayout, type LegalNavigationHandlers } from './LegalPageLayout';
import { LegalContactSection } from './LegalContactSection';
import { ZOYA_LEGAL_INFO } from '../../config/legalConfig';
import { DEFAULT_APK_CONFIG } from '../../config/apkConfig';

interface AboutPageProps extends LegalNavigationHandlers {}

export const AboutPage: React.FC<AboutPageProps> = ({
  onBackHome,
  onOpenAdmin,
  onNavigateLegal,
  onOpenContact,
}) => {
  return (
    <LegalPageLayout
      activePage="about"
      pageTitle="About Us"
      documentTitle="About Us — Zoya Voice Assistant"
      canonicalPath={ZOYA_LEGAL_INFO.routes.about}
      documentLabel="About Zoya Voice Assistant"
      showPolicySwitcher={false}
      onBackHome={onBackHome}
      onOpenAdmin={onOpenAdmin}
      onNavigateLegal={onNavigateLegal}
      onOpenContact={onOpenContact}
    >
      <p className="mt-5 text-sm text-zinc-700 leading-relaxed">
        <strong>{ZOYA_LEGAL_INFO.brandName}</strong> is an independent Android voice assistant
        application created and operated by <strong>{ZOYA_LEGAL_INFO.operatorName}</strong>.
        Designed for natural hands-free voice conversations in English and Hindi, Zoya brings
        real-time AI interaction, offline wake-word activation, memory, and device control together
        in one lightweight Android app (<code className="font-mono text-pink-700">{ZOYA_LEGAL_INFO.packageName}</code>).
      </p>

      <div className="mt-6 space-y-4 sm:space-y-5 text-sm text-zinc-700 leading-relaxed">
        <section className="glass-card rounded-2xl p-4 sm:p-6 space-y-2.5">
          <h2 className="font-bold text-zinc-900 text-base flex items-center gap-2">
            <Smartphone className="w-4 h-4 text-pink-600 shrink-0" aria-hidden="true" />
            <span>What Zoya Offers</span>
          </h2>
          <p>
            Zoya is built exclusively for Android phones and tablets running{' '}
            <strong>{DEFAULT_APK_CONFIG.minAndroidVersion}</strong>. Official APK builds are
            distributed directly from{' '}
            <code className="font-mono text-pink-700">{ZOYA_LEGAL_INFO.canonicalOrigin}</code> with
            no Play Store intermediary required.
          </p>
          <ul className="list-disc pl-5 space-y-1.5">
            <li>Real-time voice conversations in English and Hindi with mid-sentence interruption.</li>
            <li>Offline &ldquo;Hey Zoya&rdquo; / &ldquo;Bye Zoya&rdquo; wake and sleep word detection.</li>
            <li>Optional Android Accessibility controls for hands-free app, phone, and WhatsApp actions.</li>
            <li>Web research, long-term memory, saved routines, call announcement, and Voice Guardian.</li>
          </ul>
        </section>

        <section className="glass-card rounded-2xl p-4 sm:p-6 space-y-2.5">
          <h2 className="font-bold text-zinc-900 text-base flex items-center gap-2">
            <KeyRound className="w-4 h-4 text-pink-600 shrink-0" aria-hidden="true" />
            <span>Licensing &amp; Pricing Model</span>
          </h2>
          <ul className="list-disc pl-5 space-y-1.5">
            <li>
              <strong>Product:</strong> {ZOYA_LEGAL_INFO.license.name}
            </li>
            <li>
              <strong>Price:</strong> {ZOYA_LEGAL_INFO.license.priceDisplay} (
              {ZOYA_LEGAL_INFO.license.billingType} · no recurring subscription)
            </li>
            <li>
              <strong>Device policy:</strong> {ZOYA_LEGAL_INFO.license.devicePolicy}. You can unlink
              your device from the Account Dashboard whenever you switch phones (a 24-hour cooldown
              applies between self-unlinks).
            </li>
            <li>
              <strong>API requirement:</strong> {ZOYA_LEGAL_INFO.license.apiKeyNote}. Your Gemini
              API key stays on your device and is never stored on Zoya&apos;s servers.
            </li>
            <li>
              <strong>Current availability:</strong> Automated online checkout is not active on this
              website yet. Licenses are currently issued manually by {ZOYA_LEGAL_INFO.operatorName}{' '}
              and accessed by signing in with Google at <code className="font-mono text-zinc-800">/account</code>.
            </li>
          </ul>
        </section>

        <section className="glass-card rounded-2xl p-4 sm:p-6 space-y-2.5">
          <h2 className="font-bold text-zinc-900 text-base flex items-center gap-2">
            <ShieldCheck className="w-4 h-4 text-pink-600 shrink-0" aria-hidden="true" />
            <span>Operator &amp; Policies</span>
          </h2>
          <p>
            <strong>{ZOYA_LEGAL_INFO.brandName}</strong> is independently developed, maintained, and
            supported by <strong>{ZOYA_LEGAL_INFO.operatorName}</strong>. For complete details on
            data handling, license usage, refunds, and digital delivery, please review our{' '}
            <a
              href={ZOYA_LEGAL_INFO.routes.privacy}
              onClick={(e) => {
                e.preventDefault();
                onNavigateLegal('privacy');
              }}
              className="text-pink-600 hover:underline font-medium"
            >
              Privacy Policy
            </a>
            ,{' '}
            <a
              href={ZOYA_LEGAL_INFO.routes.terms}
              onClick={(e) => {
                e.preventDefault();
                onNavigateLegal('terms');
              }}
              className="text-pink-600 hover:underline font-medium"
            >
              Terms &amp; Conditions
            </a>
            ,{' '}
            <a
              href={ZOYA_LEGAL_INFO.routes.refund}
              onClick={(e) => {
                e.preventDefault();
                onNavigateLegal('refund');
              }}
              className="text-pink-600 hover:underline font-medium"
            >
              Cancellation &amp; Refund Policy
            </a>
            , and{' '}
            <a
              href={ZOYA_LEGAL_INFO.routes.delivery}
              onClick={(e) => {
                e.preventDefault();
                onNavigateLegal('delivery');
              }}
              className="text-pink-600 hover:underline font-medium"
            >
              Digital Delivery Policy
            </a>
            .
          </p>
        </section>

        <LegalContactSection
          sectionTitle="Get in Touch"
          introText="Have questions about Zoya features, device compatibility, or Lifetime License access? Contact the creator directly:"
          emailSubject="Zoya Voice Assistant — General Inquiry"
        />
      </div>
    </LegalPageLayout>
  );
};
