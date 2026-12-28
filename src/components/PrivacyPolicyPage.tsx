import React from 'react';
import { LegalPageLayout, type LegalNavigationHandlers } from './legal/LegalPageLayout';
import { LegalContactSection } from './legal/LegalContactSection';
import { ZOYA_LEGAL_INFO } from '../config/legalConfig';

interface PrivacyPolicyPageProps extends LegalNavigationHandlers {}

export const PrivacyPolicyPage: React.FC<PrivacyPolicyPageProps> = ({
  onBackHome,
  onOpenAdmin,
  onNavigateLegal,
  onOpenContact,
}) => {
  return (
    <LegalPageLayout
      activePage="privacy"
      pageTitle="Privacy Policy"
      documentTitle="Privacy Policy — Zoya Voice Assistant"
      canonicalPath={ZOYA_LEGAL_INFO.routes.privacy}
      legacyPathNote="Also accessible at /ploecy"
      onBackHome={onBackHome}
      onOpenAdmin={onOpenAdmin}
      onNavigateLegal={onNavigateLegal}
      onOpenContact={onOpenContact}
    >
      <p className="mt-5 text-sm text-zinc-700 leading-relaxed">
        This policy describes what information <strong>{ZOYA_LEGAL_INFO.brandName}</strong> (
        <code className="font-mono text-pink-700">{ZOYA_LEGAL_INFO.canonicalOrigin}</code>) and
        the <strong>{ZOYA_LEGAL_INFO.appName}</strong> Android app (
        <code className="font-mono text-pink-700">{ZOYA_LEGAL_INFO.packageName}</code>) collect,
        how that information is used and stored, and the choices available to you. The website and
        application are operated by <strong>{ZOYA_LEGAL_INFO.operatorName}</strong>.
      </p>

      <div className="mt-6 space-y-4 sm:space-y-5 text-sm text-zinc-700 leading-relaxed">
        <section className="glass-card rounded-2xl p-4 sm:p-6 space-y-2.5">
          <h2 className="font-bold text-zinc-900 text-base">1. Information We Collect</h2>
          <ul className="list-disc pl-5 space-y-1.5">
            <li>
              <strong>Account sign-in data:</strong> When you sign in with Google on this website,
              we receive your Google account ID (<code className="font-mono text-zinc-800">sub</code>
              ), verified email address, display name, and profile photo URL (if provided). We also
              store login timestamps, a hashed session token, and a truncated SHA-256 hash of your
              browser user-agent to maintain your signed-in session.
            </li>
            <li>
              <strong>License and device records:</strong> For customers with a Lifetime License,
              our database stores the customer name, email address, license status, SHA-256 key
              hash, AES-256-GCM encrypted key payload, device binding history, and self-unlink
              timestamps. During Android activation and validation, the app submits a device
              identifier (<code className="font-mono text-zinc-800">deviceId</code>), device model,
              Android OS version, installed Zoya app version, and an optional Firebase Cloud
              Messaging (FCM) token.
            </li>
            <li>
              <strong>Support correspondence:</strong> If you email, message on WhatsApp, or call
              us, we receive your contact details and whatever information you choose to include.
            </li>
            <li>
              <strong>Payment details:</strong> This website does not run an online payment
              checkout and does not collect or store card numbers, UPI PINs, or bank credentials.
            </li>
            <li>
              <strong>Server request metadata:</strong> Standard request details such as IP
              address and timestamp are processed temporarily in memory by the API for rate
              limiting and abuse protection. This website does not load advertising networks or
              Google Analytics scripts.
            </li>
          </ul>
        </section>

        <section className="glass-card rounded-2xl p-4 sm:p-6 space-y-2.5">
          <h2 className="font-bold text-zinc-900 text-base">
            2. Gemini API Key and Voice Processing
          </h2>
          <ul className="list-disc pl-5 space-y-1.5">
            <li>
              <strong>Your own Gemini API key:</strong> Zoya is designed to use the Google Gemini
              API key that you enter in the Android app. That key is intended to stay on your device
              and is never submitted to or stored by this website&apos;s backend or Cloud Firestore.
            </li>
            <li>
              <strong>Wake word and active voice requests:</strong> Wake/sleep phrase detection
              (&ldquo;Hey Zoya&rdquo; / &ldquo;Bye Zoya&rdquo;) and Voice Guardian speaker matching
              are designed to run locally on the phone. Once an active conversation or web research
              request begins, spoken audio and prompts are sent directly to Google&apos;s Gemini API
              under your configured API key.
            </li>
            <li>
              <strong>No server-side voice storage:</strong> This website&apos;s Cloudflare Worker
              and Firestore database have no endpoint for uploading, recording, or storing voice
              conversations. Data sent to Google&apos;s Gemini API is governed by Google&apos;s own
              API terms and privacy policy.
            </li>
          </ul>
        </section>

        <section className="glass-card rounded-2xl p-4 sm:p-6 space-y-2.5">
          <h2 className="font-bold text-zinc-900 text-base">
            3. Camera, Microphone, and Android Permissions
          </h2>
          <p>
            The Android application repository is maintained separately from this website project,
            so exact runtime permission prompts depend on the APK build you install. You can review
            or revoke permissions at any time under Android Settings → Apps → Zoya → Permissions.
          </p>
          <ul className="list-disc pl-5 space-y-1.5">
            <li>
              <strong>Microphone:</strong> Used to hear wake/sleep phrases, verify the owner&apos;s
              voice in Voice Guardian, and capture spoken commands during active conversations.
            </li>
            <li>
              <strong>Camera:</strong> This website never requests camera access. If an installed
              Android release includes a camera-based feature or torch control requiring camera
              permission, Android asks for runtime permission before access. No camera images or
              video are uploaded to or stored on Zoya&apos;s web servers or database.
            </li>
            <li>
              <strong>Accessibility Service:</strong> Optional and enabled only by you in Android
              Settings. It allows hands-free commands such as opening apps, tapping, typing,
              swiping, reading/sending messages on WhatsApp or WhatsApp Business, running saved
              routines, and locking the screen.
            </li>
            <li>
              <strong>Phone and Call State:</strong> Used for incoming Call Announcement and
              user-requested call actions.
            </li>
            <li>
              <strong>System Settings, Notifications, and Background Service:</strong> Used to
              change device controls on command (torch, brightness, volume, silent mode, hotspot,
              screen lock), keep listening when enabled, and show optional update or license alerts
              via FCM.
            </li>
            <li>
              <strong>Internet:</strong> Used to reach the Google Gemini API, perform web research,
              verify your license, and download official APK updates.
            </li>
          </ul>
        </section>

        <section className="glass-card rounded-2xl p-4 sm:p-6 space-y-2.5">
          <h2 className="font-bold text-zinc-900 text-base">
            4. Local Storage and Cloud Storage
          </h2>
          <ul className="list-disc pl-5 space-y-1.5">
            <li>
              <strong>On your phone:</strong> Your Gemini API key, conversation history, saved
              memories, preferences, taught routines, Voice Guardian profile, and cached ES256
              offline license token (valid up to 30 days) remain in local app storage on your
              Android device.
            </li>
            <li>
              <strong>In your browser:</strong> Website login state uses signed{' '}
              <code className="font-mono text-zinc-800">HttpOnly</code> cookies, not{' '}
              <code className="font-mono text-zinc-800">localStorage</code>.
            </li>
            <li>
              <strong>In Google Cloud Firestore:</strong> The backend (project{' '}
              <code className="font-mono text-zinc-800">zoya-updates</code>, region{' '}
              <code className="font-mono text-zinc-800">asia-south2</code>) stores only website user
              profiles (<code className="font-mono text-zinc-800">users</code>), login sessions (
              <code className="font-mono text-zinc-800">user_sessions</code>), license and device
              binding records (<code className="font-mono text-zinc-800">licenses</code>), release
              metadata (<code className="font-mono text-zinc-800">releases</code>), and push
              notification records (<code className="font-mono text-zinc-800">fcm_devices</code>,{' '}
              <code className="font-mono text-zinc-800">fcm_notifications</code>).
            </li>
          </ul>
        </section>

        <section className="glass-card rounded-2xl p-4 sm:p-6 space-y-2.5">
          <h2 className="font-bold text-zinc-900 text-base">5. Third-Party Services</h2>
          <p>We do not sell or rent personal data. The following services are used:</p>
          <ul className="list-disc pl-5 space-y-1.5">
            <li>
              <strong>Google Gemini API:</strong> Handles AI prompts and audio submitted from the
              Android app using your personal API key.
            </li>
            <li>
              <strong>Google OAuth 2.0 / OpenID Connect:</strong> Verifies your identity when you
              sign in to the Account Dashboard.
            </li>
            <li>
              <strong>Google Firebase (Cloud Firestore &amp; FCM HTTP v1):</strong> Stores backend
              records and delivers optional push notifications.
            </li>
            <li>
              <strong>Cloudflare Workers:</strong> Serves this website and executes{' '}
              <code className="font-mono text-zinc-800">/api/*</code> backend routes.
            </li>
            <li>
              <strong>GitHub Releases:</strong> Hosts published official Android APK files linked
              from the Download section.
            </li>
          </ul>
        </section>

        <section className="glass-card rounded-2xl p-4 sm:p-6 space-y-2.5">
          <h2 className="font-bold text-zinc-900 text-base">6. Security Practices</h2>
          <ul className="list-disc pl-5 space-y-1.5">
            <li>
              Plaintext license keys are never stored in Firestore. Keys are indexed by a SHA-256
              hash and encrypted with AES-256-GCM bound to the license ID so only the authenticated
              owner or administrator can reveal them.
            </li>
            <li>
              Offline entitlement tokens are signed with ECDSA P-256 (ES256) so the Android app can
              verify binding authenticity for up to 30 days without reaching the server.
            </li>
            <li>
              Website sign-in uses OAuth 2.0 PKCE (<code className="font-mono text-zinc-800">S256</code>
              ), CSRF state checks, OIDC nonce verification, and RS256 ID token verification.
            </li>
            <li>
              No online service can eliminate all risk. We do not guarantee absolute security
              against every form of unauthorized access or external disruption.
            </li>
          </ul>
        </section>

        <section className="glass-card rounded-2xl p-4 sm:p-6 space-y-2.5">
          <h2 className="font-bold text-zinc-900 text-base">7. Data Retention and Deletion</h2>
          <ul className="list-disc pl-5 space-y-1.5">
            <li>
              <strong>On-device data:</strong> Stays on your phone until you delete it inside the
              app, clear app storage, or uninstall Zoya.
            </li>
            <li>
              <strong>Login sessions:</strong> Website sessions expire automatically after 7 days
              and are deleted when you sign out.
            </li>
            <li>
              <strong>Account and license records:</strong> Retained while your account or Lifetime
              License remains active. Invalid or unregistered FCM tokens are removed when reported
              by Firebase Cloud Messaging.
            </li>
            <li>
              <strong>Deletion requests:</strong> Contact us using the details below to request
              deletion of your website account or support records. Deleting a license record
              permanently disables that Lifetime License key.
            </li>
          </ul>
        </section>

        <section className="glass-card rounded-2xl p-4 sm:p-6 space-y-2.5">
          <h2 className="font-bold text-zinc-900 text-base">8. Policy Updates</h2>
          <p>
            If our data practices change, we will update this page and revise the &ldquo;Last
            Updated&rdquo; date above. Both{' '}
            <code className="font-mono text-pink-700">{ZOYA_LEGAL_INFO.routes.privacy}</code> and{' '}
            <code className="font-mono text-pink-700">{ZOYA_LEGAL_INFO.routes.privacyLegacy}</code>{' '}
            display the current Privacy Policy.
          </p>
        </section>

        <LegalContactSection
          sectionTitle="9. Contact Details"
          introText="For privacy questions or data deletion requests, reach out directly:"
          emailSubject="Zoya Voice Assistant — Privacy Inquiry"
        />
      </div>
    </LegalPageLayout>
  );
};
