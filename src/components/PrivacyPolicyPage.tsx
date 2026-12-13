import React from 'react';
import {
  ArrowLeft,
  Database,
  Settings,
  Mic,
  Smartphone,
  HardDrive,
  Share2,
  ShieldCheck,
  Clock,
  FileText,
  Mail,
  MessageCircle,
  PhoneCall,
} from 'lucide-react';
import { ZoyaBrandLink } from './ZoyaBrandLink';
import { ZoyaLogo } from './ZoyaLogo';

interface PrivacyPolicyPageProps {
  onBackHome: () => void;
  onOpenAdmin: () => void;
}

export const PrivacyPolicyPage: React.FC<PrivacyPolicyPageProps> = ({
  onBackHome,
  onOpenAdmin,
}) => {
  return (
    <div className="relative z-10 flex-1 min-h-screen flex flex-col">
      {/* Sticky Top Header */}
      <header className="sticky top-0 z-40 bg-white/85 backdrop-blur-xl border-b border-pink-200/75 shadow-[0_8px_30px_rgba(219,39,119,0.05)]">
        <div className="max-w-5xl xl:max-w-6xl mx-auto px-3 sm:px-6 lg:px-8 h-16 flex items-center justify-between gap-2.5 sm:gap-3">
          <ZoyaBrandLink
            size="md"
            href="/"
            onAdminTrigger={onOpenAdmin}
            onNormalClick={onBackHome}
          />

          <a
            href="/"
            onClick={(e) => {
              e.preventDefault();
              onBackHome();
            }}
            className="inline-flex items-center gap-1.5 px-3 sm:px-3.5 py-2 min-h-[44px] rounded-xl bg-white hover:bg-pink-50 border border-pink-200/85 text-xs sm:text-sm font-semibold text-zinc-800 hover:text-pink-700 transition-colors cursor-pointer focus-visible:outline-pink-600 shrink-0"
          >
            <ArrowLeft className="w-4 h-4 text-pink-600 shrink-0" aria-hidden="true" />
            <span className="sm:hidden">Home</span>
            <span className="hidden sm:inline">Back to Zoya Voice Assistant</span>
          </a>
        </div>
      </header>

      {/* Main Content */}
      <main className="flex-1 py-6 sm:py-12 px-3 sm:px-6 lg:px-8 min-w-0">
        <div className="max-w-4xl xl:max-w-5xl mx-auto min-w-0">
          <article className="glass-panel rounded-2xl sm:rounded-3xl p-4 sm:p-8 md:p-10 text-left min-w-0">
            {/* Page Title & Metadata */}
            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 pb-5 border-b border-pink-200/70">
              <div className="flex items-start sm:items-center gap-3 min-w-0">
                <div className="mt-0.5 sm:mt-0 shrink-0">
                  <ZoyaLogo size="sm" showText={false} />
                </div>
                <div className="min-w-0">
                  <h1 className="text-fluid-h3 sm:text-2xl md:text-3xl font-bold text-zinc-900 tracking-tight break-words">
                    Zoya AI Assistant – Privacy Policy
                  </h1>
                  <p className="text-xs sm:text-sm text-zinc-500 mt-1">
                    Last Updated: 6 December 2026
                  </p>
                </div>
              </div>
              <span className="self-start sm:self-center inline-flex items-center px-3 py-1 rounded-xl bg-pink-50 border border-pink-200/80 text-[11px] sm:text-xs font-mono font-medium text-pink-700 max-w-full break-all sm:shrink-0">
                zoya.voicehq.workers.dev/ploecy
              </span>
            </div>

            {/* Introduction */}
            <p className="mt-5 text-xs sm:text-sm text-zinc-600 leading-relaxed">
              This Privacy Policy explains how <strong>Zoya Voice Assistant</strong> (<code className="font-mono text-pink-700">https://zoya.voicehq.workers.dev</code>) and the <strong>Zoya AI Assistant</strong> Android application (<code className="font-mono text-pink-700">com.riyajul.zoya</code>), created and operated by <strong>Riyajul Ansari</strong>, collect, use, store, and protect information when you visit our website, sign in to your account dashboard, activate a Lifetime license, or use the Zoya Android app.
            </p>

            {/* 10 Policy Sections */}
            <div className="mt-6 space-y-4 sm:space-y-5 text-xs sm:text-sm text-zinc-600 leading-relaxed">
              {/* 1. Information We Collect */}
              <section className="glass-card rounded-2xl p-4 sm:p-6 space-y-2.5">
                <h2 className="font-bold text-zinc-900 text-sm sm:text-base flex items-center gap-2">
                  <Database className="w-4 h-4 text-pink-600 shrink-0" aria-hidden="true" />
                  <span>1. Information We Collect</span>
                </h2>
                <p>
                  We collect only the information required to operate the Zoya Voice Assistant website, authenticate your account, verify your Lifetime license, and provide customer support:
                </p>
                <ul className="list-disc pl-5 space-y-1.5">
                  <li>
                    <strong>Website Account &amp; Sign-In Information:</strong> When you sign in to the Zoya Voice Assistant Account Dashboard using Google Sign-In (OAuth 2.0 / OpenID Connect), we receive and store your immutable Google account identifier (<code className="font-mono text-zinc-800">sub</code>), verified email address, display name, profile picture URL (if provided by Google), and login timestamps. We also record a hashed server session identifier and a truncated SHA-256 hash of your browser user-agent to maintain your signed-in session.
                  </li>
                  <li>
                    <strong>Email &amp; Support Inquiries:</strong> When you contact the creator via email, WhatsApp, or phone, or use the &ldquo;Report an Issue&rdquo; link, we receive the contact details (such as your email address or phone number) and message content that you voluntarily send.
                  </li>
                  <li>
                    <strong>License &amp; Device Verification Identifiers:</strong> If you hold a Zoya Lifetime license, our system stores your customer name, customer email, license status, cryptographic key hash and authenticated encrypted key payload, binding version, self-unlink cooldown timestamps, and audit history. When you activate or validate a license on Android, we collect the bound device metadata submitted by the app: a unique Android device identifier (<code className="font-mono text-zinc-800">deviceId</code>), device model name (<code className="font-mono text-zinc-800">deviceModel</code>), Android OS version, installed Zoya app version, and an optional Firebase Cloud Messaging (FCM) registration token used to deliver release updates and real-time license status notifications.
                  </li>
                  <li>
                    <strong>Payment Information:</strong> The Zoya Voice Assistant website and Zoya Android app do <strong>not</strong> embed an automated payment checkout and do <strong>not</strong> collect or store credit/debit card numbers, bank account credentials, or UPI PINs on our servers. Lifetime licenses are issued directly by the administrator for verified customers.
                  </li>
                  <li>
                    <strong>Technical &amp; Security Logs:</strong> We do not run Google Analytics or Firebase Analytics inside the Zoya Android app. On the website and API server, standard request metadata (such as IP address and request timestamps) is processed transiently for rate-limiting, abuse prevention, and server security.
                  </li>
                </ul>
              </section>

              {/* 2. How We Use Your Information */}
              <section className="glass-card rounded-2xl p-4 sm:p-6 space-y-2.5">
                <h2 className="font-bold text-zinc-900 text-sm sm:text-base flex items-center gap-2">
                  <Settings className="w-4 h-4 text-pink-600 shrink-0" aria-hidden="true" />
                  <span>2. How We Use Your Information</span>
                </h2>
                <ul className="list-disc pl-5 space-y-1.5">
                  <li>
                    <strong>Operating Website &amp; Zoya Services:</strong> To host and deliver official Zoya Android APK releases, verify package integrity (SHA-256 checksums), and authenticate access to your Zoya Voice Assistant Account Dashboard.
                  </li>
                  <li>
                    <strong>License Activation &amp; Device Verification:</strong> To bind your Lifetime license to your authorized Android phone, issue cryptographically signed offline entitlement tokens, enforce the one-device binding policy, and process self-service device unlinks (including enforcing the 24-hour cooldown between user-initiated unlinks).
                  </li>
                  <li>
                    <strong>Support &amp; Troubleshooting:</strong> To respond to your email, WhatsApp, or phone inquiries, resolve license binding questions, and assist with installation or configuration.
                  </li>
                  <li>
                    <strong>Updates &amp; Security Notices:</strong> To send optional Firebase Cloud Messaging (FCM) push notifications when a new official Zoya APK version is published or when your license binding state changes (such as device unlink or revocation).
                  </li>
                </ul>
              </section>

              {/* 3. Voice, Gemini API & AI Processing */}
              <section className="glass-card rounded-2xl p-4 sm:p-6 space-y-2.5">
                <h2 className="font-bold text-zinc-900 text-sm sm:text-base flex items-center gap-2">
                  <Mic className="w-4 h-4 text-pink-600 shrink-0" aria-hidden="true" />
                  <span>3. Voice, Gemini API &amp; AI Processing</span>
                </h2>
                <ul className="list-disc pl-5 space-y-1.5">
                  <li>
                    <strong>User-Configured Gemini API Key:</strong> Zoya uses the personal Google Gemini API key that you configure inside the Android app. Your Gemini API key is stored locally on your Android device and is used by the app to authenticate requests directly with Google&apos;s Gemini API.
                  </li>
                  <li>
                    <strong>Offline Wake-Word Processing vs. Gemini Live Conversation:</strong>
                    <ul className="list-circle pl-5 mt-1 space-y-1">
                      <li>
                        <em>Offline Wake-Word &amp; Voice Guardian:</em> Detection of the wake phrase (<strong>&ldquo;Hey Zoya&rdquo;</strong>), the sleep command (<strong>&ldquo;Bye Zoya&rdquo;</strong>), and local owner speaker recognition in <strong>Voice Guardian</strong> are processed locally on your Android phone. Continuous background audio is not streamed to external servers while Zoya is waiting for the wake word.
                      </li>
                      <li>
                        <em>Gemini Live Conversation &amp; Deep Research:</em> Once you wake Zoya or start an active voice session, your spoken audio and conversation prompts are transmitted to Google&apos;s Gemini API (using your configured Gemini API key) so the AI model can generate real-time spoken and text responses or perform requested web research.
                      </li>
                    </ul>
                  </li>
                  <li>
                    <strong>No Zoya Voice Assistant Voice Recording Storage:</strong> Zoya Voice Assistant&apos;s web servers and Cloud Firestore database do not receive, record, or store your live voice conversations or Gemini API key. Processing of audio and prompts sent to the Gemini API is governed by Google&apos;s Gemini API terms and privacy policies associated with your API key.
                  </li>
                </ul>
              </section>

              {/* 4. Device Permissions */}
              <section className="glass-card rounded-2xl p-4 sm:p-6 space-y-2.5">
                <h2 className="font-bold text-zinc-900 text-sm sm:text-base flex items-center gap-2">
                  <Smartphone className="w-4 h-4 text-pink-600 shrink-0" aria-hidden="true" />
                  <span>4. Device Permissions</span>
                </h2>
                <p>
                  Because Zoya is a hands-free voice assistant and phone automation tool for Android, it requests specific Android permissions to perform the actions you command. Each permission is used strictly for its stated functionality:
                </p>
                <ul className="list-disc pl-5 space-y-1.5">
                  <li>
                    <strong>Microphone:</strong> Used to listen for the offline wake/sleep phrases (&ldquo;Hey Zoya&rdquo; / &ldquo;Bye Zoya&rdquo;), verify the owner&apos;s voice in Voice Guardian, and capture spoken commands during active voice conversations.
                  </li>
                  <li>
                    <strong>Accessibility Service:</strong> Used only when explicitly enabled by you in Android Settings so Zoya can execute hands-free phone control commands on your behalf—such as opening apps, tapping, typing, swiping, reading and sending messages or initiating calls on WhatsApp and WhatsApp Business, running taught multi-step routines/macros, and locking the screen.
                  </li>
                  <li>
                    <strong>Phone &amp; Call State / Call Announcement:</strong> Used to detect incoming phone calls, announce the caller&apos;s name aloud (<strong>Call Announcement</strong>) so you know who is calling without looking at the screen, and assist with user-requested call actions.
                  </li>
                  <li>
                    <strong>System Settings &amp; Device Controls:</strong> Used to adjust device toggles on command—including flashlight/torch, screen brightness, media/ringer volume, silent mode, Wi-Fi hotspot, screen lock, and supported screen wake/unlock interactions.
                  </li>
                  <li>
                    <strong>Notifications &amp; Foreground Service (including Boot Receiver):</strong> Used to keep the voice listener active reliably in the background (and ready after a device reboot when enabled), read incoming notifications when requested, and display official update or license alerts via Firebase Cloud Messaging.
                  </li>
                  <li>
                    <strong>Internet &amp; Network Access:</strong> Used to communicate with the Google Gemini API, perform Deep Research web queries, verify your Lifetime license binding, and download official APK updates.
                  </li>
                </ul>
              </section>

              {/* 5. Local Memory & Storage */}
              <section className="glass-card rounded-2xl p-4 sm:p-6 space-y-2.5">
                <h2 className="font-bold text-zinc-900 text-sm sm:text-base flex items-center gap-2">
                  <HardDrive className="w-4 h-4 text-pink-600 shrink-0" aria-hidden="true" />
                  <span>5. Local Memory &amp; Storage</span>
                </h2>
                <ul className="list-disc pl-5 space-y-1.5">
                  <li>
                    <strong>Stored Locally on Your Android Device:</strong> Your configured Gemini API key, conversation history, saved long-term memories (people, notes, past context, and personal preferences), custom taught routines/macros, Voice Guardian voice profile, and cached ES256 offline license entitlement token are stored locally inside the Zoya app&apos;s private storage on your Android phone. They are not synced or backed up to Zoya Voice Assistant&apos;s cloud servers.
                  </li>
                  <li>
                    <strong>Stored in Zoya Voice Assistant Cloud Storage (Google Cloud Firestore):</strong> Only your website Google sign-in profile (<code className="font-mono text-zinc-800">users</code>), active website session records (<code className="font-mono text-zinc-800">user_sessions</code>), Lifetime license &amp; bound device verification records (<code className="font-mono text-zinc-800">licenses</code>), official APK release packages (<code className="font-mono text-zinc-800">releases</code>, <code className="font-mono text-zinc-800">apk_chunks</code>), and push notification registration records (<code className="font-mono text-zinc-800">fcm_devices</code>, <code className="font-mono text-zinc-800">fcm_notifications</code>) are stored in Cloud Firestore.
                  </li>
                </ul>
              </section>

              {/* 6. Data Sharing & Third-Party Services */}
              <section className="glass-card rounded-2xl p-4 sm:p-6 space-y-2.5">
                <h2 className="font-bold text-zinc-900 text-sm sm:text-base flex items-center gap-2">
                  <Share2 className="w-4 h-4 text-pink-600 shrink-0" aria-hidden="true" />
                  <span>6. Data Sharing &amp; Third-Party Services</span>
                </h2>
                <p>
                  We do not sell or rent your personal information. Data is shared only with the infrastructure and AI services necessary to operate Zoya and the Zoya Voice Assistant website:
                </p>
                <ul className="list-disc pl-5 space-y-1.5">
                  <li>
                    <strong>Google Gemini API:</strong> Receives voice audio and text prompts directly from your Android device using your configured Gemini API key to generate assistant responses.
                  </li>
                  <li>
                    <strong>Google OAuth 2.0 / OpenID Connect:</strong> Authenticates your Google account when you sign in to the Zoya Voice Assistant Account Dashboard.
                  </li>
                  <li>
                    <strong>Google Firebase (Cloud Firestore &amp; Firebase Cloud Messaging):</strong> Provides database storage (in Google Cloud region <code className="font-mono text-zinc-800">asia-south2</code>) for website user accounts, sessions, license device bindings, and APK releases, and delivers push notifications to registered Android devices via FCM HTTP v1.
                  </li>
                  <li>
                    <strong>Cloudflare Workers:</strong> Hosts the Zoya Voice Assistant web application (<code className="font-mono text-zinc-800">zoya.voicehq.workers.dev</code>) and executes edge API routes (<code className="font-mono text-zinc-800">/api/*</code>).
                  </li>
                </ul>
              </section>

              {/* 7. Data Security */}
              <section className="glass-card rounded-2xl p-4 sm:p-6 space-y-2.5">
                <h2 className="font-bold text-zinc-900 text-sm sm:text-base flex items-center gap-2">
                  <ShieldCheck className="w-4 h-4 text-pink-600 shrink-0" aria-hidden="true" />
                  <span>7. Data Security</span>
                </h2>
                <p>
                  We implement technical and cryptographic safeguards across our website, licensing backend, and Android verification flow:
                </p>
                <ul className="list-disc pl-5 space-y-1.5">
                  <li>
                    <strong>Authenticated Encryption &amp; Hashing for License Keys:</strong> Plaintext license keys are never stored in Cloud Firestore. Each license key is indexed using a one-way SHA-256 hash and stored using AES-256-GCM authenticated encryption bound to the license ID so only the authenticated license owner or administrator can reveal it.
                  </li>
                  <li>
                    <strong>Asymmetric ES256 Entitlement Signing:</strong> Device-bound license entitlements are signed using ECDSA P-256 (ES256) JSON Web Signatures, allowing the Android app to verify license authenticity and binding version cryptographically during offline grace periods (up to 30 days).
                  </li>
                  <li>
                    <strong>Hardened Account Sessions:</strong> Website sign-in uses OAuth 2.0 with PKCE (<code className="font-mono text-zinc-800">S256</code>), CSRF state, OIDC nonce validation, and RS256 signature verification against Google&apos;s official JWKS keys. Sessions are stored in signed <code className="font-mono text-zinc-800">HttpOnly</code> cookies rather than browser <code className="font-mono text-zinc-800">localStorage</code>.
                  </li>
                  <li>
                    <strong>Security Limitation Notice:</strong> While we apply industry-standard cryptographic and access-control measures, no method of transmission over the internet or electronic storage is completely immune to risk, and we do not claim absolute or 100% guaranteed security.
                  </li>
                </ul>
              </section>

              {/* 8. Data Retention & Deletion */}
              <section className="glass-card rounded-2xl p-4 sm:p-6 space-y-2.5">
                <h2 className="font-bold text-zinc-900 text-sm sm:text-base flex items-center gap-2">
                  <Clock className="w-4 h-4 text-pink-600 shrink-0" aria-hidden="true" />
                  <span>8. Data Retention &amp; Deletion</span>
                </h2>
                <ul className="list-disc pl-5 space-y-1.5">
                  <li>
                    <strong>On-Device Data:</strong> Local memories, conversation history, taught routines, preferences, and your Gemini API key remain on your Android device until you delete them within the Zoya app, clear the app&apos;s storage in Android Settings, or uninstall Zoya.
                  </li>
                  <li>
                    <strong>Website Login Sessions:</strong> Server-side login sessions (<code className="font-mono text-zinc-800">user_sessions</code>) automatically expire 7 days after sign-in and are deleted immediately when you click Sign Out.
                  </li>
                  <li>
                    <strong>Account &amp; Lifetime License Records:</strong> Your Google account profile and Lifetime license records are retained in Cloud Firestore for as long as your account or Lifetime license remains active so that you can view your license key, verify your device, and manage device unlinks. Stale or unregistered FCM tokens are automatically removed when reported invalid by Firebase Cloud Messaging.
                  </li>
                  <li>
                    <strong>Requesting Data Deletion:</strong> You may request deletion of your Zoya Voice Assistant website account record or associated customer support records at any time by contacting the creator via the email or WhatsApp details in Section 10. Please note that deleting a license record permanently disables the associated Lifetime license key.
                  </li>
                </ul>
              </section>

              {/* 9. Changes to Privacy Policy */}
              <section className="glass-card rounded-2xl p-4 sm:p-6 space-y-2.5">
                <h2 className="font-bold text-zinc-900 text-sm sm:text-base flex items-center gap-2">
                  <FileText className="w-4 h-4 text-pink-600 shrink-0" aria-hidden="true" />
                  <span>9. Changes to Privacy Policy</span>
                </h2>
                <p>
                  We may update this Privacy Policy from time to time to reflect changes in Zoya&apos;s features, Android permissions, or legal requirements. When we make changes, we will update the &ldquo;Last Updated&rdquo; date at the top of this page (<code className="font-mono text-pink-700">https://zoya.voicehq.workers.dev/ploecy</code>). Continued use of the Zoya Voice Assistant website or Zoya AI Assistant after an update constitutes acceptance of the revised policy.
                </p>
              </section>

              {/* 10. Contact Us */}
              <section className="glass-card rounded-2xl p-4 sm:p-6 space-y-3 border-pink-300/80">
                <h2 className="font-bold text-zinc-900 text-sm sm:text-base flex items-center gap-2">
                  <Mail className="w-4 h-4 text-pink-600 shrink-0" aria-hidden="true" />
                  <span>10. Contact Us</span>
                </h2>
                <p>
                  If you have any questions, privacy requests, or concerns about this Privacy Policy or how Zoya handles your data, please contact the creator directly:
                </p>

                <div className="p-3.5 sm:p-4 rounded-xl bg-pink-50/60 border border-pink-200/85 space-y-2 text-xs sm:text-sm">
                  <div>
                    <span className="font-semibold text-zinc-900">Legal / Creator Name: </span>
                    <span className="text-zinc-800 font-medium">Riyajul Ansari</span>
                  </div>
                  <div>
                    <span className="font-semibold text-zinc-900">Email: </span>
                    <a
                      href="mailto:riyajulansari113b@gmail.com?subject=Zoya%20Privacy%20Inquiry"
                      className="font-mono text-pink-600 hover:text-pink-700 hover:underline font-medium break-all"
                    >
                      riyajulansari113b@gmail.com
                    </a>
                  </div>
                  <div>
                    <span className="font-semibold text-zinc-900">Phone / WhatsApp: </span>
                    <a
                      href="https://wa.me/918825316434"
                      target="_blank"
                      rel="noopener noreferrer"
                      className="font-mono text-pink-600 hover:text-pink-700 hover:underline font-medium"
                    >
                      +91 8825316434
                    </a>
                  </div>
                </div>

                {/* Clickable Action Buttons */}
                <div className="pt-1 flex flex-col sm:flex-row items-stretch sm:items-center gap-2.5">
                  <a
                    href="mailto:riyajulansari113b@gmail.com?subject=Zoya%20Privacy%20Inquiry"
                    className="inline-flex items-center justify-center gap-2 px-4 py-2.5 min-h-[44px] rounded-xl text-xs sm:text-sm font-semibold text-white bg-gradient-to-r from-pink-600 to-rose-500 hover:from-pink-500 hover:to-rose-500 transition-all text-center focus-visible:outline-pink-600"
                  >
                    <Mail className="w-4 h-4 shrink-0" aria-hidden="true" />
                    <span>Send Email</span>
                  </a>
                  <a
                    href="https://wa.me/918825316434"
                    target="_blank"
                    rel="noopener noreferrer"
                    className="inline-flex items-center justify-center gap-2 px-4 py-2.5 min-h-[44px] rounded-xl text-xs sm:text-sm font-semibold text-pink-700 bg-white hover:bg-pink-100/70 border border-pink-200/90 transition-all text-center focus-visible:outline-pink-600"
                  >
                    <MessageCircle className="w-4 h-4 text-pink-600 shrink-0" aria-hidden="true" />
                    <span>WhatsApp (+91 8825316434)</span>
                  </a>
                  <a
                    href="tel:+918825316434"
                    className="inline-flex items-center justify-center gap-2 px-4 py-2.5 min-h-[44px] rounded-xl text-xs sm:text-sm font-semibold text-pink-700 bg-white hover:bg-pink-100/70 border border-pink-200/90 transition-all text-center focus-visible:outline-pink-600"
                  >
                    <PhoneCall className="w-4 h-4 text-pink-600 shrink-0" aria-hidden="true" />
                    <span>Call Creator</span>
                  </a>
                </div>
              </section>
            </div>

            {/* Bottom Navigation Action */}
            <div className="mt-7 pt-5 border-t border-pink-200/70 flex flex-col sm:flex-row items-stretch sm:items-center justify-between gap-3">
              <span className="text-xs text-zinc-500">
                Zoya Voice Assistant — Privacy Policy
              </span>
              <a
                href="/"
                onClick={(e) => {
                  e.preventDefault();
                  onBackHome();
                }}
                className="inline-flex items-center justify-center gap-2 px-5 py-2.5 min-h-[44px] rounded-xl text-xs sm:text-sm font-semibold text-white bg-gradient-to-r from-pink-600 to-rose-500 hover:from-pink-500 hover:to-rose-500 transition-all cursor-pointer focus-visible:outline-pink-600 text-center"
              >
                <ArrowLeft className="w-4 h-4 shrink-0" aria-hidden="true" />
                <span>Back to Zoya Voice Assistant</span>
              </a>
            </div>
          </article>
        </div>
      </main>
    </div>
  );
};
