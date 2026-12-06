/**
 * Lightweight i18n + RTL layer (roadmap gap #7).
 *
 * Deliberately tiny: a three-language dictionary (EN / RU / AR), a `t()`
 * translator with {{var}} interpolation and English fallback, and a provider
 * that mirrors the active language onto <html lang> + <html dir> so the whole
 * document flips for right-to-left operators. No runtime dependency — the
 * core (resolveLanguage / dirForLanguage / translate) is pure and unit-tested;
 * React wiring is a thin context wrapper whose default value is English so
 * components never crash if rendered outside the provider (e.g. early tests).
 *
 * Languages were chosen for the actual floor: English (default), Russian for
 * the marketplace operations team, Arabic for UAE warehouse operators (RTL).
 */
import {
  createContext,
  useContext,
  useEffect,
  useMemo,
  useState,
  type ReactNode,
} from 'react';
import { safeLocalStorage } from './safeStorage';

export type LanguageCode = 'en' | 'ru' | 'ar';
export type TextDirection = 'ltr' | 'rtl';

/** Persisted preference key (value: LanguageCode). */
export const I18N_STORAGE_KEY = 'yesi_lang_v1';

/** Languages whose script flows right-to-left. Arabic is the only one today. */
export const RTL_LANGUAGES: readonly LanguageCode[] = ['ar'];

export interface LanguageMeta {
  code: LanguageCode;
  label: string;
  dir: TextDirection;
}

export const SUPPORTED_LANGUAGES: readonly LanguageMeta[] = [
  { code: 'en', label: 'English', dir: 'ltr' },
  { code: 'ru', label: 'Русский', dir: 'ltr' },
  { code: 'ar', label: 'العربية', dir: 'rtl' },
];

export const DEFAULT_LANGUAGE: LanguageCode = 'en';

const LANGUAGE_CODES: readonly LanguageCode[] = ['en', 'ru', 'ar'];

/**
 * UI strings that ship translated. Keys not present in a dictionary fall back
 * to English; keys missing everywhere fall back to the key itself so a typo
 * can never blank the UI.
 */
const DICTIONARIES: Record<LanguageCode, Record<string, string>> = {
  en: {
    'app.name': 'YESI Lite WMS',
    'common.save': 'Save',
    'common.cancel': 'Cancel',
    'common.close': 'Close',
    'common.search': 'Search',
    'common.loading': 'Loading…',
    'common.confirm': 'Confirm',
    'common.delete': 'Delete',
    'common.refresh': 'Refresh',
    'login.title': 'Sign in to YESI-WMS',
    'login.username': 'Username',
    'login.password': 'Password',
    'login.signIn': 'Sign in',
    'login.otpTitle': 'One-time code',
    'login.otpHint': 'Check your Telegram bot for the 6-digit code.',
    'nav.dashboard': 'Dashboard',
    'nav.inventory': 'Inventory',
    'nav.pickPack': 'Pick & Pack',
    'nav.shipping': 'Shipping',
    'nav.marketplace': 'Marketplace',
    'nav.users': 'Users',
    'nav.settings': 'Settings',
    'lang.label': 'Language',
    'scan.routed': 'Scan routed',
    'ghost.banner': 'Ghost-posting check flagged this movement',
    'trace.window': 'Showing {{from}}–{{to}} of {{total}} rows',
  },
  ru: {
    'app.name': 'YESI Lite WMS',
    'common.save': 'Сохранить',
    'common.cancel': 'Отмена',
    'common.close': 'Закрыть',
    'common.search': 'Поиск',
    'common.loading': 'Загрузка…',
    'common.confirm': 'Подтвердить',
    'common.delete': 'Удалить',
    'common.refresh': 'Обновить',
    'login.title': 'Вход в YESI-WMS',
    'login.username': 'Имя пользователя',
    'login.password': 'Пароль',
    'login.signIn': 'Войти',
    'login.otpTitle': 'Одноразовый код',
    'login.otpHint': 'Проверьте код из 6 цифр в Telegram-боте.',
    'nav.dashboard': 'Панель',
    'nav.inventory': 'Инвентарь',
    'nav.pickPack': 'Комплектация',
    'nav.shipping': 'Отгрузка',
    'nav.marketplace': 'Маркетплейсы',
    'nav.users': 'Пользователи',
    'nav.settings': 'Настройки',
    'lang.label': 'Язык',
    'scan.routed': 'Скан → раздел',
    'ghost.banner': 'Проверка фантомных проводок выявила проблему',
    'trace.window': 'Показано {{from}}–{{to}} из {{total}} строк',
  },
  ar: {
    'app.name': 'YESI لايت WMS',
    'common.save': 'حفظ',
    'common.cancel': 'إلغاء',
    'common.close': 'إغلاق',
    'common.search': 'بحث',
    'common.loading': 'جارٍ التحميل…',
    'common.confirm': 'تأكيد',
    'common.delete': 'حذف',
    'common.refresh': 'تحديث',
    'login.title': 'تسجيل الدخول إلى YESI-WMS',
    'login.username': 'اسم المستخدم',
    'login.password': 'كلمة المرور',
    'login.signIn': 'تسجيل الدخول',
    'login.otpTitle': 'رمز الاستخدام مرة واحدة',
    'login.otpHint': 'تحقق من رمز الـ6 أرقام في بوت تيليجرام.',
    'nav.dashboard': 'لوحة التحكم',
    'nav.inventory': 'المخزون',
    'nav.pickPack': 'الجمع والتغليف',
    'nav.shipping': 'الشحن',
    'nav.marketplace': 'الأسواق',
    'nav.users': 'المستخدمون',
    'nav.settings': 'الإعدادات',
    'lang.label': 'اللغة',
    'scan.routed': 'تم توجيه المسح',
    'ghost.banner': 'فحص الترحيل الوهمي أشار إلى مشكلة',
    'trace.window': 'عرض {{from}}–{{to}} من {{total}} صفاً',
  },
};

