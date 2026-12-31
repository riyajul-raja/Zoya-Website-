import React, { useRef } from 'react';
import {
  Download,
  Smartphone,
  Calendar,
  HardDrive,
  FileCode,
  Clock,
  AlertCircle,
  RefreshCw,
} from 'lucide-react';
import {
  motion,
  useReducedMotion,
  useScroll,
  useTransform,
  type Variants,
} from 'motion/react';
import { MagneticWrapper } from './LivingBackground';
import { ZoyaLogo } from './ZoyaLogo';
import { ReleaseMetadata } from '../../server/storage';
import { DEFAULT_APK_CONFIG } from '../config/apkConfig';

interface ApkDownloadProps {
  latestRelease: ReleaseMetadata | null;
  loading: boolean;
  error?: string | null;
  onRetry?: () => void;
  onOpenAdmin?: () => void;
}

const CUBIC_EASE = [0.16, 1, 0.3, 1] as const;
const headingWords = ['Download', 'Zoya', 'AI', 'Assistant'];

export const ApkDownload: React.FC<ApkDownloadProps> = ({
  latestRelease,
  loading,
  error = null,
  onRetry,
}) => {
  const sectionRef = useRef<HTMLElement>(null);
  const shouldReduceMotion = useReducedMotion();

  const { scrollYProgress } = useScroll({
    target: sectionRef,
    offset: ['start end', 'end start'],
  });
  const storyY = useTransform(scrollYProgress, [0, 0.5, 1], [26, 0, -24]);
  const storyScale = useTransform(scrollYProgress, [0, 0.2, 0.8, 1], [0.975, 1, 1, 0.98]);
  const storyOpacity = useTransform(scrollYProgress, [0, 0.14, 0.86, 1], [0.75, 1, 1, 0.8]);

  const isAvailable = Boolean(
    latestRelease &&
    latestRelease.isPublished &&
    latestRelease.downloadUrl &&
    latestRelease.binaryVerified !== false
  );

  const headingContainerVariants: Variants = {
    hidden: {},
    visible: {
      transition: {
        staggerChildren: shouldReduceMotion ? 0 : 0.045,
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
      id="download"
      aria-label="Download Zoya Android APK"
      className="relative section-py scroll-mt-20 overflow-hidden"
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
            transition={{
              duration: shouldReduceMotion ? 0 : 0.4,
              ease: CUBIC_EASE,
            }}
          >
            <ZoyaLogo size="xs" showText={false} />
            <span>Official Android Release</span>
          </motion.div>
          <motion.h2
            className="text-fluid-h2 font-bold text-zinc-900 tracking-tight text-balance"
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
        </div>

        {/* Frosted Pink-Glass Release Card (APK-only metadata & download) */}
        <motion.div
          className="glass-panel rounded-2xl sm:rounded-3xl p-4 sm:p-8 md:p-10 min-w-0 max-w-full"
          initial={shouldReduceMotion ? false : { opacity: 0, y: 22 }}
          whileInView={{ opacity: 1, y: 0 }}
          viewport={{ once: false, amount: 0.15 }}
          transition={{
            duration: shouldReduceMotion ? 0 : 0.6,
            ease: CUBIC_EASE,
          }}
        >
          {/* Release Metadata Grid */}
          <div className="grid grid-cols-2 sm:grid-cols-4 gap-2.5 sm:gap-4 pb-5 sm:pb-6 border-b border-pink-200/60 tabular-nums">
            <motion.div
              className="p-2.5 sm:p-3.5 rounded-2xl bg-pink-50/50 border border-pink-200/60 text-left min-w-0"
              initial={shouldReduceMotion ? false : { opacity: 0, y: 10 }}
              whileInView={{ opacity: 1, y: 0 }}
              viewport={{ once: false, amount: 0.15 }}
              transition={{
                duration: shouldReduceMotion ? 0 : 0.45,
                delay: shouldReduceMotion ? 0 : 0.05,
                ease: CUBIC_EASE,
              }}
            >
              <span className="text-[11px] sm:text-xs text-zinc-500 flex items-center gap-1.5 mb-1">
                <FileCode className="w-3.5 h-3.5 text-pink-600 shrink-0" aria-hidden="true" />
                <span>Version</span>
              </span>
              <span className="text-xs sm:text-sm md:text-base font-bold text-zinc-900 font-mono break-words block">
                {loading
                  ? 'Loading...'
                  : isAvailable
                    ? `v${latestRelease?.versionName}`
                    : error
                      ? 'Unavailable'
                      : 'Not Published'}
              </span>
            </motion.div>

            <motion.div
              className="p-2.5 sm:p-3.5 rounded-2xl bg-pink-50/50 border border-pink-200/60 text-left min-w-0"
              initial={shouldReduceMotion ? false : { opacity: 0, y: 10 }}
              whileInView={{ opacity: 1, y: 0 }}
              viewport={{ once: false, amount: 0.15 }}
              transition={{
                duration: shouldReduceMotion ? 0 : 0.45,
                delay: shouldReduceMotion ? 0 : 0.12,
                ease: CUBIC_EASE,
              }}
            >
              <span className="text-[11px] sm:text-xs text-zinc-500 flex items-center gap-1.5 mb-1">
                <HardDrive className="w-3.5 h-3.5 text-pink-600 shrink-0" aria-hidden="true" />
                <span>APK Size</span>
              </span>
              <span className="text-xs sm:text-sm md:text-base font-bold text-zinc-900 font-mono break-words block">
                {loading
                  ? 'Loading...'
                  : isAvailable
                    ? latestRelease?.fileSizeFormatted
                    : '—'}
              </span>
            </motion.div>

            <motion.div
              className="p-2.5 sm:p-3.5 rounded-2xl bg-pink-50/50 border border-pink-200/60 text-left min-w-0"
              initial={shouldReduceMotion ? false : { opacity: 0, y: 10 }}
              whileInView={{ opacity: 1, y: 0 }}
              viewport={{ once: false, amount: 0.15 }}
              transition={{
                duration: shouldReduceMotion ? 0 : 0.45,
                delay: shouldReduceMotion ? 0 : 0.19,
                ease: CUBIC_EASE,
              }}
            >
              <span className="text-[11px] sm:text-xs text-zinc-500 flex items-center gap-1.5 mb-1">
                <Calendar className="w-3.5 h-3.5 text-pink-600 shrink-0" aria-hidden="true" />
                <span>Released</span>
              </span>
              <span className="text-xs sm:text-sm md:text-base font-bold text-zinc-900 font-mono break-words block">
                {loading
                  ? 'Loading...'
                  : isAvailable
                    ? latestRelease?.releaseDate
                    : '—'}
              </span>
            </motion.div>

            <motion.div
              className="p-2.5 sm:p-3.5 rounded-2xl bg-pink-50/50 border border-pink-200/60 text-left min-w-0"
              initial={shouldReduceMotion ? false : { opacity: 0, y: 10 }}
              whileInView={{ opacity: 1, y: 0 }}
              viewport={{ once: false, amount: 0.15 }}
              transition={{
                duration: shouldReduceMotion ? 0 : 0.45,
                delay: shouldReduceMotion ? 0 : 0.26,
                ease: CUBIC_EASE,
              }}
            >
              <span className="text-[11px] sm:text-xs text-zinc-500 flex items-center gap-1.5 mb-1">
                <Smartphone className="w-3.5 h-3.5 text-pink-600 shrink-0" aria-hidden="true" />
                <span>Android OS</span>
              </span>
              <span className="text-xs sm:text-sm font-semibold text-zinc-800 break-words leading-snug block mt-0.5">
                {isAvailable && latestRelease?.minAndroidVersion
                  ? latestRelease.minAndroidVersion
                  : DEFAULT_APK_CONFIG.minAndroidVersion}
              </span>
            </motion.div>
          </div>

          {/* Primary Download Action */}
          <div className="py-5 sm:py-8 flex flex-col items-center justify-center min-w-0">
            {loading ? (
              <div className="py-6 flex flex-col items-center gap-2 text-xs sm:text-sm text-zinc-500">
                <RefreshCw className="w-5 h-5 text-pink-500 animate-spin" aria-hidden="true" />
                <span>Checking latest published release...</span>
              </div>
            ) : isAvailable && latestRelease ? (
              <div className="w-full max-w-lg flex flex-col items-center min-w-0">
                <MagneticWrapper className="w-full min-w-0">
                  <a
                    href={latestRelease.downloadUrl}
                    download={latestRelease.fileName || 'zoya.apk'}
                    className="group relative w-full max-w-full inline-flex items-center justify-center gap-2 sm:gap-2.5 px-4 sm:px-6 py-3.5 sm:py-4 min-h-[50px] sm:min-h-[56px] rounded-2xl font-semibold text-fluid-cta tracking-tight text-white bg-gradient-to-r from-pink-600 via-pink-600 to-rose-500 hover:from-pink-500 hover:via-pink-600 hover:to-rose-500 border border-pink-400/30 shadow-[0_10px_28px_-6px_rgba(219,39,119,0.38),inset_0_1px_0_rgba(255,255,255,0.25)] hover:shadow-[0_14px_34px_-6px_rgba(219,39,119,0.48),inset_0_1px_0_rgba(255,255,255,0.35)] hover:-translate-y-0.5 active:translate-y-0 active:scale-[0.99] transition-all duration-200 cursor-pointer text-center focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-pink-600 tabular-nums"
                  >
                    <Download
                      className="w-4 h-4 sm:w-5 sm:h-5 text-white shrink-0 transition-transform duration-200 group-hover:translate-y-0.5"
                      aria-hidden="true"
                    />
                    <span className="text-center whitespace-normal break-words min-w-0">
                      Download Zoya APK · v{latestRelease.versionName} ({latestRelease.fileSizeFormatted})
                    </span>
                  </a>
                </MagneticWrapper>

                <div className="mt-3.5 flex flex-wrap items-center justify-center gap-x-2 gap-y-1 text-[11px] sm:text-xs text-zinc-500 text-center tabular-nums max-w-full px-1">
                  <span className="font-mono text-zinc-700 font-medium break-all">
                    {latestRelease.fileName}
                  </span>
                  <span aria-hidden="true" className="text-pink-300">·</span>
                  <span>Build {latestRelease.versionCode}</span>
                  {latestRelease.minAndroidVersion && (
                    <>
                      <span aria-hidden="true" className="text-pink-300">·</span>
                      <span>{latestRelease.minAndroidVersion}</span>
                    </>
                  )}
                </div>
              </div>
            ) : error ? (
              <div className="w-full max-w-md flex flex-col items-center p-5 sm:p-6 rounded-2xl bg-rose-50/60 border border-rose-200/80 text-center">
                <div className="w-10 h-10 rounded-xl bg-rose-100/90 border border-rose-200 flex items-center justify-center mb-3 text-rose-600">
                  <AlertCircle className="w-5 h-5" aria-hidden="true" />
                </div>
                <h3 className="text-base font-bold text-zinc-900 mb-1">
                  Unable to Load Latest Release
                </h3>
                <p className="text-xs sm:text-sm text-zinc-600 leading-relaxed max-w-xs mb-4">
                  {error}
                </p>
                {onRetry && (
                  <button
                    type="button"
                    onClick={onRetry}
                    className="inline-flex items-center justify-center gap-2 px-5 py-2.5 min-h-[44px] rounded-xl font-semibold text-xs sm:text-sm text-white bg-gradient-to-r from-pink-600 to-rose-500 hover:from-pink-500 hover:to-rose-500 transition-all cursor-pointer focus-visible:outline-pink-600"
                  >
                    <RefreshCw className="w-4 h-4 shrink-0" aria-hidden="true" />
                    <span>Retry</span>
                  </button>
                )}
              </div>
            ) : (
              <div className="w-full max-w-md flex flex-col items-center p-5 sm:p-6 rounded-2xl bg-pink-50/40 border border-pink-200/70 text-center">
                <div className="w-10 h-10 rounded-xl bg-pink-100/80 border border-pink-200 flex items-center justify-center mb-3 text-pink-600">
                  <Clock className="w-5 h-5" aria-hidden="true" />
                </div>
                <h3 className="text-base font-bold text-zinc-900 mb-1">
                  No Official Release Published
                </h3>
                <p className="text-xs sm:text-sm text-zinc-600 leading-relaxed max-w-xs mb-4">
                  No verified Zoya Android APK is currently marked as published. Check back shortly or retry to refresh release status.
                </p>
                {onRetry && (
                  <button
                    type="button"
                    onClick={onRetry}
                    className="inline-flex items-center justify-center gap-2 px-5 py-2.5 min-h-[44px] rounded-xl font-semibold text-xs sm:text-sm text-pink-700 bg-white hover:bg-pink-100/70 border border-pink-200/90 transition-all cursor-pointer focus-visible:outline-pink-600"
                  >
                    <RefreshCw className="w-4 h-4 shrink-0" aria-hidden="true" />
                    <span>Check Again</span>
                  </button>
                )}
              </div>
            )}
          </div>

          {/* Published Release Notes */}
          {isAvailable && latestRelease?.releaseNotes && (
            <div className="mt-2 pt-5 border-t border-pink-200/60 text-left">
              <h4 className="text-xs font-semibold text-zinc-700 mb-2">
                Release Notes (v{latestRelease.versionName})
              </h4>
              <div className="p-4 rounded-2xl bg-pink-50/40 border border-pink-200/60 text-xs sm:text-sm text-zinc-700 leading-relaxed whitespace-pre-line font-sans">
                {latestRelease.releaseNotes}
              </div>
            </div>
          )}

        </motion.div>
      </motion.div>
    </section>
  );
};
