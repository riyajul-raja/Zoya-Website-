import React from 'react';
import { LegalPageLayout, type LegalNavigationHandlers } from './LegalPageLayout';
import { LegalContactSection } from './LegalContactSection';
import { ZOYA_LEGAL_INFO } from '../../config/legalConfig';

interface RefundPolicyPageProps extends LegalNavigationHandlers {}

export const RefundPolicyPage: React.FC<RefundPolicyPageProps> = ({
  onBackHome,
  onOpenAdmin,
  onNavigateLegal,
  onOpenContact,
}) => {
  return (
    <LegalPageLayout
      activePage="refund"
      pageTitle="Cancellation & Refund Policy"
      documentTitle="Cancellation & Refund Policy — Zoya Voice Assistant"
      canonicalPath={ZOYA_LEGAL_INFO.routes.refund}
      onBackHome={onBackHome}
      onOpenAdmin={onOpenAdmin}
      onNavigateLegal={onNavigateLegal}
      onOpenContact={onOpenContact}
    >
      <p className="mt-5 text-sm text-zinc-700 leading-relaxed">
        This policy explains how cancellations, duplicate or failed payments, and refund requests
        are handled for <strong>{ZOYA_LEGAL_INFO.brandName}</strong> Lifetime Licenses (
        <strong>{ZOYA_LEGAL_INFO.license.priceDisplay}</strong>, one-time payment, no recurring
        subscription) operated by <strong>{ZOYA_LEGAL_INFO.operatorName}</strong>. Automated online
        checkout is not currently enabled on this website; Lifetime Licenses are issued directly by
        the administrator after verification.
      </p>

      <div className="mt-6 space-y-4 sm:space-y-5 text-sm text-zinc-700 leading-relaxed">
        <section className="glass-card rounded-2xl p-4 sm:p-6 space-y-2.5">
          <h2 className="font-bold text-zinc-900 text-base">1. Digital License Nature</h2>
          <p>
            A Zoya Lifetime License is a non-physical digital key linked to your verified Google
            account and bound to one Android device. Once a key is created and made available in
            your Account Dashboard, digital access has been provisioned.
          </p>
        </section>

        <section className="glass-card rounded-2xl p-4 sm:p-6 space-y-2.5">
          <h2 className="font-bold text-zinc-900 text-base">2. Cancellation</h2>
          <ul className="list-disc pl-5 space-y-1.5">
            <li>
              <strong>Before license issuance:</strong> If you paid or placed a request and no
              license key has been generated for your account yet, contact us directly with your
              reference details to request cancellation.
            </li>
            <li>
              <strong>After issuance or activation:</strong> Once a license key has been issued to
              your Account Dashboard or activated on a phone, it cannot be cancelled through
              self-service.
            </li>
          </ul>
        </section>

        <section className="glass-card rounded-2xl p-4 sm:p-6 space-y-2.5">
          <h2 className="font-bold text-zinc-900 text-base">3. Refund Eligibility</h2>
          <p>
            Because digital keys cannot be returned like physical goods, refunds are not granted
            automatically and are reviewed individually. Requests are eligible for review in cases
            such as:
          </p>
          <ul className="list-disc pl-5 space-y-1.5">
            <li>A verified duplicate payment made for the same license order.</li>
            <li>
              A completed payment for which no license key was issued and fulfillment cannot be
              completed.
            </li>
            <li>
              A verified defect in Zoya&apos;s licensing or activation backend that prevents
              activating a newly issued key on a supported Android device and cannot be resolved by
              support.
            </li>
          </ul>
          <p>Refunds are generally not provided for:</p>
          <ul className="list-disc pl-5 space-y-1.5">
            <li>Change of mind after a license key has been delivered or activated.</li>
            <li>
              Device incompatibility or missing prerequisites that were disclosed before purchase
              (such as requiring Android 7.0 (API 24)+ or your own Google Gemini API key).
            </li>
            <li>
              Disruptions or billing changes caused by third-party services such as Google Gemini
              API or WhatsApp.
            </li>
            <li>
              Licenses revoked for violating the{' '}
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
              .
            </li>
          </ul>
        </section>

        <section className="glass-card rounded-2xl p-4 sm:p-6 space-y-2.5">
          <h2 className="font-bold text-zinc-900 text-base">4. Duplicate or Failed Payments</h2>
          <p>
            If a transaction fails during payment, the bank or payment provider typically reverses
            unsettled debits automatically. If a duplicate charge or unfulfilled debit remains on
            your statement, send us the transaction reference, payment date, and email address so we
            can verify the record and assist with resolution.
          </p>
        </section>

        <section className="glass-card rounded-2xl p-4 sm:p-6 space-y-2.5">
          <h2 className="font-bold text-zinc-900 text-base">5. Refund Request Process</h2>
          <ol className="list-decimal pl-5 space-y-1.5">
            <li>
              Email <code className="font-mono text-zinc-800">{ZOYA_LEGAL_INFO.email}</code> or
              message <code className="font-mono text-zinc-800">{ZOYA_LEGAL_INFO.phoneDisplay}</code>{' '}
              on WhatsApp with your Google account email, payment reference (if any), and a brief
              explanation of the issue.
            </li>
            <li>We check license records, activation history, and payment confirmation details.</li>
            <li>
              If approved, the corresponding license key is permanently revoked and the refund is
              returned to the original payment method. Settlement timing depends on the payment
              provider and your bank or UPI issuer.
            </li>
          </ol>
        </section>

        <section className="glass-card rounded-2xl p-4 sm:p-6 space-y-2.5">
          <h2 className="font-bold text-zinc-900 text-base">6. Disputes and Chargebacks</h2>
          <p>
            Please contact us before opening a bank dispute or chargeback so we can resolve billing
            errors directly. A license subject to an active chargeback may be suspended or revoked
            while the dispute is pending.
          </p>
        </section>

        <LegalContactSection
          sectionTitle="7. Billing & Refund Contact"
          introText="To request a cancellation, report a duplicate charge, or ask for a refund review, contact:"
          emailSubject="Zoya Voice Assistant — Refund or Cancellation Request"
        />
      </div>
    </LegalPageLayout>
  );
};
