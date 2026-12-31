import React from 'react';
import { HelpCircle } from 'lucide-react';
import { LegalPageLayout, type LegalNavigationHandlers } from './LegalPageLayout';
import { LegalContactSection } from './LegalContactSection';
import { ZOYA_LEGAL_INFO } from '../../config/legalConfig';

interface ContactPageProps extends LegalNavigationHandlers {}

export const ContactPage: React.FC<ContactPageProps> = ({
  onBackHome,
  onOpenAdmin,
  onNavigateLegal,
  onOpenContact,
}) => {
  return (
    <LegalPageLayout
      activePage="contact"
      pageTitle="Contact Us"
      documentTitle="Contact Us — Zoya Voice Assistant"
      canonicalPath={ZOYA_LEGAL_INFO.routes.contact}
      documentLabel="Official Support & Contact"
      showPolicySwitcher={false}
      onBackHome={onBackHome}
      onOpenAdmin={onOpenAdmin}
      onNavigateLegal={onNavigateLegal}
      onOpenContact={onOpenContact}
    >
      <p className="mt-5 text-sm text-zinc-700 leading-relaxed">
        Reach out directly to <strong>{ZOYA_LEGAL_INFO.operatorName}</strong> for support with{' '}
        <strong>{ZOYA_LEGAL_INFO.brandName}</strong>, APK downloads, Lifetime License inquiries,
        device activation or unlinking, refund requests, or privacy questions.
      </p>

      <div className="mt-6 space-y-4 sm:space-y-5 text-sm text-zinc-700 leading-relaxed">
        <LegalContactSection
          sectionTitle="Direct Support Channels"
          introText="Email, WhatsApp, or phone call are all answered directly by the creator:"
          emailSubject="Zoya Voice Assistant — Support Request"
        />

        <section className="glass-card rounded-2xl p-4 sm:p-6 space-y-2.5">
          <h2 className="font-bold text-zinc-900 text-base flex items-center gap-2">
            <HelpCircle className="w-4 h-4 text-pink-600 shrink-0" aria-hidden="true" />
            <span>What to Include for Faster Help</span>
          </h2>
          <ul className="list-disc pl-5 space-y-1.5">
            <li>
              <strong>License or activation issues:</strong> Your verified Google account email
              address, Android phone model, and Android OS version.
            </li>
            <li>
              <strong>Billing or refund inquiries:</strong> Your Google account email, payment date,
              and transaction reference (if applicable).
            </li>
            <li>
              <strong>Bug reports or feature feedback:</strong> Your installed Zoya app version and
              a short description of what happened.
            </li>
            <li>
              <strong>Privacy or account deletion requests:</strong> Send the request from the same
              email address linked to your Account Dashboard.
            </li>
          </ul>
          <p className="pt-1 text-xs sm:text-sm text-zinc-600">
            For policy details, visit our{' '}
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
            , or{' '}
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
      </div>
    </LegalPageLayout>
  );
};
