/**
 * Public Telegram identities for the YESI-WMS sign-in flow. These are not
 * secrets: the BotFather token is sealed separately in the admin Telegram panel.
 */
export const TELEGRAM_BOT_USERNAME = 'Yesi_WMSBot';
export const TELEGRAM_BOT_URL = `https://t.me/${TELEGRAM_BOT_USERNAME}`;

/** Operator username that must equal this Telegram handle so one-time codes reach it. */
export const TELEGRAM_ADMIN_HANDLE = 'VinoVj1100';
