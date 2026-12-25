import { useEffect, useState } from 'react';

export type UiLanguage = 'en' | 'ne';

export const UI_LANGUAGE_STORAGE_KEY = 'inventory_ui_language';
export const UI_LANGUAGE_EVENT = 'inventory:language-changed';

const en = {
  'language.switch': 'Switch language',
  'login.brandName': 'ISP Inventory',
  'login.mobileBrand': 'Inventory System',
  'login.tagline': 'Multi-Branch Control Portal',
  'login.heroTitle': 'ISP Inventory Management System',
  'login.heroBody':
    'One secure workspace for internet service providers. Manage branches, stock, devices, customers, billing, and finance from a single portal.',
  'login.featureStock': 'Multi-branch stock, serials, and device tracking',
  'login.featureCustomers': 'Customers, subscriptions, and network operations',
  'login.featureFinance': 'Invoicing, VAT, payroll, and financial control',
  'login.secure': 'Secure sign-in',
  'login.welcome': 'Welcome back',
  'login.subtitle': 'Sign in to continue to ISP Inventory Management System.',
  'login.portalPill': 'Multi-Branch Inventory & Financial Control Portal',
  'login.emailLabel': 'Email Address / User ID',
  'login.passwordLabel': 'Password',
  'login.showPassword': 'Show password',
  'login.hidePassword': 'Hide password',
  'login.forgot': 'Forgot Password?',
  'login.keep': 'Keep me logged in',
  'login.submit': 'Sign In to System',
  'login.verifying': 'Verifying Credentials...',
  'login.retryIn': 'Retry in {seconds}s',
  'error.invalidCredentials': 'Invalid credentials. Please verify your email and password.',
  'error.invalidCredentialsShort': 'Invalid email or password.',
  'error.network': 'Cannot reach the server. Check your connection and try again.',
  'error.sessionExpired': 'Your session has expired. Sign in again.',
  'error.forbidden': 'You do not have permission for this action.',
  'error.notFound': 'The requested record was not found.',
  'error.server': 'Server error. Try again later.',
  'error.required': 'Please fill in all required fields.',
  'error.validation': 'Some values are not valid. Check the form and try again.',
  'session.idleNotice':
    'You were signed out after {minutes} minutes with no activity. Sign in again to continue.',
  'nav.searchPlaceholder': 'Search menu… ( / )',
  'nav.noMatch': 'No menu items match "{query}".',
  'nav.help': 'Help Center & Manual',
  'nav.languageName': 'नेपाली',
} as const;

export type MessageKey = keyof typeof en;

