import React, { useEffect } from 'react';
import { X, Mail, MessageCircle, PhoneCall } from 'lucide-react';
import { ZoyaLogo } from './ZoyaLogo';
import { ZOYA_LEGAL_INFO } from '../config/legalConfig';

interface ContactModalProps {
  isOpen: boolean;
  onClose: () => void;
}

export const ContactModal: React.FC<ContactModalProps> = ({ isOpen, onClose }) => {
  const email = ZOYA_LEGAL_INFO.email;
  const phoneDisplay = ZOYA_LEGAL_INFO.phoneDisplay;
  const whatsappLink = ZOYA_LEGAL_INFO.whatsappHref;
  const phoneLink = ZOYA_LEGAL_INFO.phoneHref;

  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && isOpen) {
        onClose();
      }
    };

    if (isOpen) {
      document.body.style.overflow = 'hidden';
      window.addEventListener('keydown', handleKeyDown);
    } else {
      document.body.style.overflow = '';
    }

    return () => {
      document.body.style.overflow = '';
      window.removeEventListener('keydown', handleKeyDown);
    };
  }, [isOpen, onClose]);

  if (!isOpen) return null;

  return (
    <div
      className="fixed inset-0 z-[120] flex items-center justify-center p-3 sm:p-4 bg-zinc-900/35 backdrop-blur-xs animate-overlay-fade"
      onClick={onClose}
      role="dialog"
      aria-modal="true"
      aria-labelledby="contact-modal-title"
    >
      <div
        className="relative w-full max-w-md max-h-[90dvh] bg-white/95 backdrop-blur-xl border border-pink-200 rounded-2xl sm:rounded-3xl p-4 sm:p-6 text-left shadow-2xl overflow-y-auto"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Header */}
        <div className="flex items-center justify-between pb-3.5 border-b border-pink-100">
          <div className="flex items-center gap-2.5 min-w-0">
            <ZoyaLogo size="xs" showText={false} />
            <div className="min-w-0">
              <h3 id="contact-modal-title" className="text-base sm:text-lg font-bold text-zinc-900 truncate">
                Contact Us
              </h3>
              <p className="text-[11px] sm:text-xs text-zinc-500">
                Direct support from {ZOYA_LEGAL_INFO.operatorName}
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="p-2 min-h-[44px] min-w-[44px] flex items-center justify-center rounded-xl text-zinc-500 hover:text-pink-600 hover:bg-pink-50 transition-colors focus-visible:outline-pink-600 cursor-pointer shrink-0"
            aria-label="Close modal"
          >
            <X className="w-5 h-5" aria-hidden="true" />
          </button>
        </div>

        {/* Contact Options */}
        <div className="mt-4 space-y-3">
          {/* 1. Email */}
          <div className="p-3.5 rounded-2xl bg-pink-50/50 border border-pink-200/80 space-y-2.5">
            <div className="flex items-center gap-2.5 min-w-0">
              <div className="w-8 h-8 rounded-xl bg-white border border-pink-200/80 flex items-center justify-center text-pink-600 shrink-0">
                <Mail className="w-4 h-4" aria-hidden="true" />
              </div>
              <div className="min-w-0">
                <span className="block text-[11px] font-semibold uppercase tracking-wider text-zinc-500">
                  Email
                </span>
                <span className="block text-xs sm:text-sm font-mono font-semibold text-zinc-900 break-all">
                  {email}
                </span>
              </div>
            </div>
            <a
              href={`mailto:${email}?subject=Zoya%20AI%20Assistant%20Support`}
              className="w-full inline-flex items-center justify-center gap-2 py-2.5 px-4 min-h-[44px] rounded-xl text-xs sm:text-sm font-semibold text-white bg-gradient-to-r from-pink-600 to-rose-500 hover:from-pink-500 hover:to-rose-500 transition-all text-center focus-visible:outline-pink-600"
            >
              <Mail className="w-4 h-4 shrink-0" aria-hidden="true" />
              <span>Send Email</span>
            </a>
          </div>

          {/* 2. WhatsApp */}
          <div className="p-3.5 rounded-2xl bg-pink-50/50 border border-pink-200/80 space-y-2.5">
            <div className="flex items-center gap-2.5 min-w-0">
              <div className="w-8 h-8 rounded-xl bg-white border border-pink-200/80 flex items-center justify-center text-pink-600 shrink-0">
                <MessageCircle className="w-4 h-4" aria-hidden="true" />
              </div>
              <div className="min-w-0">
                <span className="block text-[11px] font-semibold uppercase tracking-wider text-zinc-500">
                  WhatsApp
                </span>
                <span className="block text-xs sm:text-sm font-mono font-semibold text-zinc-900">
                  {phoneDisplay}
                </span>
              </div>
            </div>
            <a
              href={whatsappLink}
              target="_blank"
              rel="noopener noreferrer"
              className="w-full inline-flex items-center justify-center gap-2 py-2.5 px-4 min-h-[44px] rounded-xl text-xs sm:text-sm font-semibold text-pink-700 bg-white hover:bg-pink-100/70 border border-pink-200/90 transition-all text-center focus-visible:outline-pink-600"
            >
              <MessageCircle className="w-4 h-4 text-pink-600 shrink-0" aria-hidden="true" />
              <span>WhatsApp Message</span>
            </a>
          </div>

          {/* 3. Phone */}
          <div className="p-3.5 rounded-2xl bg-pink-50/50 border border-pink-200/80 space-y-2.5">
            <div className="flex items-center gap-2.5 min-w-0">
              <div className="w-8 h-8 rounded-xl bg-white border border-pink-200/80 flex items-center justify-center text-pink-600 shrink-0">
                <PhoneCall className="w-4 h-4" aria-hidden="true" />
              </div>
              <div className="min-w-0">
                <span className="block text-[11px] font-semibold uppercase tracking-wider text-zinc-500">
                  Phone
                </span>
                <span className="block text-xs sm:text-sm font-mono font-semibold text-zinc-900">
                  {phoneDisplay}
                </span>
              </div>
            </div>
            <a
              href={phoneLink}
              className="w-full inline-flex items-center justify-center gap-2 py-2.5 px-4 min-h-[44px] rounded-xl text-xs sm:text-sm font-semibold text-pink-700 bg-white hover:bg-pink-100/70 border border-pink-200/90 transition-all text-center focus-visible:outline-pink-600"
            >
              <PhoneCall className="w-4 h-4 text-pink-600 shrink-0" aria-hidden="true" />
              <span>Call Creator</span>
            </a>
          </div>
        </div>

        {/* Footer Close Button */}
        <div className="mt-4 pt-3.5 border-t border-pink-100 flex justify-end">
          <button
            type="button"
            onClick={onClose}
            className="w-full sm:w-auto px-5 py-2.5 min-h-[44px] rounded-xl text-xs sm:text-sm font-semibold text-zinc-700 hover:text-zinc-900 bg-zinc-100 hover:bg-zinc-200/80 transition-colors cursor-pointer focus-visible:outline-pink-600"
          >
            Close
          </button>
        </div>
      </div>
    </div>
  );
};
