import i18n from 'i18next';
import { initReactI18next } from 'react-i18next';
import * as config from './config';

import enTranslation from './locales/en.json';
import elTranslation from './locales/el.json';
import fiTranslation from './locales/fi.json';
import ptTranslation from './locales/pt.json';
import svTranslation from './locales/sv.json';

const fallbackLng = 'en';

const resources = {
	en: { translation: enTranslation },
	el: { translation: elTranslation },
	fi: { translation: fiTranslation },
	pt: { translation: ptTranslation },
	sv: { translation: svTranslation },
};

if (config.I18N_WALLET_NAME_OVERRIDE) {
	for (const lang in resources) {
		resources[lang].translation.common.walletName = config.I18N_WALLET_NAME_OVERRIDE;
	}
}

// A single-language wallet still needs the system picker's translations for DC API.
export const walletLanguages = config.MULTI_LANGUAGE_DISPLAY ? Object.keys(resources) : [fallbackLng];

export const getLanguage = (locale?: string | null) => locale?.split(/[-_]/)[0].toLowerCase();

// A stale stored preference must not hide a supported system language.
const languageSetting = [localStorage.getItem('locale'), navigator.language, ...navigator.languages]
	.map(getLanguage)
	.find(language => language && walletLanguages.includes(language)) ?? fallbackLng;

i18n
	.use(initReactI18next)
	.on('languageChanged', (lng) => {
		document.documentElement.lang = lng;
	})
	.init({
		resources,
		fallbackLng,
		lng: languageSetting,
		interpolation: {
			escapeValue: false,
		},
	});

export default i18n;
