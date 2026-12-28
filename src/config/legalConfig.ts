export type LegalRouteKey = 'privacy' | 'terms' | 'refund' | 'delivery';

export const ZOYA_LEGAL_INFO = {
  brandName: 'Zoya Voice Assistant',
  appName: 'Zoya AI Assistant',
  packageName: 'com.riyajul.zoya',
  canonicalOrigin: 'https://zoya.voicehq.workers.dev',
  operatorName: 'Riyajul Ansari',
  creatorShortName: 'Riyajul',
  email: 'riyajulansari113b@gmail.com',
  phoneDisplay: '+91 8825316434',
  phoneHref: 'tel:+918825316434',
  whatsappHref: 'https://wa.me/918825316434',
  lastUpdated: '28 December 2026',
  routes: {
    privacy: '/privacy',
    privacyLegacy: '/ploecy',
    terms: '/terms',
    refund: '/refund',
    delivery: '/delivery',
  },
} as const;

export const LEGAL_NAV_ITEMS: Array<{
  key: LegalRouteKey;
  label: string;
  shortLabel: string;
  href: string;
}> = [
  {
    key: 'privacy',
    label: 'Privacy Policy',
    shortLabel: 'Privacy Policy',
    href: ZOYA_LEGAL_INFO.routes.privacy,
  },
  {
    key: 'terms',
    label: 'Terms & Conditions',
    shortLabel: 'Terms & Conditions',
    href: ZOYA_LEGAL_INFO.routes.terms,
  },
  {
    key: 'refund',
    label: 'Cancellation & Refund Policy',
    shortLabel: 'Cancellation & Refund',
    href: ZOYA_LEGAL_INFO.routes.refund,
  },
  {
    key: 'delivery',
    label: 'Digital Delivery Policy',
    shortLabel: 'Digital Delivery',
    href: ZOYA_LEGAL_INFO.routes.delivery,
  },
];
