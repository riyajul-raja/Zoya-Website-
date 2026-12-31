import React, { useRef } from 'react';
import {
  motion,
  useReducedMotion,
  useScroll,
  useTransform,
} from 'motion/react';
import { MagneticWrapper } from './LivingBackground';
import type { SiteInfoRouteKey } from '../config/legalConfig';

interface LifetimeLicenseCardProps {
  onNavigateLegal?: (route: SiteInfoRouteKey) => void;
}

const CUBIC_EASE = [0.16, 1, 0.3, 1] as const;

export const LifetimeLicenseCard: React.FC<LifetimeLicenseCardProps> = () => {
  const sectionRef = useRef<HTMLElement>(null);
  const shouldReduceMotion = useReducedMotion();

  const { scrollYProgress } = useScroll({
    target: sectionRef,
    offset: ['start end', 'end start'],
  });
  const storyY = useTransform(scrollYProgress, [0, 0.5, 1], [18, 0, -18]);
  const storyScale = useTransform(scrollYProgress, [0, 0.2, 0.82, 1], [0.985, 1, 1, 0.985]);
  const storyOpacity = useTransform(scrollYProgress, [0, 0.14, 0.86, 1], [0.82, 1, 1, 0.84]);

  return (
    <section
      ref={sectionRef}
      id="pricing"
      aria-label="zoya & Lifetime License"
      className="relative section-py scroll-mt-20 overflow-hidden"
    >
      {/* Matching Homepage Ambient Halo & Transition Bridge */}
      <div
        aria-hidden="true"
        className="pointer-events-none absolute inset-0 -z-10 section-ambient-halo"
      />
      <div
        aria-hidden="true"
        className="pointer-events-none absolute inset-x-0 bottom-0 h-20 -z-10 section-transition-bridge"
      />

      <motion.div
        className="max-w-2xl mx-auto px-3.5 sm:px-6"
        style={
          shouldReduceMotion
            ? undefined
            : { y: storyY, scale: storyScale, opacity: storyOpacity }
        }
      >
        {/* Single Continuous Pink + Deep Plum Liquid Glass Card */}
        <motion.div
          className="relative rounded-[26px] sm:rounded-[30px] p-[1px] bg-gradient-to-br from-pink-300/80 via-fuchsia-400/35 to-[#4a1942]/45 shadow-[0_24px_56px_-18px_rgba(74,25,66,0.28),0_12px_28px_-12px_rgba(219,39,119,0.2)]"
          initial={shouldReduceMotion ? false : { opacity: 0, y: 18 }}
          whileInView={{ opacity: 1, y: 0 }}
          viewport={{ once: false, amount: 0.2 }}
          transition={{ duration: shouldReduceMotion ? 0 : 0.5, ease: CUBIC_EASE }}
        >
          <div className="relative overflow-hidden rounded-[25px] sm:rounded-[29px] bg-[linear-gradient(148deg,rgba(255,255,255,0.93)_0%,rgba(253,242,248,0.92)_46%,rgba(190,24,93,0.1)_78%,rgba(74,25,66,0.18)_100%)] backdrop-blur-2xl px-5 py-6 sm:px-8 sm:py-7 text-left shadow-[inset_0_1px_0_rgba(255,255,255,0.95),inset_0_-1px_0_rgba(74,25,66,0.1)]">
            {/* Subtle Liquid Glass Specular Highlights & Deep Plum Bloom */}
            <div
              aria-hidden="true"
              className="pointer-events-none absolute inset-x-8 top-0 h-px bg-gradient-to-r from-transparent via-white to-transparent"
            />
            <div
              aria-hidden="true"
              className="pointer-events-none absolute -top-20 -right-16 w-56 h-56 rounded-full bg-pink-400/20 blur-3xl"
            />
            <div
              aria-hidden="true"
              className="pointer-events-none absolute -bottom-24 -left-12 w-60 h-60 rounded-full bg-[#4a1942]/18 blur-3xl"
            />

            <div className="relative z-10 flex flex-col items-start text-left">
              {/* 1. Prominent Price at Upper-Left */}
              <div className="flex flex-wrap items-baseline gap-x-2.5 gap-y-0.5 tabular-nums">
                <span className="text-4xl sm:text-[48px] font-extrabold tracking-tight leading-none bg-gradient-to-r from-[#2d1238] via-[#4a1942] to-pink-600 bg-clip-text text-transparent">
                  ₹299
                </span>
                <span className="text-sm sm:text-[15px] font-medium text-[#4a1942]/80">
                  One-time payment
                </span>
              </div>

              {/* 2. Heading directly below price */}
              <h2 className="mt-2.5 text-xl sm:text-2xl font-bold tracking-tight leading-snug text-zinc-900 sm:whitespace-nowrap">
                <span className="text-pink-600">zoya</span> &amp; Lifetime License
              </h2>

              {/* Delicate Glass Divider */}
              <div
                aria-hidden="true"
                className="my-4 sm:my-5 w-full h-px bg-gradient-to-r from-[#4a1942]/20 via-pink-300/45 to-transparent"
              />

              {/* 3. Free Trial Line */}
              <p className="inline-flex items-center px-3 py-1.5 rounded-xl bg-pink-100/75 border border-pink-200/80 text-xs sm:text-sm font-semibold text-[#4a1942] shadow-[inset_0_1px_0_rgba(255,255,255,0.85)]">
                🎁 Free 10-minute use
              </p>

              {/* 4. Short Description */}
              <p className="mt-3 text-[13px] sm:text-sm lg:text-[15px] text-zinc-700 leading-relaxed max-w-xl">
                Ek baar license key purchase karna hai, uske baad roz jitna chahein utna use karein. No monthly subscription.
              </p>

              {/* 5. Phone Information (integrated, no nested heavy box) */}
              <div className="mt-4 sm:mt-5 w-full border-l-2 border-pink-500/70 pl-3.5 py-0.5 text-left">
                <p className="text-xs sm:text-sm font-bold text-zinc-900 leading-snug">
                  1 License = 1 Phone
                </p>
                <p className="mt-0.5 text-xs sm:text-[13px] text-zinc-600 leading-relaxed">
                  Switching phones? Log the old one out from your dashboard.
                </p>
              </div>

              {/* 6. Bottom Pink Gradient Payment CTA (UI-only) */}
              <div className="mt-6 w-full">
                <MagneticWrapper className="w-full min-w-0">
                  <button
                    type="button"
                    className="group relative w-full min-h-[50px] sm:min-h-[54px] px-5 py-3 sm:py-3.5 rounded-2xl overflow-hidden font-semibold text-fluid-cta tracking-tight text-white bg-gradient-to-r from-[#4a1942] via-pink-600 to-rose-500 hover:from-[#3d1437] hover:via-pink-500 hover:to-rose-400 border border-pink-300/40 shadow-[0_12px_30px_-8px_rgba(219,39,119,0.48),inset_0_1px_0_rgba(255,255,255,0.28)] hover:shadow-[0_16px_36px_-8px_rgba(236,72,153,0.58),inset_0_1px_0_rgba(255,255,255,0.38)] hover:-translate-y-0.5 active:translate-y-0 active:scale-[0.99] transition-all duration-200 flex items-center justify-center cursor-pointer text-center focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-pink-600 tabular-nums"
                  >
                    <span
                      aria-hidden="true"
                      className="pointer-events-none absolute inset-x-0 top-0 h-1/2 bg-gradient-to-b from-white/20 to-transparent"
                    />
                    <span className="relative z-10">🔒 Secure Payment · ₹299</span>
                  </button>
                </MagneticWrapper>
              </div>
            </div>
          </div>
        </motion.div>
      </motion.div>
    </section>
  );
};