const ne: Record<MessageKey, string> = {
  'language.switch': 'भाषा परिवर्तन गर्नुहोस्',
  'login.brandName': 'ISP इन्भेन्टरी',
  'login.mobileBrand': 'इन्भेन्टरी प्रणाली',
  'login.tagline': 'बहु-शाखा नियन्त्रण पोर्टल',
  'login.heroTitle': 'ISP इन्भेन्टरी व्यवस्थापन प्रणाली',
  'login.heroBody':
    'इन्टरनेट सेवा प्रदायकहरूका लागि एक सुरक्षित कार्यस्थल। शाखा, स्टक, उपकरण, ग्राहक, बिलिङ र वित्त एकै पोर्टलबाट व्यवस्थापन गर्नुहोस्।',
  'login.featureStock': 'बहु-शाखा स्टक, सिरियल र उपकरण ट्र्याकिङ',
  'login.featureCustomers': 'ग्राहक, सदस्यता र नेटवर्क सञ्चालन',
  'login.featureFinance': 'इनभ्वाइसिङ, भ्याट, तलब र वित्तीय नियन्त्रण',
  'login.secure': 'सुरक्षित साइन इन',
  'login.welcome': 'स्वागत छ',
  'login.subtitle': 'ISP इन्भेन्टरी व्यवस्थापन प्रणालीमा जारी राख्न साइन इन गर्नुहोस्।',
  'login.portalPill': 'बहु-शाखा भण्डार र वित्तीय नियन्त्रण पोर्टल',
  'login.emailLabel': 'इमेल ठेगाना / प्रयोगकर्ता आईडी',
  'login.passwordLabel': 'पासवर्ड',
  'login.showPassword': 'पासवर्ड देखाउनुहोस्',
  'login.hidePassword': 'पासवर्ड लुकाउनुहोस्',
  'login.forgot': 'पासवर्ड बिर्सनुभयो?',
  'login.keep': 'मलाई लगइन राख्नुहोस्',
  'login.submit': 'प्रणालीमा साइन इन गर्नुहोस्',
  'login.verifying': 'प्रमाणहरू प्रमाणित हुँदैछ...',
  'login.retryIn': '{seconds} सेकेन्डमा पुनः प्रयास गर्नुहोस्',
  'error.invalidCredentials': 'अमान्य प्रमाणहरू। कृपया इमेल र पासवर्ड जाँच गर्नुहोस्।',
  'error.invalidCredentialsShort': 'अमान्य इमेल वा पासवर्ड।',
  'error.network': 'सर्भरमा पुग्न सकिएन। इन्टरनेट जाँच गरेर फेरि प्रयास गर्नुहोस्।',
  'error.sessionExpired': 'तपाईंको सत्र समाप्त भयो। फेरि साइन इन गर्नुहोस्।',
  'error.forbidden': 'यो कार्य गर्न तपाईंलाई अनुमति छैन।',
  'error.notFound': 'अनुरोध गरिएको रेकर्ड फेला परेन।',
  'error.server': 'सर्भर त्रुटि। पछि फेरि प्रयास गर्नुहोस्।',
  'error.required': 'कृपया सबै आवश्यक फिल्ड भर्नुहोस्।',
  'error.validation': 'केही मानहरू मान्य छैनन्। फारम जाँच गरेर फेरि प्रयास गर्नुहोस्।',
  'session.idleNotice':
    'तपाईं {minutes} मिनेट निष्क्रिय भएपछि साइन आउट गरियो। जारी राख्न फेरि साइन इन गर्नुहोस्।',
  'nav.searchPlaceholder': 'मेनु खोज्नुहोस्… ( / )',
  'nav.noMatch': '"{query}" सँग मिल्ने मेनु वस्तु छैन।',
  'nav.help': 'सहायता केन्द्र र म्यानुअल',
  'nav.languageName': 'English',
};

export const messages: Record<UiLanguage, Record<MessageKey, string>> = { en, ne };

