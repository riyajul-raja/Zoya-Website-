import React from 'react';
import { LegalPageLayout, type LegalNavigationHandlers } from './LegalPageLayout';
import { LegalContactSection } from './LegalContactSection';
import { ZOYA_LEGAL_INFO } from '../../config/legalConfig';

interface TermsConditionsPageProps extends LegalNavigationHandlers {}

export const TermsConditionsPage: React.FC<TermsConditionsPageProps> = ({
  onBackHome,
  onOpenAdmin,
  onNavigateLegal,
  onOpenContact,
}) => {
  return (
    <LegalPageLayout
      activePage="terms"
      pageTitle="Terms & Conditions"
      documentTitle="Terms & Conditions — Zoya Voice Assistant"
      canonicalPath={ZOYA_LEGAL_INFO.routes.terms}
      onBackHome={onBackHome}
      onOpenAdmin={onOpenAdmin}
      onNavigateLegal={onNavigateLegal}
      onOpenContact={onOpenContact}
    >
      <p className="mt-5 text-sm text-zinc-700 leading-relaxed">
        These terms apply when you visit <strong>{ZOYA_LEGAL_INFO.brandName}</strong> (
        <code className="font-mono text-pink-700">{ZOYA_LEGAL_INFO.canonicalOrigin}</code>), use
        the Account Dashboard, download the <strong>{ZOYA_LEGAL_INFO.appName}</strong> Android APK (
        <code className="font-mono text-pink-700">{ZOYA_LEGAL_INFO.packageName}</code>), or
        activate a Lifetime License. The service is operated by{' '}
        <strong>{ZOYA_LEGAL_INFO.operatorName}</strong>. By using the website or software, you
        agree to these terms.
      </p>

      <div className="mt-6 space-y-4 sm:space-y-5 text-sm text-zinc-700 leading-relaxed">
        <section className="glass-card rounded-2xl p-4 sm:p-6 space-y-2.5">
          <h2 className="font-bold text-zinc-900 text-base">1. License Grant and Scope</h2>
          <ul className="list-disc pl-5 space-y-1.5">
            <li>
              A Lifetime License gives you a personal, non-exclusive, non-transferable right to
              activate and run {ZOYA_LEGAL_INFO.appName} on <strong>one Android device at a time</strong>.
            </li>
            <li>
              &ldquo;Lifetime&rdquo; means the operating life of the Zoya software and its
              licensing service. It does not cover fees, quotas, or billing imposed by third-party
              services such as Google Gemini API.
            </li>
            <li>
              You retain ownership of your own data and prompts, but all rights in the Zoya
              software, website, branding, and license infrastructure remain with{' '}
              {ZOYA_LEGAL_INFO.operatorName}.
            </li>
          </ul>
        </section>

        <section className="glass-card rounded-2xl p-4 sm:p-6 space-y-2.5">
          <h2 className="font-bold text-zinc-900 text-base">
            2. Account Access, Activation, and Device Binding
          </h2>
          <ul className="list-disc pl-5 space-y-1.5">
            <li>
              <strong>Google sign-in:</strong> Account Dashboard access (
              <code className="font-mono text-zinc-800">/account</code>) requires signing in with
              Google. License ownership is tied to your verified Google email address and account
              ID. You are responsible for keeping your Google account secure.
            </li>
            <li>
              <strong>Activation:</strong> Activating a key (
              <code className="font-mono text-zinc-800">ZOYA-XXXX-XXXX-XXXX</code>) binds it to
              your Android device and issues a signed ES256 entitlement token allowing up to 30 days
              of offline verification on that bound device.
            </li>
            <li>
              <strong>Device unlink:</strong> You can unlink the currently bound device from your
              Account Dashboard to move or reactivate your license on an Android device. A 24-hour
              cooldown applies between user-initiated unlinks.
            </li>
            <li>
              <strong>Revocation:</strong> A license may be revoked if it is tied to verified
              fraud, a payment reversal/chargeback, key sharing, resale, or a breach of these terms.
            </li>
          </ul>
        </section>

        <section className="glass-card rounded-2xl p-4 sm:p-6 space-y-2.5">
          <h2 className="font-bold text-zinc-900 text-base">3. Restrictions and Acceptable Use</h2>
          <p>You must not:</p>
          <ul className="list-disc pl-5 space-y-1.5">
            <li>Resell, rent, publish, share, or transfer your license key to another person.</li>
            <li>
              Modify, decompile, reverse engineer, or distribute tampered builds of the official
              APK or bypass device-binding and verification checks.
            </li>
            <li>
              Use Zoya or its API endpoints for unlawful activity, spam, harassment, unauthorized
              access, or automated abuse.
            </li>
          </ul>
        </section>

        <section className="glass-card rounded-2xl p-4 sm:p-6 space-y-2.5">
          <h2 className="font-bold text-zinc-900 text-base">
            4. Third-Party Services and User Responsibilities
          </h2>
          <ul className="list-disc pl-5 space-y-1.5">
            <li>
              <strong>Gemini API key:</strong> You are responsible for obtaining and managing your
              own Google Gemini API key and following Google&apos;s applicable terms, rate limits,
              and billing rules.
            </li>
            <li>
              <strong>Device actions:</strong> Commands executed through Android Accessibility,
              phone controls, WhatsApp, or WhatsApp Business run on your device under permissions
              you choose to grant. Review critical actions before relying on automated execution.
            </li>
          </ul>
        </section>

        <section className="glass-card rounded-2xl p-4 sm:p-6 space-y-2.5">
          <h2 className="font-bold text-zinc-900 text-base">5. Payments and Related Policies</h2>
          <p>
            The listed price for the <strong>{ZOYA_LEGAL_INFO.license.name}</strong> is{' '}
            <strong>{ZOYA_LEGAL_INFO.license.priceDisplay}</strong> (
            {ZOYA_LEGAL_INFO.license.billingType.toLowerCase()}, no recurring subscription) for one
            Android device at a time. Online checkout is not active on this website at present;
            Lifetime Licenses are currently issued directly by the administrator after verification.
            When purchases occur, they are also governed by the{' '}
            <a
              href={ZOYA_LEGAL_INFO.routes.refund}
              onClick={(e) => {
                e.preventDefault();
                onNavigateLegal('refund');
              }}
              className="text-pink-600 hover:underline font-medium"
            >
              Cancellation &amp; Refund Policy
            </a>{' '}
            and{' '}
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
            . Data handling is covered in the{' '}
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
            .
          </p>
        </section>

        <section className="glass-card rounded-2xl p-4 sm:p-6 space-y-2.5">
          <h2 className="font-bold text-zinc-900 text-base">
            6. Compatibility, Availability, and Liability Limits
          </h2>
          <ul className="list-disc pl-5 space-y-1.5">
            <li>
              The verified baseline requirement for the published Android APK (v1.0.13) is Android
              7.0 (API 24) or newer. Manufacturer power-saving policies, OS updates, or Android
              Accessibility restrictions can affect behavior on specific devices.
            </li>
            <li>
              External platforms such as the Google Gemini API and WhatsApp may change or restrict
              their behavior without notice; such changes are outside our control.
            </li>
            <li>
              The software and website are provided &ldquo;as is&rdquo; without warranties of
              uninterrupted or error-free operation. To the extent permitted by applicable law,{' '}
              {ZOYA_LEGAL_INFO.operatorName} is not liable for indirect, incidental, or
              consequential losses arising from third-party API limits, device incompatibility, or
              misuse.
            </li>
          </ul>
        </section>

        <section className="glass-card rounded-2xl p-4 sm:p-6 space-y-2.5">
          <h2 className="font-bold text-zinc-900 text-base">7. Changes and Governing Law</h2>
          <p>
            These terms are governed by the laws of India. We may revise them as the product
            changes, posting the updated version at{' '}
            <code className="font-mono text-pink-700">
              {ZOYA_LEGAL_INFO.canonicalOrigin}
              {ZOYA_LEGAL_INFO.routes.terms}
            </code>{' '}
            with a new &ldquo;Last Updated&rdquo; date. Continued use after updates constitutes
            acceptance of the revised terms.
          </p>
        </section>

        <LegalContactSection
          sectionTitle="8. Contact Details"
          introText="For questions about these terms or license usage, contact:"
          emailSubject="Zoya Voice Assistant — Terms Inquiry"
        />
      </div>
    </LegalPageLayout>
  );
};
