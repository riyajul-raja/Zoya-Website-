import React, { useEffect } from 'react';
import { ArrowLeft } from 'lucide-react';
import { ZoyaBrandLink } from '../ZoyaBrandLink';
import { ZoyaLogo } from '../ZoyaLogo';
import {
  LEGAL_NAV_ITEMS,
  SITE_INFO_NAV_ITEMS,
  ZOYA_LEGAL_INFO,
  type SiteInfoRouteKey,
} from '../../config/legalConfig';

export interface LegalNavigationHandlers {
  onBackHome: () => void;
  onOpenAdmin: () => void;
  onNavigateLegal: (route: SiteInfoRouteKey) => void;
  onOpenContact?: () => void;
}

interface LegalPageLayoutProps extends LegalNavigationHandlers {
  activePage: SiteInfoRouteKey;
  pageTitle: string;
  documentTitle: string;
  canonicalPath: string;
  legacyPathNote?: string;
  lastUpdated?: string;
  documentLabel?: string;
  showPolicySwitcher?: boolean;
  children: React.ReactNode;
}

export const LegalPageLayout: React.FC<LegalPageLayoutProps> = ({
  activePage,
  pageTitle,
  documentTitle,
  canonicalPath,
  legacyPathNote,
  lastUpdated = ZOYA_LEGAL_INFO.lastUpdated,
  documentLabel = 'Official Policy Document',
  showPolicySwitcher = true,
  onBackHome,
  onOpenAdmin,
  onNavigateLegal,
  children,
}) => {
  useEffect(() => {
    const prevTitle = document.title;
    document.title = documentTitle;
    return () => {
      document.title = prevTitle;
    };
  }, [documentTitle]);

  return (
    <div className="relative z-10 flex-1 min-h-screen flex flex-col">
      {/* Sticky Top Header */}
      <header className="sticky top-0 z-40 bg-white/85 backdrop-blur-xl border-b border-pink-200/75 shadow-[0_8px_30px_rgba(219,39,119,0.05)]">
        <div className="max-w-5xl xl:max-w-6xl mx-auto px-3 sm:px-6 lg:px-8 h-16 flex items-center justify-between gap-2.5 sm:gap-4">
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
            className="inline-flex items-center gap-1.5 px-3 sm:px-3.5 py-2 min-h-[44px] rounded-xl bg-white hover:bg-pink-50 border border-pink-200/85 text-xs sm:text-sm font-semibold text-zinc-800 hover:text-pink-700 transition-colors cursor-pointer focus-visible:outline-pink-600 shrink-0 whitespace-nowrap"
          >
            <ArrowLeft className="w-4 h-4 text-pink-600 shrink-0" aria-hidden="true" />
            <span className="sm:hidden">Home</span>
            <span className="hidden sm:inline">Back to Zoya Voice Assistant</span>
          </a>
        </div>
      </header>

      {/* Main Content */}
      <main className="flex-1 py-6 sm:py-12 px-3 sm:px-6 lg:px-8 min-w-0">
        <div className="max-w-4xl xl:max-w-5xl mx-auto min-w-0 space-y-5">
          {/* Interactive Page Switcher */}
          {showPolicySwitcher ? (
            <nav
              aria-label="Zoya Legal Policies"
              className="flex flex-wrap items-center gap-1.5 p-1.5 rounded-2xl bg-white/80 border border-pink-200/75 backdrop-blur-md"
            >
              {LEGAL_NAV_ITEMS.map((item) => {
                const isActive = activePage === item.key;
                return (
                  <a
                    key={item.key}
                    href={item.href}
                    aria-current={isActive ? 'page' : undefined}
                    onClick={(e) => {
                      e.preventDefault();
                      onNavigateLegal(item.key);
                    }}
                    className={`inline-flex items-center justify-center px-3.5 py-2 min-h-[40px] rounded-xl text-xs sm:text-sm font-medium transition-colors whitespace-nowrap focus-visible:outline-pink-600 ${
                      isActive
                        ? 'bg-pink-600 text-white shadow-xs font-semibold'
                        : 'text-zinc-700 hover:text-pink-700 hover:bg-pink-50/80'
                    }`}
                  >
                    {item.shortLabel}
                  </a>
                );
              })}
            </nav>
          ) : (
            <nav
              aria-label="About and Contact Pages"
              className="flex flex-wrap items-center gap-1.5 p-1.5 rounded-2xl bg-white/80 border border-pink-200/75 backdrop-blur-md"
            >
              {SITE_INFO_NAV_ITEMS.map((item) => {
                const isActive = activePage === item.key;
                return (
                  <a
                    key={item.key}
                    href={item.href}
                    aria-current={isActive ? 'page' : undefined}
                    onClick={(e) => {
                      e.preventDefault();
                      onNavigateLegal(item.key);
                    }}
                    className={`inline-flex items-center justify-center px-3.5 py-2 min-h-[40px] rounded-xl text-xs sm:text-sm font-medium transition-colors whitespace-nowrap focus-visible:outline-pink-600 ${
                      isActive
                        ? 'bg-pink-600 text-white shadow-xs font-semibold'
                        : 'text-zinc-700 hover:text-pink-700 hover:bg-pink-50/80'
                    }`}
                  >
                    {item.label}
                  </a>
                );
              })}
              {LEGAL_NAV_ITEMS.map((item) => (
                <a
                  key={item.key}
                  href={item.href}
                  onClick={(e) => {
                    e.preventDefault();
                    onNavigateLegal(item.key);
                  }}
                  className="inline-flex items-center justify-center px-3.5 py-2 min-h-[40px] rounded-xl text-xs sm:text-sm font-medium transition-colors whitespace-nowrap focus-visible:outline-pink-600 text-zinc-700 hover:text-pink-700 hover:bg-pink-50/80"
                >
                  {item.shortLabel}
                </a>
              ))}
            </nav>
          )}

          <article className="glass-panel rounded-2xl sm:rounded-3xl p-4 sm:p-8 md:p-10 text-left min-w-0">
            {/* Page Title & Metadata */}
            <div className="pb-5 border-b border-pink-200/70 space-y-2.5">
              <div className="flex items-start sm:items-center gap-3 min-w-0">
                <div className="mt-0.5 sm:mt-0 shrink-0">
                  <ZoyaLogo size="sm" showText={false} />
                </div>
                <div className="min-w-0">
                  <h1 className="text-fluid-h3 sm:text-2xl md:text-3xl font-bold text-zinc-900 tracking-tight break-words text-balance">
                    {pageTitle}
                  </h1>
                  <div className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-1 text-xs sm:text-sm text-zinc-500">
                    {showPolicySwitcher && (
                      <>
                        <span>Last Updated: {lastUpdated}</span>
                        <span aria-hidden="true" className="text-pink-300">
                          ·
                        </span>
                      </>
                    )}
                    <span className="font-mono text-pink-700 break-all">
                      {ZOYA_LEGAL_INFO.canonicalOrigin.replace(/^https?:\/\//, '')}
                      {canonicalPath}
                    </span>
                    {legacyPathNote && (
                      <>
                        <span aria-hidden="true" className="text-pink-300">
                          ·
                        </span>
                        <span className="text-zinc-500">{legacyPathNote}</span>
                      </>
                    )}
                  </div>
                </div>
              </div>
            </div>

            {children}

            {/* Bottom Navigation Action */}
            <div className="mt-7 pt-5 border-t border-pink-200/70 flex flex-col sm:flex-row items-stretch sm:items-center justify-between gap-3">
              <span className="text-xs text-zinc-500">
                {ZOYA_LEGAL_INFO.brandName} — {documentLabel}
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

      {/* Quiet Legal Page Footer */}
      <footer className="pb-8 px-3 sm:px-6 lg:px-8 text-xs text-zinc-500">
        <div className="max-w-4xl xl:max-w-5xl mx-auto pt-4 border-t border-pink-200/60 flex flex-col sm:flex-row items-center justify-between gap-3">
          <div className="flex flex-wrap items-center justify-center sm:justify-start gap-x-3 gap-y-1">
            {SITE_INFO_NAV_ITEMS.map((item) => (
              <a
                key={item.key}
                href={item.href}
                onClick={(e) => {
                  e.preventDefault();
                  onNavigateLegal(item.key);
                }}
                className="hover:text-pink-600 transition-colors py-1 min-h-[36px] inline-flex items-center"
              >
                {item.label}
              </a>
            ))}
            {LEGAL_NAV_ITEMS.map((item) => (
              <a
                key={item.key}
                href={item.href}
                onClick={(e) => {
                  e.preventDefault();
                  onNavigateLegal(item.key);
                }}
                className="hover:text-pink-600 transition-colors py-1 min-h-[36px] inline-flex items-center"
              >
                {item.shortLabel}
              </a>
            ))}
          </div>
          <span className="text-center sm:text-right tabular-nums">
            &copy; {new Date().getFullYear()} {ZOYA_LEGAL_INFO.brandName} · Operated by {ZOYA_LEGAL_INFO.operatorName}
          </span>
        </div>
      </footer>
    </div>
  );
};