const navLabelsNe: Record<string, string> = {
  'Company Overview': 'कम्पनी अवलोकन',
  'Inventory Dashboard': 'भण्डार ड्यासबोर्ड',
  'Finance Dashboard': 'वित्त ड्यासबोर्ड',
  'Workflow Approval Center': 'कार्यप्रवाह स्वीकृति केन्द्र',
  'My Profile': 'मेरो प्रोफाइल',
  'My Stock': 'मेरो स्टक',
  'My Attendance': 'मेरो उपस्थिति',
  'My Leave': 'मेरो बिदा',
  'My Payslips': 'मेरो तलब पर्ची',
  'My Documents': 'मेरा कागजात',
  'All Available Stock': 'उपलब्ध सबै स्टक',
  'Branch Stock Matrix': 'शाखा स्टक म्याट्रिक्स',
  'My Branch Stock': 'मेरो शाखा स्टक',
  'Stock Movement Ledger': 'स्टक चलन खाता',
  'Serial Log Register': 'सिरियल लग रजिस्टर',
  'Damaged Stock Matrix': 'क्षतिग्रस्त स्टक म्याट्रिक्स',
  'Damaged Stock Report': 'क्षतिग्रस्त स्टक रिपोर्ट',
  'Consumables Register': 'उपभोग्य वस्तु रजिस्टर',
  'Create Purchase Order': 'खरिद आदेश बनाउनुहोस्',
  'Create Purchase Bill': 'खरिद बिल बनाउनुहोस्',
  'Create Purchase Return': 'खरिद फिर्ता बनाउनुहोस्',
  'Purchase Orders Register': 'खरिद आदेश रजिस्टर',
  'Purchase Bills Register': 'खरिद बिल रजिस्टर',
  'Purchase Returns Register': 'खरिद फिर्ता रजिस्टर',
  'Create Sales Invoice': 'बिक्री इनभ्वाइस बनाउनुहोस्',
  'Create Sales Return': 'बिक्री फिर्ता बनाउनुहोस्',
  'Sales Invoices Register': 'बिक्री इनभ्वाइस रजिस्टर',
  'Sales Returns Register': 'बिक्री फिर्ता रजिस्टर',
  'Customer Device Serials': 'ग्राहक उपकरण सिरियल',
  'Field Work Orders': 'फिल्ड कार्य आदेश',
  'Journal Entry': 'जर्नल प्रविष्टि',
  'Cash & Bank Entry': 'नगद र बैंक प्रविष्टि',
  'Day Book': 'दैनिक खाता',
  'Trial Balance': 'ट्रायल ब्यालेन्स',
  'Profit & Loss': 'नाफा र नोक्सान',
  'Balance Sheet': 'ब्यालेन्स सिट',
  'Cash Flow': 'नगद प्रवाह',
  'Customer Ledger & Receivables': 'ग्राहक खाता र प्राप्य',
  'Vendor Ledger & Payments': 'आपूर्तिकर्ता खाता र भुगतान',
  'Daily Cash Close': 'दैनिक नगद समापन',
  'Sales Analysis': 'बिक्री विश्लेषण',
  'Purchase Analysis': 'खरिद विश्लेषण',
  'Product Analysis': 'उत्पादन विश्लेषण',
  'Customer Master Directory': 'ग्राहक मास्टर निर्देशिका',
  'Suppliers Directory': 'आपूर्तिकर्ता निर्देशिका',
  'Product Master Catalog': 'उत्पादन मास्टर क्याटलग',
  'Company Profile & Setup': 'कम्पनी प्रोफाइल र सेटअप',
  'Help Center & Manual': 'सहायता केन्द्र र म्यानुअल',
};

const navGroupLabelsNe: Record<string, string> = {
  Overview: 'अवलोकन',
  'My Workplace': 'मेरो कार्यस्थल',
  'Inventory & Stock': 'भण्डार र स्टक',
  'Procurement & Purchasing': 'खरिद र आपूर्ति',
  'Sales & Customers': 'बिक्री र ग्राहक',
  'Warehouse & Transfers': 'गोदाम र स्थानान्तरण',
  'Finance & Accounting': 'वित्त र लेखा',
  'People & HR': 'कर्मचारी र मानव संसाधन',
  'Master Data & Setup': 'मास्टर डाटा र सेटअप',
  'Administration & Governance': 'प्रशासन र सुशासन',
};

const navSectionLabelsNe: Record<string, string> = {
  Forms: 'फारमहरू',
  Registers: 'रजिस्टरहरू',
  'Reports & exports': 'रिपोर्ट र निर्यात',
  Entries: 'प्रविष्टिहरू',
  'Statements & ledgers': 'विवरण र खाताहरू',
  'Tax & assets': 'कर र सम्पत्ति',
  Analysis: 'विश्लेषण',
  People: 'कर्मचारी',
  Accounting: 'लेखा',
  Products: 'उत्पादन',
  Parties: 'पक्षहरू',
  NOC: 'NOC',
  Setup: 'सेटअप',
  Governance: 'सुशासन',
  Me: 'मेरो',
  'Receiving & reports': 'प्राप्ति र रिपोर्ट',
  'HR Org Master': 'HR संगठन मास्टर',
};

