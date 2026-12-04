import React, { useRef } from 'react';
import { Info, Play } from 'lucide-react';
import {
  motion,
  useReducedMotion,
  useScroll,
  useTransform,
  type Variants,
} from 'motion/react';
import { ZoyaLogo } from './ZoyaLogo';
import {
  SETUP_VIDEO_URL,
  resolveSetupVideoEmbedUrl,
} from '../config/apkConfig';

const CUBIC_EASE = [0.16, 1, 0.3, 1] as const;
const headingWords = ['Download', '&', 'Install', '—', 'Android'];

export const InstallationGuide: React.FC = () => {
  const sectionRef = useRef<HTMLElement>(null);
  const shouldReduceMotion = useReducedMotion();
  const embedUrl = resolveSetupVideoEmbedUrl(SETUP_VIDEO_URL);

  const { scrollYProgress } = useScroll({
    target: sectionRef,
    offset: ['start end', 'end start'],
  });
  const storyY = useTransform(scrollYProgress, [0, 0.5, 1], [24, 0, -24]);
  const storyScale = useTransform(scrollYProgress, [0, 0.2, 0.8, 1], [0.975, 1, 1, 0.98]);
  const storyOpacity = useTransform(scrollYProgress, [0, 0.14, 0.86, 1], [0.72, 1, 1, 0.78]);

  const steps = [
    {
      number: '01',
      title: 'Download the APK',
      desc: 'Tap the Download APK button above to save the verified .apk package to your device.',
    },
    {
      number: '02',
      title: 'Open the package',
      desc: 'Tap the completed download notification or locate the file in your Android Files app.',
    },
    {
      number: '03',
      title: 'Allow installation',
      desc: 'If prompted with "Install unknown apps", open Settings and enable "Allow from this source".',
    },
    {
      number: '04',
      title: 'Launch Zoya',
      desc: 'Tap "Install", open Zoya AI Assistant, and grant microphone access to start speaking.',
    },
  ];

  const headingContainerVariants: Variants = {
    hidden: {},
    visible: {
      transition: {
        staggerChildren: shouldReduceMotion ? 0 : 0.04,
        delayChildren: shouldReduceMotion ? 0 : 0.06,
      },
    },
  };

  const headingWordVariants: Variants = {
    hidden: shouldReduceMotion ? { opacity: 1, y: 0 } : { opacity: 0, y: 12 },
    visible: {
      opacity: 1,
      y: 0,
      transition: {
        duration: shouldReduceMotion ? 0 : 0.45,
        ease: CUBIC_EASE,
      },
    },
  };

  return (
    <section
      ref={sectionRef}
      id="installation"
      aria-label="Installation Instructions"
      className="relative py-14 sm:py-20"
    >
      {/* Dynamic Section Atmospheric Blending */}
      <div
        aria-hidden="true"
        className="pointer-events-none absolute inset-0 -z-10 section-ambient-halo"
      />
      <div
        aria-hidden="true"
        className="pointer-events-none absolute inset-x-0 bottom-0 h-20 -z-10 section-transition-bridge"
      />

      <motion.div
        className="max-w-6xl mx-auto px-4 sm:px-6 lg:px-8"
        style={
          shouldReduceMotion
            ? undefined
            : { y: storyY, scale: storyScale, opacity: storyOpacity }
        }
      >
        <div className="max-w-2xl mx-auto text-center mb-10 sm:mb-12">
          <motion.div
            className="text-xs font-semibold text-pink-600 mb-2"
            initial={shouldReduceMotion ? false : { opacity: 0, y: 10 }}
            whileInView={{ opacity: 1, y: 0 }}
            viewport={{ once: false, amount: 0.2 }}
            transition={{
              duration: shouldReduceMotion ? 0 : 0.4,
              ease: CUBIC_EASE,
            }}
          >
            Watch First · Setup Guide
          </motion.div>
          <motion.h2
            className="text-2xl sm:text-3xl lg:text-4xl font-bold text-zinc-900 tracking-tight text-balance"
            variants={headingContainerVariants}
            initial={shouldReduceMotion ? false : 'hidden'}
            whileInView="visible"
            viewport={{ once: false, amount: 0.2 }}
          >
            {headingWords.map((word, index) => (
              <React.Fragment key={index}>
                <motion.span className="inline-block" variants={headingWordVariants}>
                  {word}
                </motion.span>
                {index < headingWords.length - 1 ? ' ' : ''}
              </React.Fragment>
            ))}
          </motion.h2>
          <motion.p
            className="mt-3 text-sm sm:text-base text-zinc-600 leading-relaxed"
            initial={shouldReduceMotion ? false : { opacity: 0, y: 12 }}
            whileInView={{ opacity: 1, y: 0 }}
            viewport={{ once: false, amount: 0.2 }}
            transition={{
              duration: shouldReduceMotion ? 0 : 0.5,
              delay: shouldReduceMotion ? 0 : 0.3,
              ease: CUBIC_EASE,
            }}
          >
            Watch the setup guide to learn how to install and activate Zoya on your Android phone.
          </motion.p>
        </div>

        {/* 16:9 Responsive YouTube Video Placeholder (Just above the 4 Installation Steps) */}
        <motion.div
          className="max-w-4xl mx-auto mb-8 sm:mb-10 glass-panel rounded-3xl p-3 sm:p-5"
          initial={shouldReduceMotion ? false : { opacity: 0, y: 20 }}
          whileInView={{ opacity: 1, y: 0 }}
          viewport={{ once: false, amount: 0.15 }}
          transition={{
            duration: shouldReduceMotion ? 0 : 0.55,
            ease: CUBIC_EASE,
          }}
        >
          <div className="relative w-full aspect-video rounded-2xl overflow-hidden border border-pink-200/80 bg-gradient-to-br from-pink-50/90 via-white to-rose-50/85 shadow-[inset_0_1px_0_rgba(255,255,255,0.85),0_12px_32px_-12px_rgba(219,39,119,0.12)]">
            {embedUrl ? (
              <iframe
                src={embedUrl}
                title="Zoya Android Setup Guide — Download & Install"
                className="w-full h-full border-0"
                allow="accelerometer; autoplay; clipboard-write; encrypted-media; gyroscope; picture-in-picture; web-share"
                referrerPolicy="strict-origin-when-cross-origin"
                allowFullScreen
              />
            ) : (
              <div className="relative w-full h-full flex flex-col items-center justify-center p-5 sm:p-8 text-center select-none">
                {/* Ambient radial glow backdrop inside video frame */}
                <div
                  aria-hidden="true"
                  className="pointer-events-none absolute inset-0 bg-[radial-gradient(circle_at_50%_42%,rgba(244,114,182,0.16)_0%,rgba(251,113,133,0.08)_42%,transparent_72%)]"
                />

                {/* Top corner brand & OS badge */}
                <div className="hidden sm:flex items-center justify-between w-full absolute top-4 left-0 right-0 px-5 pointer-events-none">
                  <div className="inline-flex items-center gap-2 px-3 py-1 rounded-xl bg-white/85 backdrop-blur-md border border-pink-200/75 shadow-2xs">
                    <ZoyaLogo size="xs" showText={false} />
                    <span className="text-xs font-semibold text-zinc-800">
                      Zoyalive · Official Setup Guide
                    </span>
                  </div>
                  <span className="px-2.5 py-1 rounded-lg bg-white/80 border border-pink-200/70 text-[11px] font-mono font-medium text-pink-700">
                    Android 8.0+
                  </span>
                </div>

                {/* Central Decorative Play Emblem & Coming Soon Badge */}
                <div className="relative z-10 flex flex-col items-center max-w-md mx-auto">
                  <div className="relative mb-3.5 sm:mb-4 flex items-center justify-center">
                    <div
                      aria-hidden="true"
                      className="absolute -inset-2.5 rounded-full bg-pink-400/15 blur-md"
                    />
                    <div className="relative w-14 h-14 sm:w-16 sm:h-16 rounded-2xl bg-gradient-to-br from-pink-600 via-pink-600 to-rose-500 border border-pink-400/40 shadow-[0_10px_24px_-6px_rgba(219,39,119,0.42),inset_0_1px_0_rgba(255,255,255,0.3)] flex items-center justify-center text-white">
                      <Play className="w-6 h-6 sm:w-7 sm:h-7 fill-white/95 translate-x-0.5" aria-hidden="true" />
                    </div>
                  </div>

                  {/* Required Badge: Setup Video Coming Soon */}
                  <span className="inline-flex items-center gap-2 px-3.5 py-1.5 rounded-xl bg-pink-50/95 border border-pink-200/90 text-pink-700 text-xs sm:text-sm font-bold tracking-tight shadow-2xs">
                    <span className="w-2 h-2 rounded-full bg-pink-600 animate-pulse" aria-hidden="true" />
                    <span>Setup Video Coming Soon</span>
                  </span>

                  <p className="mt-2.5 text-xs sm:text-sm text-zinc-600 leading-relaxed max-w-sm">
                    Step-by-step video walkthrough for installing and activating Zoya on your Android phone.
                  </p>
                </div>
              </div>
            )}
          </div>
        </motion.div>

        {/* 4-Step Ordered Grid */}
        <ol className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-5 list-none p-0">
          {steps.map((step, index) => (
            <motion.li
              key={step.number}
              className="glass-card rounded-2xl p-6 text-left"
              initial={shouldReduceMotion ? false : { opacity: 0, y: 22 }}
              whileInView={{ opacity: 1, y: 0 }}
              viewport={{ once: false, amount: 0.15 }}
              transition={{
                duration: shouldReduceMotion ? 0 : 0.5,
                delay: shouldReduceMotion ? 0 : index * 0.08,
                ease: CUBIC_EASE,
              }}
            >
              <span className="inline-block text-sm font-mono font-bold text-pink-600 tabular-nums mb-3">
                {step.number}.
              </span>

              <h3 className="text-base font-bold text-zinc-900 mb-2 tracking-tight">
                {step.title}
              </h3>

              <p className="text-xs sm:text-sm text-zinc-600 leading-relaxed">
                {step.desc}
              </p>
            </motion.li>
          ))}
        </ol>

        {/* Subtle Android Security Note */}
        <motion.div
          className="mt-6 glass-card rounded-2xl p-5 sm:p-6 flex flex-col sm:flex-row items-start gap-3.5"
          initial={shouldReduceMotion ? false : { opacity: 0, y: 18 }}
          whileInView={{ opacity: 1, y: 0 }}
          viewport={{ once: false, amount: 0.15 }}
          transition={{
            duration: shouldReduceMotion ? 0 : 0.5,
            delay: shouldReduceMotion ? 0 : 0.28,
            ease: CUBIC_EASE,
          }}
        >
          <div className="w-8 h-8 rounded-xl bg-pink-50 border border-pink-200/70 flex items-center justify-center text-pink-600 shrink-0">
            <Info className="w-4 h-4" aria-hidden="true" />
          </div>
          <div className="text-left text-xs sm:text-sm leading-relaxed">
            <h4 className="font-bold text-zinc-900 mb-0.5">
              Note on Direct APK Installation
            </h4>
            <p className="text-zinc-600">
              Because Zoya is distributed directly from its official website outside the Google Play Store, Android may show a standard prompt (such as <em>&quot;Install unknown apps&quot;</em>). This is normal for directly installed Android packages.
            </p>
          </div>
        </motion.div>
      </motion.div>
    </section>
  );
};
