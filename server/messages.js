'use strict';

// Everything a buyer reads from the server, in both languages.
// REVIEW: the Swahili was not written by a native speaker. Have one check every `sw` entry before real use.
const VERDICTS = {
    recalled: {
        en: ['Recalled. Do not drink or eat this', '{reasons}'],
        sw: ['Imeondolewa sokoni. Usiinywe wala kuila', '{reasons}'],
    },
    inactive: {
        en: ['This label was never activated', 'The maker has not confirmed putting it on {finished.en}. It may be stolen or spoiled. Do not buy it.'],
        sw: ['Lebo hii haijawahi kuidhinishwa', 'Mtengenezaji hajathibitisha kuiweka kwenye {finished.sw}. Huenda imeibwa au imeharibika. Usinunue.'],
    },
    opened: {
        en: ['This {item.en} was already opened', 'Its scratch code was used on {date}. If yours was sealed, it may be a refill or a copy.'],
        sw: ['{Item.sw} hii tayari ilifunguliwa', 'Msimbo wake wa siri ulitumika tarehe {date}. Ikiwa yako ilikuwa imefungwa, huenda imejazwa tena au ni nakala.'],
    },
    suspended: {
        en: ['A business that handled this is suspended', 'Do not buy it until the regulator clears it.'],
        sw: ['Biashara iliyoshughulikia bidhaa hii imesimamishwa', 'Usinunue hadi mdhibiti atakapoiruhusu.'],
    },
    notOnSale: {
        en: ['This {item.en} should not be on sale yet', 'No shop has confirmed receiving it.'],
        sw: ['{Item.sw} hii haipaswi kuuzwa bado', 'Hakuna duka lililothibitisha kuipokea.'],
    },
    registered: {
        en: ['Registered. Not yet proven genuine', 'It should be on sale at {shop}, {county}. After buying, scratch the panel and enter the code.'],
        sw: ['Imesajiliwa. Bado haijathibitishwa kuwa halisi', 'Inapaswa kuuzwa katika {shop}, {county}. Baada ya kununua, kwangua sehemu iliyofunikwa na uweke msimbo.'],
    },
    genuine: {
        en: ['Genuine', 'This is the first time this code has been used. It will not work again.'],
        sw: ['Halisi', 'Hii ni mara ya kwanza msimbo huu kutumika. Hautafanya kazi tena.'],
    },
    mismatch: {
        en: ['This code does not match', 'Check your typing. If it is right, the label is fake.'],
        sw: ['Msimbo huu haulingani', 'Hakiki ulivyoandika. Ikiwa ni sahihi, lebo ni bandia.'],
    },
};
// "Chupa" and "bidhaa" take the same agreement in Swahili, so one sentence serves both.
const BOTTLE = { 'item.en': 'bottle', 'Item.sw': 'Chupa', 'finished.en': 'a filled bottle', 'finished.sw': 'chupa iliyojazwa' };
const PRODUCT = { 'item.en': 'product', 'Item.sw': 'Bidhaa', 'finished.en': 'a finished product', 'finished.sw': 'bidhaa iliyokamilika' };
const wordsFor = (unit) => (unit === 'BOTTLE' ? BOTTLE : PRODUCT);
const CODE_IS_REAL = { en: 'The code is real, but: ', sw: 'Msimbo ni wa kweli, lakini: ' };

const ERRORS = {
    unknown: { en: 'This code is not on the register', sw: 'Msimbo huu haupo kwenye rejista' },
    badNumber: { en: 'That number is mistyped. Check the 10 digits and try again.', sw: 'Namba imeandikwa vibaya. Hakiki tarakimu 10 kisha ujaribu tena.' },
    tooMany: { en: 'Too many tries. Wait a minute and try again.', sw: 'Umejaribu mara nyingi mno. Subiri dakika moja kisha ujaribu tena.' },
    unavailable: { en: 'Checking is not available right now', sw: 'Huduma ya kuhakiki haipatikani kwa sasa' },
    noLabels: { en: 'The label records for this batch are missing, so the code can\'t be checked', sw: 'Rekodi za lebo za bidhaa hii hazipo, kwa hivyo msimbo hauwezi kuhakikiwa' },
    noPlace: { en: 'Say where you found it', sw: 'Sema uliipata wapi' },
    ledgerDown: { en: 'The ledger could not be reached. Try again.', sw: 'Rejista haikupatikana. Jaribu tena.' },
};

// Short, because a USSD screen and a single SMS both hold about 160 characters.
const PHONE = {
    language: { en: 'Trace: check a product / hakiki bidhaa\n1. English\n2. Kiswahili' },
    askNumber: { en: 'Enter the 10-digit number on the label', sw: 'Weka namba ya tarakimu 10 iliyo kwenye lebo' },
    askCode: { en: 'After paying, scratch and enter the 18-digit code', sw: 'Ukishalipa, kwangua, weka msimbo wa tarakimu 18' },
    smsCode: { en: 'After paying, scratch and SMS the 10-digit number and 18-digit code', sw: 'Ukishalipa, kwangua, kisha utume SW, namba ya tarakimu 10 na msimbo wa tarakimu 18' },
    badCode: { en: 'The scratch code has 18 digits. Check it and try again.', sw: 'Msimbo una tarakimu 18. Uhakiki kisha ujaribu tena.' },
    soldAt: { en: 'Should be on sale at {shop}, {county}.', sw: 'Muuzaji sahihi: {shop}, {county}.' },
    unknown: {
        en: 'Not on the register. No producer has registered this product. The label is fake or damaged.',
        sw: 'Haipo kwenye rejista. Hakuna mtengenezaji aliyesajili bidhaa hii. Lebo ni bandia au imeharibika.',
    },
    help: {
        en: 'Send the 10-digit number on the label, then the 18-digit scratch code. Kiswahili: anza na SW.',
        sw: 'Tuma SW, namba ya tarakimu 10 iliyo kwenye lebo, kisha msimbo wa tarakimu 18.',
    },
};

// One pass, so a business name that contains braces is never expanded again.
const fill = (text, values) => text.replace(/\{([\w.]+)\}/g, (_, name) => values[name]);

function verdictText(key, values = {}) {
    const [en, sw] = ['en', 'sw'].map((lang) => {
        const [title, detail] = VERDICTS[key][lang];
        return { title: fill(title, values), detail: fill(detail, values) };
    });
    return { ...en, sw };
}

function publicError(status, key) {
    return Object.assign(new Error(ERRORS[key].en), { status, sw: ERRORS[key].sw });
}

module.exports = { CODE_IS_REAL, ERRORS, PHONE, fill, verdictText, wordsFor, publicError };
