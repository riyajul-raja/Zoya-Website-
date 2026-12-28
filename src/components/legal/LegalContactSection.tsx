import React from 'react';
import { Mail, MessageCircle, PhoneCall } from 'lucide-react';
import { ZOYA_LEGAL_INFO } from '../../config/legalConfig';

interface LegalContactSectionProps {
  sectionTitle?: string;
  introText: string;
  emailSubject: string;
}

export const LegalContactSection: React.FC<LegalContactSectionProps> = ({
  sectionTitle = 'Contact Us',
  introText,
  emailSubject,
}) => {
  const mailHref = `mailto:${ZOYA_LEGAL_INFO.email}?subject=${encodeURIComponent(emailSubject)}`;

  return (
    <section className="glass-card rounded-2xl p-4 sm:p-6 space-y-3 border-pink-300/80">
      <h2 className="font-bold text-zinc-900 text-sm sm:text-base flex items-center gap-2">
        <Mail className="w-4 h-4 text-pink-600 shrink-0" aria-hidden="true" />
        <span>{sectionTitle}</span>
      </h2>
      <p>{introText}</p>

      <div className="p-3.5 sm:p-4 rounded-xl bg-pink-50/60 border border-pink-200/85 space-y-2 text-xs sm:text-sm">
        <div>
          <span className="font-semibold text-zinc-900">Operator / Creator Name: </span>
          <span className="text-zinc-800 font-medium">{ZOYA_LEGAL_INFO.operatorName}</span>
        </div>
        <div>
          <span className="font-semibold text-zinc-900">Website: </span>
          <a
            href={ZOYA_LEGAL_INFO.canonicalOrigin}
            className="font-mono text-pink-600 hover:text-pink-700 hover:underline font-medium break-all"
          >
            {ZOYA_LEGAL_INFO.canonicalOrigin}
          </a>
        </div>
        <div>
          <span className="font-semibold text-zinc-900">Email: </span>
          <a
            href={mailHref}
            className="font-mono text-pink-600 hover:text-pink-700 hover:underline font-medium break-all"
          >
            {ZOYA_LEGAL_INFO.email}
          </a>
        </div>
        <div>
          <span className="font-semibold text-zinc-900">Phone / WhatsApp: </span>
          <a
            href={ZOYA_LEGAL_INFO.whatsappHref}
            target="_blank"
            rel="noopener noreferrer"
            className="font-mono text-pink-600 hover:text-pink-700 hover:underline font-medium"
          >
            {ZOYA_LEGAL_INFO.phoneDisplay}
          </a>
        </div>
      </div>

      <div className="pt-1 flex flex-col sm:flex-row items-stretch sm:items-center gap-2.5">
        <a
          href={mailHref}
          className="inline-flex items-center justify-center gap-2 px-4 py-2.5 min-h-[44px] rounded-xl text-xs sm:text-sm font-semibold text-white bg-gradient-to-r from-pink-600 to-rose-500 hover:from-pink-500 hover:to-rose-500 transition-all text-center focus-visible:outline-pink-600"
        >
          <Mail className="w-4 h-4 shrink-0" aria-hidden="true" />
          <span>Send Email</span>
        </a>
        <a
          href={ZOYA_LEGAL_INFO.whatsappHref}
          target="_blank"
          rel="noopener noreferrer"
          className="inline-flex items-center justify-center gap-2 px-4 py-2.5 min-h-[44px] rounded-xl text-xs sm:text-sm font-semibold text-pink-700 bg-white hover:bg-pink-100/70 border border-pink-200/90 transition-all text-center focus-visible:outline-pink-600"
        >
          <MessageCircle className="w-4 h-4 text-pink-600 shrink-0" aria-hidden="true" />
          <span>WhatsApp ({ZOYA_LEGAL_INFO.phoneDisplay})</span>
        </a>
        <a
          href={ZOYA_LEGAL_INFO.phoneHref}
          className="inline-flex items-center justify-center gap-2 px-4 py-2.5 min-h-[44px] rounded-xl text-xs sm:text-sm font-semibold text-pink-700 bg-white hover:bg-pink-100/70 border border-pink-200/90 transition-all text-center focus-visible:outline-pink-600"
        >
          <PhoneCall className="w-4 h-4 text-pink-600 shrink-0" aria-hidden="true" />
          <span>Call Creator</span>
        </a>
      </div>
    </section>
  );
};
