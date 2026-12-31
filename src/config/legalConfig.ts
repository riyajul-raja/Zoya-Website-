export type LegalRouteKey = 'privacy' | 'terms' | 'refund' | 'delivery';
export type SiteInfoRouteKey = LegalRouteKey | 'about' | 'contact';

export const ZOYA_LEGAL_INFO = {
  brandName: 'Zoya Voice Assistant',
  appName: 'Zoya AI Assistant',
  packageName: 'com.riyajul.zoya',
  canonicalOrigin: 'https://zoya.voicehq.workers.dev',
  operatorName: 'MD Riyajul Ansari',
  creatorShortName: 'MD Riyajul Ansari',
  email: 'riyajulansari113b@gmail.com',
  phoneDisplay: '+91 8825316434',
  phoneHref: 'tel:+918825316434',
  whatsappHref: 'https://wa.me/918825316434',
  lastUpdated: '31 December 2026',
  license: {
    name: 'Zoya Lifetime License',
    priceDisplay: '₹299 INR',
    amountInr: 299,
    billingType: 'One-time payment',
    devicePolicy: 'One Android device at a time',
    apiKeyNote: "Customer's own Google Gemini API key required",
  },
  routes: {
    about: '/about',
    contact: '/contact',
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

export const SITE_INFO_NAV_ITEMS: Array<{
  key: 'about' | 'contact';
  label: string;
  href: string;
}> = [
  {
    key: 'about',
    label: 'About Us',
    href: ZOYA_LEGAL_INFO.routes.about,
  },
  {
    key: 'contact',
    label: 'Contact Us',
    href: ZOYA_LEGAL_INFO.routes.contact,
  },
];