/** Validate a stored/OS language tag, falling back to English. */
export function resolveLanguage(saved: string | null | undefined): LanguageCode {
  const normalized = (saved ?? '').trim().toLowerCase();
  // Accept BCP-47 input like "en-US" / "ar-AE" by taking the primary subtag.
  const primary = normalized.split('-')[0] as LanguageCode;
  return LANGUAGE_CODES.includes(primary) ? primary : DEFAULT_LANGUAGE;
}

/** Direction for a language — RTL languages flow right-to-left. */
export function dirForLanguage(lang: LanguageCode): TextDirection {
  return RTL_LANGUAGES.includes(lang) ? 'rtl' : 'ltr';
}

export function dictionaryFor(lang: LanguageCode): Record<string, string> {
  return DICTIONARIES[lang] ?? DICTIONARIES[DEFAULT_LANGUAGE];
}

/**
 * Translate `key` for `lang` with `{{var}}` interpolation. Missing keys fall
 * back to English, then to the raw key.
 */
export function translate(
  lang: LanguageCode,
  key: string,
  vars?: Record<string, string | number>,
): string {
  const dict = dictionaryFor(lang);
  const fallback = DICTIONARIES[DEFAULT_LANGUAGE];
  let text = dict[key] ?? fallback[key] ?? key;
  if (vars) {
    for (const [name, value] of Object.entries(vars)) {
      text = text.replaceAll(`{{${name}}}`, String(value));
    }
  }
  return text;
}

export interface I18nContextValue {
  language: LanguageCode;
  dir: TextDirection;
  isRtl: boolean;
  setLanguage: (lang: LanguageCode) => void;
  t: (key: string, vars?: Record<string, string | number>) => string;
}

const I18nContext = createContext<I18nContextValue>({
  language: DEFAULT_LANGUAGE,
  dir: dirForLanguage(DEFAULT_LANGUAGE),
  isRtl: false,
  setLanguage: () => undefined,
  t: (key, vars) => translate(DEFAULT_LANGUAGE, key, vars),
});

function readStoredLanguage(): LanguageCode {
  return resolveLanguage(safeLocalStorage.getItem(I18N_STORAGE_KEY));
}

/** Provider that keeps <html lang/dir> in sync with the chosen language. */
export function I18nProvider({ children }: { children: ReactNode }) {
  const [language, setLanguageState] = useState<LanguageCode>(readStoredLanguage);

  useEffect(() => {
    const dir = dirForLanguage(language);
    document.documentElement.lang = language;
    document.documentElement.dir = dir;
    return () => {
      document.documentElement.lang = '';
      document.documentElement.dir = '';
    };
  }, [language]);

  const value = useMemo<I18nContextValue>(
    () => ({
      language,
      dir: dirForLanguage(language),
      isRtl: RTL_LANGUAGES.includes(language),
      setLanguage: (lang) => {
        setLanguageState(lang);
        safeLocalStorage.setItem(I18N_STORAGE_KEY, lang);
      },
      t: (key, vars) => translate(language, key, vars),
    }),
    [language],
  );

  return <I18nContext.Provider value={value}>{children}</I18nContext.Provider>;
}

/** Access the active language + translator. Safe outside the provider (English). */
export function useI18n(): I18nContextValue {
  return useContext(I18nContext);
}
