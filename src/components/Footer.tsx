import React from 'react';
import { ZoyaBrandLink } from './ZoyaBrandLink';
import { ReleaseMetadata } from '../../server/storage';

import { ZOYA_LEGAL_INFO, type SiteInfoRouteKey } from '../config/legalConfig';

interface FooterProps {
  latestRelease: ReleaseMetadata | null;
  onOpenPrivacy: () => void;
  onNavigateLegal: (route: SiteInfoRouteKey) => void;
  onOpenContact: () => void;
  onOpenAdmin: () => void;
}

export const Footer: React.FC<FooterProps> = ({
  latestRelease,
  onOpenPrivacy,
  onNavigateLegal,
  onOpenContact,
  onOpenAdmin,
}) => {
  const handleScrollTo = (id: string) => {
    const el = document.querySelector(id);
    if (el) {
      el.scrollIntoView({ behavior: 'smooth' });
    }
  };

  const isAvailable = Boolean(
    latestRelease &&
    latestRelease.isPublished &&
    latestRelease.downloadUrl &&
    latestRelease.binaryVerified !== false
  );

  return (
    <footer
      aria-label="Website Footer"
      className="pt-6 pb-8 sm:pt-10 sm:pb-12 px-3 sm:px-6 lg:px-8 text-zinc-600"
    >
      <div className="max-w-6xl xl:max-w-7xl mx-auto">
        <div className="glass-panel rounded-2xl sm:rounded-3xl p-4 sm:p-8">
          <div className="grid grid-cols-1 min-[380px]:grid-cols-2 lg:grid-cols-12 gap-6 sm:gap-8 pb-6 border-b border-pink-200/70">
            {/* Brand column */}
            <div className="col-span-1 min-[380px]:col-span-2 lg:col-span-4 flex flex-col items-start text-left min-w-0">
              <ZoyaBrandLink
                size="md"
                href="#hero"
                onAdminTrigger={onOpenAdmin}
                onNormalClick={() => handleScrollTo('#hero')}
              />
              <div className="mt-3 inline-flex flex-wrap items-center gap-2 text-[11px] sm:text-xs text-pink-700 font-mono tabular-nums bg-pink-50/80 border border-pink-200/75 px-3 py-1.5 rounded-xl max-w-full">
                <span className="w-1.5 h-1.5 rounded-full bg-pink-500 shrink-0" aria-hidden="true" />
                <span className="break-words">
                  {isAvailable
                    ? `Release ${latestRelease?.versionName} (${latestRelease?.fileSizeFormatted})`
                    : 'Active Development'}{' '}
                  · Standalone Android APK
                </span>
              </div>
            </div>

            {/* Navigation Links */}
            <div className="col-span-1 lg:col-span-3 text-left min-w-0">
              <h4 className="text-xs font-bold uppercase tracking-wider text-zinc-900 mb-2">
                Navigation
              </h4>
              <ul className="space-y-0.5 text-[13px] sm:text-sm">
                <li>
                  <button
                    type="button"
                    onClick={() => handleScrollTo('#hero')}
                    className="text-zinc-600 hover:text-pink-600 transition-colors duration-150 cursor-pointer text-left py-1.5 min-h-[44px] sm:min-h-[38px] w-full flex items-center focus-visible:outline-pink-600 rounded-sm"
                  >
                    Home
                  </button>
                </li>
                <li>
                  <button
                    type="button"
                    onClick={() => handleScrollTo('#pricing')}
                    className="text-zinc-600 hover:text-pink-600 transition-colors duration-150 cursor-pointer text-left py-1.5 min-h-[44px] sm:min-h-[38px] w-full flex items-center focus-visible:outline-pink-600 rounded-sm"
                  >
                    Lifetime License
                  </button>
                </li>
                <li>
                  <button
                    type="button"
                    onClick={() => handleScrollTo('#installation')}
                    className="text-zinc-600 hover:text-pink-600 transition-colors duration-150 cursor-pointer text-left py-1.5 min-h-[44px] sm:min-h-[38px] w-full flex items-center focus-visible:outline-pink-600 rounded-sm"
                  >
                    Installation Guide
                  </button>
                </li>
                <li>
                  <button
                    type="button"
                    onClick={() => handleScrollTo('#download')}
                    className="text-zinc-600 hover:text-pink-600 transition-colors duration-150 cursor-pointer text-left py-1.5 min-h-[44px] sm:min-h-[38px] w-full flex items-center focus-visible:outline-pink-600 rounded-sm"
                  >
                    Download APK
                  </button>
                </li>
                <li>
                  <button
                    type="button"
                    onClick={() => handleScrollTo('#features')}
                    className="text-zinc-600 hover:text-pink-600 transition-colors duration-150 cursor-pointer text-left py-1.5 min-h-[44px] sm:min-h-[38px] w-full flex items-center focus-visible:outline-pink-600 rounded-sm"
                  >
                    Features
                  </button>
                </li>
                <li>
                  <button
                    type="button"
                    onClick={() => handleScrollTo('#faq')}
                    className="text-zinc-600 hover:text-pink-600 transition-colors duration-150 cursor-pointer text-left py-1.5 min-h-[44px] sm:min-h-[38px] w-full flex items-center focus-visible:outline-pink-600 rounded-sm"
                  >
                    FAQ
                  </button>
                </li>
                <li>
                  <a
                    href={ZOYA_LEGAL_INFO.routes.about}
                    onClick={(e) => {
                      e.preventDefault();
                      onNavigateLegal('about');
                    }}
                    className="text-zinc-600 hover:text-pink-600 transition-colors duration-150 cursor-pointer text-left py-1.5 min-h-[44px] sm:min-h-[38px] w-full flex items-center focus-visible:outline-pink-600 rounded-sm"
                  >
                    About Us
                  </a>
                </li>
              </ul>
            </div>

            {/* Legal Policies */}
            <div className="col-span-1 lg:col-span-3 text-left min-w-0">
              <h4 className="text-xs font-bold uppercase tracking-wider text-zinc-900 mb-2">
                Legal &amp; Policies
              </h4>
              <ul className="space-y-0.5 text-[13px] sm:text-sm">
                <li>
                  <a
                    href={ZOYA_LEGAL_INFO.routes.privacy}
                    onClick={(e) => {
                      e.preventDefault();
                      onOpenPrivacy();
                    }}
                    className="text-zinc-600 hover:text-pink-600 transition-colors duration-150 cursor-pointer text-left py-1.5 min-h-[44px] sm:min-h-[38px] w-full flex items-center focus-visible:outline-pink-600 rounded-sm"
                  >
                    Privacy Policy
                  </a>
                </li>
                <li>
                  <a
                    href={ZOYA_LEGAL_INFO.routes.terms}
                    onClick={(e) => {
                      e.preventDefault();
                      onNavigateLegal('terms');
                    }}
                    className="text-zinc-600 hover:text-pink-600 transition-colors duration-150 cursor-pointer text-left py-1.5 min-h-[44px] sm:min-h-[38px] w-full flex items-center focus-visible:outline-pink-600 rounded-sm"
                  >
                    Terms &amp; Conditions
                  </a>
                </li>
                <li>
                  <a
                    href={ZOYA_LEGAL_INFO.routes.refund}
                    onClick={(e) => {
                      e.preventDefault();
                      onNavigateLegal('refund');
                    }}
                    className="text-zinc-600 hover:text-pink-600 transition-colors duration-150 cursor-pointer text-left py-1.5 min-h-[44px] sm:min-h-[38px] w-full flex items-center focus-visible:outline-pink-600 rounded-sm"
                  >
                    Cancellation &amp; Refund
                  </a>
                </li>
                <li>
                  <a
                    href={ZOYA_LEGAL_INFO.routes.delivery}
                    onClick={(e) => {
                      e.preventDefault();
                      onNavigateLegal('delivery');
                    }}
                    className="text-zinc-600 hover:text-pink-600 transition-colors duration-150 cursor-pointer text-left py-1.5 min-h-[44px] sm:min-h-[38px] w-full flex items-center focus-visible:outline-pink-600 rounded-sm"
                  >
                    Digital Delivery
                  </a>
                </li>
              </ul>
            </div>

            {/* Support */}
            <div className="col-span-1 lg:col-span-2 text-left min-w-0">
              <h4 className="text-xs font-bold uppercase tracking-wider text-zinc-900 mb-2">
                Support
              </h4>
              <ul className="space-y-0.5 text-[13px] sm:text-sm">
                <li>
                  <a
                    href={ZOYA_LEGAL_INFO.routes.contact}
                    onClick={(e) => {
                      e.preventDefault();
                      onNavigateLegal('contact');
                    }}
                    className="text-zinc-600 hover:text-pink-600 transition-colors duration-150 cursor-pointer text-left py-1.5 min-h-[44px] sm:min-h-[38px] w-full flex items-center focus-visible:outline-pink-600 rounded-sm"
                  >
                    Contact Us
                  </a>
                </li>
                <li>
                  <button
                    type="button"
                    onClick={onOpenContact}
                    className="text-zinc-600 hover:text-pink-600 transition-colors duration-150 cursor-pointer text-left py-1.5 min-h-[44px] sm:min-h-[38px] w-full flex items-center focus-visible:outline-pink-600 rounded-sm"
                  >
                    Quick Contact
                  </button>
                </li>
                <li>
                  <a
                    href={`mailto:${ZOYA_LEGAL_INFO.email}?subject=Zoya%20Feedback`}
                    className="text-zinc-600 hover:text-pink-600 transition-colors duration-150 py-1.5 min-h-[44px] sm:min-h-[38px] w-full flex items-center focus-visible:outline-pink-600 rounded-sm"
                  >
                    Report an Issue
                  </a>
                </li>
              </ul>
            </div>
          </div>

          {/* Bottom Credits & Copyright */}
          <div className="pt-5 flex flex-col sm:flex-row items-center justify-between gap-2 text-xs text-zinc-500">
            <div className="flex flex-wrap items-center justify-center sm:justify-start gap-1.5 text-center sm:text-left">
              <span className="font-medium text-zinc-700">Zoya Voice Assistant — Official Website</span>
              <span aria-hidden="true" className="text-pink-300">·</span>
              <span>
                Created &amp; operated by <strong className="text-zinc-800 font-semibold">{ZOYA_LEGAL_INFO.operatorName}</strong>
              </span>
            </div>

            <div className="flex items-center gap-1 text-zinc-500 text-center tabular-nums">
              <span>&copy; {new Date().getFullYear()} Zoya Voice Assistant · Zoya AI. All rights reserved.</span>
            </div>
          </div>
        </div>
      </div>
    </footer>
  );
};