export function isUiLanguage(value: unknown): value is UiLanguage {
  return value === 'en' || value === 'ne';
}

/** English is always the default. Unknown or unreadable storage falls back to English. */
export function getUiLanguage(): UiLanguage {
  try {
    if (typeof window === 'undefined') return 'en';
    const stored = window.localStorage.getItem(UI_LANGUAGE_STORAGE_KEY);
    return isUiLanguage(stored) ? stored : 'en';
  } catch {
    return 'en';
  }
}

export function setUiLanguage(language: UiLanguage): void {
  const next: UiLanguage = isUiLanguage(language) ? language : 'en';
  try {
    if (typeof window !== 'undefined') {
      window.localStorage.setItem(UI_LANGUAGE_STORAGE_KEY, next);
      window.dispatchEvent(new CustomEvent(UI_LANGUAGE_EVENT, { detail: next }));
    }
  } catch {
    /* private mode: the current page still updates through the event below */
  }
}

export function useUiLanguage(): readonly [UiLanguage, (language: UiLanguage) => void] {
  const [language, setLanguage] = useState<UiLanguage>(() => getUiLanguage());
  useEffect(() => {
    if (typeof window === 'undefined') return undefined;
    const onCustom = (event: Event) => {
      const detail = (event as CustomEvent).detail;
      setLanguage(isUiLanguage(detail) ? detail : getUiLanguage());
    };
    const onStorage = (event: StorageEvent) => {
      if (event.key === UI_LANGUAGE_STORAGE_KEY) setLanguage(isUiLanguage(event.newValue) ? event.newValue : 'en');
    };
    window.addEventListener(UI_LANGUAGE_EVENT, onCustom);
    window.addEventListener('storage', onStorage);
    return () => {
      window.removeEventListener(UI_LANGUAGE_EVENT, onCustom);
      window.removeEventListener('storage', onStorage);
    };
  }, []);
  return [language, setUiLanguage] as const;
}

export function t(
  key: MessageKey,
  language: UiLanguage = getUiLanguage(),
  vars?: Record<string, string | number>
): string {
  const template = messages[language]?.[key] ?? messages.en[key] ?? key;
  if (!vars) return template;
  return template.replace(/\{(\w+)\}/g, (match, name) =>
    Object.prototype.hasOwnProperty.call(vars, name) ? String(vars[name]) : match
  );
}

export function navLabel(label: string, language: UiLanguage): string {
  if (language !== 'ne') return label;
  if (label === 'Help Center & Manual') return t('nav.help', 'ne');
  return navLabelsNe[label] ?? label;
}

export function navGroupLabel(label: string, language: UiLanguage): string {
  return language === 'ne' ? navGroupLabelsNe[label] ?? label : label;
}

export function navSectionLabel(label: string, language: UiLanguage): string {
  return language === 'ne' ? navSectionLabelsNe[label] ?? label : label;
}

/** Translate common user-facing errors; unknown server details stay unchanged. */
export function translateCommonError(message: string | null | undefined, language: UiLanguage): string {
  const text = String(message || '').trim();
  if (language !== 'ne' || !text) return text;
  const lower = text.toLowerCase();
  if (/invalid email or password|invalid credentials|incorrect password|wrong password/.test(lower)) {
    return t('error.invalidCredentialsShort', language);
  }
  if (/failed to fetch|fetch failed|network|econnrefused|timeout|timed out/.test(lower)) {
    return t('error.network', language);
  }
  if (/session|token|unauthorized|\b401\b/.test(lower)) return t('error.sessionExpired', language);
  if (/permission|forbidden|\b403\b/.test(lower)) return t('error.forbidden', language);
  if (/not found|\b404\b/.test(lower)) return t('error.notFound', language);
  if (/required/.test(lower)) return t('error.required', language);
  if (/valid|validation/.test(lower)) return t('error.validation', language);
  if (/server error|internal|\b500\b|\b502\b|\b503\b/.test(lower)) return t('error.server', language);
  return text;
}
