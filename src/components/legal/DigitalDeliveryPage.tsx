import React from 'react';
import { LegalPageLayout, type LegalNavigationHandlers } from './LegalPageLayout';
import { LegalContactSection } from './LegalContactSection';
import { ZOYA_LEGAL_INFO } from '../../config/legalConfig';

interface DigitalDeliveryPageProps extends LegalNavigationHandlers {}

export const DigitalDeliveryPage: React.FC<DigitalDeliveryPageProps> = ({
  onBackHome,
  onOpenAdmin,
  onNavigateLegal,
  onOpenContact,
}) => {
  return (
    <LegalPageLayout
      activePage="delivery"
      pageTitle="Digital Delivery Policy"
      documentTitle="Digital Delivery Policy — Zoya Voice Assistant"
      canonicalPath={ZOYA_LEGAL_INFO.routes.delivery}
      onBackHome={onBackHome}
      onOpenAdmin={onOpenAdmin}
      onNavigateLegal={onNavigateLegal}
      onOpenContact={onOpenContact}
    >
      <p className="mt-5 text-sm text-zinc-700 leading-relaxed">
        <strong>{ZOYA_LEGAL_INFO.brandName}</strong> provides digital software only—an Android APK
        and a digital <strong>{ZOYA_LEGAL_INFO.license.name}</strong> (
        <strong>{ZOYA_LEGAL_INFO.license.priceDisplay}</strong>, one-time payment, no recurring
        subscription). No physical package, media disc, or courier shipment is sent.
      </p>

      <div className="mt-6 space-y-4 sm:space-y-5 text-sm text-zinc-700 leading-relaxed">
        <section className="glass-card rounded-2xl p-4 sm:p-6 space-y-2.5">
          <h2 className="font-bold text-zinc-900 text-base">1. Android APK Delivery</h2>
          <p>
            Official published releases of <strong>{ZOYA_LEGAL_INFO.appName}</strong> (
            <code className="font-mono text-zinc-800">{ZOYA_LEGAL_INFO.packageName}</code>) are
            available from the Download section on{' '}
            <code className="font-mono text-pink-700">{ZOYA_LEGAL_INFO.canonicalOrigin}</code>.
            Published APK binaries are hosted on GitHub Releases and served through the
            website&apos;s download endpoint, along with release metadata and SHA-256 verification
            information when available.
          </p>
        </section>

        <section className="glass-card rounded-2xl p-4 sm:p-6 space-y-2.5">
          <h2 className="font-bold text-zinc-900 text-base">2. License Key Delivery</h2>
          <p>
            Automated online payment fulfillment is not active on this website. Lifetime Licenses
            are delivered manually through the following verified process:
          </p>
          <ol className="list-decimal pl-5 space-y-1.5">
            <li>
              After verification with the creator, the administrator creates a unique Lifetime
              License key (<code className="font-mono text-zinc-800">ZOYA-XXXX-XXXX-XXXX</code>)
              linked to your verified Google email address.
            </li>
            <li>
              Sign in to{' '}
              <code className="font-mono text-pink-700">{ZOYA_LEGAL_INFO.canonicalOrigin}</code>{' '}
              using that same Google account.
            </li>
            <li>
              Open your <strong>Account Dashboard</strong> (
              <code className="font-mono text-zinc-800">/account</code>) to check your license status
              and reveal or copy your key.
            </li>
          </ol>
          <p>
            Because issuance is currently performed by the administrator rather than an automated
            checkout webhook, delivery is not instant or guaranteed within a fixed automated timer.
          </p>
        </section>

        <section className="glass-card rounded-2xl p-4 sm:p-6 space-y-2.5">
          <h2 className="font-bold text-zinc-900 text-base">
            3. Activation on Your Android Device
          </h2>
          <ul className="list-disc pl-5 space-y-1.5">
            <li>Install the official APK on a supported Android phone (Android 7.0 / API 24 or newer).</li>
            <li>
              Enter your license key inside the app to activate it via{' '}
              <code className="font-mono text-zinc-800">/api/licenses/activate</code>.
            </li>
            <li>
              Activation binds the license to that single device and returns a signed ES256 token
              providing up to 30 days of offline grace on the bound phone.
            </li>
            <li>
              An internet connection is required for initial activation, reactivation after
              unlinking, and periodic verification.
            </li>
            <li>
              <strong>Google Gemini API key:</strong> To use AI voice features after activation,
              you must provide your own Google Gemini API key inside the Android app. The key is
              not included with the Lifetime License and stays on your device.
            </li>
          </ul>
        </section>

        <section className="glass-card rounded-2xl p-4 sm:p-6 space-y-2.5">
          <h2 className="font-bold text-zinc-900 text-base">4. Moving to Another Device</h2>
          <p>
            If you change or reset your phone, open the Account Dashboard and unlink the currently
            bound device. Once unlinked, the key can be activated on an Android device again. A
            24-hour cooldown applies between user-initiated unlinks.
          </p>
        </section>

        <section className="glass-card rounded-2xl p-4 sm:p-6 space-y-2.5">
          <h2 className="font-bold text-zinc-900 text-base">5. Missing Keys or Access Issues</h2>
          <p>
            If you do not see your license after issuance, confirm that you signed in with the exact
            verified Google email address associated with the license and refresh the Account
            Dashboard. If it still does not appear or activation fails, contact us with your email
            address and any inquiry or payment reference.
          </p>
        </section>

        <section className="glass-card rounded-2xl p-4 sm:p-6 space-y-2.5">
          <h2 className="font-bold text-zinc-900 text-base">6. Related Policies</h2>
          <p>
            See the{' '}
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

        <LegalContactSection
          sectionTitle="7. Delivery Support"
          introText="For help downloading the APK, locating a license key, or completing activation, contact:"
          emailSubject="Zoya Voice Assistant — License Delivery Support"
        />
      </div>
    </LegalPageLayout>
  );
};
