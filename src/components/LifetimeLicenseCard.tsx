import React, { useRef } from 'react';
import {
  CheckCircle2,
  KeyRound,
  Smartphone,
  ShieldCheck,
  Mail,
  Info,
} from 'lucide-react';
import {
  motion,
  useReducedMotion,
  useScroll,
  useTransform,
} from 'motion/react';
import { ZoyaLogo } from './ZoyaLogo';
import { ZOYA_LEGAL_INFO, type SiteInfoRouteKey } from '../config/legalConfig';

interface LifetimeLicenseCardProps {
  onNavigateLegal: (route: SiteInfoRouteKey) => void;
}

const CUBIC_EASE = [0.16, 1, 0.3, 1] as const;

export const LifetimeLicenseCard: React.FC<LifetimeLicenseCardProps> = ({
  onNavigateLegal,
}) => {
  const sectionRef = useRef<HTMLElement>(null);
  const shouldReduceMotion = useReducedMotion();

  const { scrollYProgress } = useScroll({
    target: sectionRef,
    offset: ['start end', 'end start'],
  });
  const storyY = useTransform(scrollYProgress, [0, 0.5, 1], [22, 0, -20]);
  const storyScale = useTransform(scrollYProgress, [0, 0.18, 0.82, 1], [0.98, 1, 1, 0.985]);
  const storyOpacity = useTransform(scrollYProgress, [0, 0.12, 0.88, 1], [0.78, 1, 1, 0.82]);

  const highlights = [
    {
      title: 'One-time payment',
      desc: 'No recurring subscription or monthly renewal fee.',
    },
    {
      title: 'One Android device at a time',
      desc: 'Bound to your active phone; self-unlink from your Account Dashboard to move devices (24-hour cooldown between unlinks).',
    },
    {
      title: "Customer's own Google Gemini API key required",
      desc: 'Your API key is entered inside the Android app, stays on your device, and is never stored on Zoya servers.',
    },
    {
      title: 'Digital license activation & delivery',
      desc: 'Issued directly to your verified Google account email and revealed inside /account. Supports up to 30 days of offline token verification.',
    },
  ];

  return (
    <section
      ref={sectionRef}
      id="pricing"
      aria-label="Zoya Lifetime License Pricing"
      className="relative section-py scroll-mt-20 overflow-hidden"
    >
      {/* Subtle Ambient Halo */}
      <div
        aria-hidden="true"
        className="pointer-events-none absolute inset-0 -z-10 section-ambient-halo"
      />
      <div
        aria-hidden="true"
        className="pointer-events-none absolute inset-x-0 bottom-0 h-20 -z-10 section-transition-bridge"
      />

      <motion.div
        className="max-w-4xl xl:max-w-5xl mx-auto px-3 sm:px-6 lg:px-8"
        style={
          shouldReduceMotion
            ? undefined
            : { y: storyY, scale: storyScale, opacity: storyOpacity }
        }
      >
        <div className="max-w-2xl mx-auto text-center mb-8 sm:mb-10">
          <motion.div
            className="inline-flex items-center justify-center gap-2 text-xs sm:text-[13px] font-semibold text-pink-600 mb-2"
            initial={shouldReduceMotion ? false : { opacity: 0, y: 10 }}
            whileInView={{ opacity: 1, y: 0 }}
            viewport={{ once: false, amount: 0.2 }}
            transition={{ duration: shouldReduceMotion ? 0 : 0.4, ease: CUBIC_EASE }}
          >
            <ZoyaLogo size="xs" showText={false} />
            <span>Transparent Single-Tier Pricing</span>
          </motion.div>
          <motion.h2
            className="text-fluid-h2 font-bold text-zinc-900 tracking-tight text-balance"
            initial={shouldReduceMotion ? false : { opacity: 0, y: 12 }}
            whileInView={{ opacity: 1, y: 0 }}
            viewport={{ once: false, amount: 0.2 }}
            transition={{ duration: shouldReduceMotion ? 0 : 0.45, ease: CUBIC_EASE }}
          >
            Zoya Lifetime License
          </motion.h2>
        </div>

        {/* Standalone Frosted Pink + Deep Plum Pricing Card */}
        <motion.div
          className="glass-panel rounded-2xl sm:rounded-3xl overflow-hidden border-pink-300/60 shadow-[0_20px_50px_-16px_rgba(88,28,135,0.14),0_10px_28px_-10px_rgba(219,39,119,0.12)] min-w-0 max-w-full"
          initial={shouldReduceMotion ? false : { opacity: 0, y: 22 }}
          whileInView={{ opacity: 1, y: 0 }}
          viewport={{ once: false, amount: 0.15 }}
          transition={{ duration: shouldReduceMotion ? 0 : 0.6, ease: CUBIC_EASE }}
        >
          {/* Deep Plum Header Band */}
          <div className="relative bg-gradient-to-br from-[#2d1238] via-[#4a1942] to-[#7c1d52] px-5 py-6 sm:px-8 sm:py-8 text-white">
            <div
              aria-hidden="true"
              className="pointer-events-none absolute inset-x-0 top-0 h-px bg-gradient-to-r from-transparent via-pink-300/60 to-transparent"
            />
            <div className="flex flex-col sm:flex-row sm:items-end justify-between gap-4">
              <div className="space-y-1.5 text-left min-w-0">
                <p className="text-[11px] sm:text-xs font-semibold uppercase tracking-widest text-pink-200/95">
                  Digital Android Software License
                </p>
                <h3 className="text-lg sm:text-2xl font-bold tracking-tight text-white break-words">
                  Zoya AI Voice Assistant – Lifetime License
                </h3>
                <p className="text-xs sm:text-sm text-pink-100/90 leading-relaxed max-w-lg">
                  One-time license linked to your verified Google account. Operated by{' '}
                  <strong className="font-semibold text-white">
                    {ZOYA_LEGAL_INFO.operatorName}
                  </strong>
                  .
                </p>
              </div>

              <div className="text-left sm:text-right shrink-0 tabular-nums">
                <div className="text-3xl sm:text-4xl font-extrabold tracking-tight text-white">
                  ₹299 <span className="text-base sm:text-lg font-bold text-pink-200">INR</span>
                </div>
                <p className="mt-1 text-xs sm:text-[13px] font-medium text-pink-200/95">
                  One-time payment · No recurring subscription
                </p>
              </div>
            </div>
          </div>

          {/* License Details Body */}
          <div className="p-5 sm:p-8 space-y-5 text-left">
            <ul className="grid grid-cols-1 md:grid-cols-2 gap-3.5 sm:gap-4 list-none p-0">
              {highlights.map((item) => (
                <li
                  key={item.title}
                  className="p-3.5 sm:p-4 rounded-2xl bg-pink-50/55 border border-pink-200/70 flex items-start gap-3 min-w-0"
                >
                  <CheckCircle2
                    className="w-4 h-4 sm:w-5 sm:h-5 text-pink-600 shrink-0 mt-0.5"
                    aria-hidden="true"
                  />
                  <div className="min-w-0">
                    <h4 className="text-[13px] sm:text-sm font-bold text-zinc-900 leading-snug">
                      {item.title}
                    </h4>
                    <p className="mt-1 text-xs sm:text-[13px] text-zinc-600 leading-relaxed break-words">
                      {item.desc}
                    </p>
                  </div>
                </li>
              ))}
            </ul>

            {/* Quick Summary Strip */}
            <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5 sm:gap-3 pt-1 text-xs text-zinc-700">
              <div className="flex items-center gap-2 px-3.5 py-2.5 rounded-xl bg-white/80 border border-pink-200/70">
                <Smartphone className="w-4 h-4 text-pink-600 shrink-0" aria-hidden="true" />
                <span>1 active Android device</span>
              </div>
              <div className="flex items-center gap-2 px-3.5 py-2.5 rounded-xl bg-white/80 border border-pink-200/70">
                <KeyRound className="w-4 h-4 text-pink-600 shrink-0" aria-hidden="true" />
                <span>Bring your own Gemini key</span>
              </div>
              <div className="flex items-center gap-2 px-3.5 py-2.5 rounded-xl bg-white/80 border border-pink-200/70">
                <ShieldCheck className="w-4 h-4 text-pink-600 shrink-0" aria-hidden="true" />
                <span>ES256 verified activation</span>
              </div>
            </div>

            {/* Honest Current Availability & Delivery Notice (No Fake Checkout) */}
            <div className="p-4 rounded-2xl bg-purple-50/50 border border-pink-200/80 flex flex-col sm:flex-row sm:items-center justify-between gap-3.5">
              <div className="flex items-start gap-2.5 min-w-0">
                <Info className="w-4 h-4 text-[#4a1942] shrink-0 mt-0.5" aria-hidden="true" />
                <div className="text-xs sm:text-[13px] text-zinc-700 leading-relaxed min-w-0">
                  <strong className="text-zinc-900">Manual license issuance only right now:</strong>{' '}
                  Online payment checkout is not enabled on this website yet. Licenses are created
                  manually by {ZOYA_LEGAL_INFO.operatorName} after verification and delivered to your
                  Google-linked Account Dashboard (<code className="font-mono text-pink-700">/account</code>)
                  — not via instant automated delivery.
                </div>
              </div>

              <a
                href={ZOYA_LEGAL_INFO.routes.contact}
                onClick={(e) => {
                  e.preventDefault();
                  onNavigateLegal('contact');
                }}
                className="w-full sm:w-auto inline-flex items-center justify-center gap-2 px-4 sm:px-5 py-2.5 min-h-[44px] rounded-xl text-xs sm:text-sm font-semibold text-white bg-gradient-to-r from-[#4a1942] via-pink-700 to-rose-600 hover:from-[#3d1437] hover:via-pink-600 hover:to-rose-500 transition-all whitespace-nowrap shrink-0 focus-visible:outline-pink-600 text-center"
              >
                <Mail className="w-4 h-4 shrink-0" aria-hidden="true" />
                <span>Inquire / Contact Us</span>
              </a>
            </div>

            {/* Relevant Policy Links */}
            <div className="pt-3 border-t border-pink-200/60 flex flex-wrap items-center justify-between gap-x-4 gap-y-2 text-xs text-zinc-600">
              <span>Review policy details before purchasing:</span>
              <div className="flex flex-wrap items-center gap-x-4 gap-y-1">
                <a
                  href={ZOYA_LEGAL_INFO.routes.terms}
                  onClick={(e) => {
                    e.preventDefault();
                    onNavigateLegal('terms');
                  }}
                  className="text-pink-700 hover:underline font-semibold py-1"
                >
                  Terms &amp; Conditions
                </a>
                <a
                  href={ZOYA_LEGAL_INFO.routes.refund}
                  onClick={(e) => {
                    e.preventDefault();
                    onNavigateLegal('refund');
                  }}
                  className="text-pink-700 hover:underline font-semibold py-1"
                >
                  Cancellation &amp; Refund
                </a>
                <a
                  href={ZOYA_LEGAL_INFO.routes.delivery}
                  onClick={(e) => {
                    e.preventDefault();
                    onNavigateLegal('delivery');
                  }}
                  className="text-pink-700 hover:underline font-semibold py-1"
                >
                  Digital Delivery Policy
                </a>
              </div>
            </div>
          </div>
        </motion.div>
      </motion.div>
    </section>
  );
};
