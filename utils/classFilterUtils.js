const CLASS_FILTER_OPTIONS = [
    { value: 'All', label: 'All Classes' },
    { value: 'play_kg', label: 'Play / Nursery / KG' },
    { value: '1_5', label: 'Class 1 – 5' },
    { value: '6_8', label: 'Class 6 – 8' },
    { value: '9_10_ssc', label: 'Class 9 – 10 / SSC' },
    { value: 'inter_hsc', label: 'Inter / HSC (11–12)' },
    { value: 'o_a_level', label: 'O-Level / A-Level' },
    { value: 'admission_higher', label: 'Admission / Honours' },
    { value: 'others', label: 'Others (Spoken, Arabic, etc.)' }
];

const SPECIFIC_CLASS_CATEGORIES = [
    'play_kg',
    '1_5',
    '6_8',
    '9_10_ssc',
    'inter_hsc',
    'o_a_level',
    'admission_higher'
];

const matchesClassCategory = (rawClass, selectedCategory) => {
    if (!selectedCategory || selectedCategory === 'All') return true;
    const v = String(rawClass || '').trim().toLowerCase();
    if (!v) return false;

    switch (selectedCategory) {
        case 'play_kg':
            return /(?:play|paly|nurs[euai]*ry|nuersar[ayi]*|nursar[yi]|nurss[euai]*ry|narsary|\bkj\b|kg|prep|pre-?\s*school|pre-?\s*primary|pre-?\s*one|reception|shish?u|choto\s*baccha|v[ah]*orti\s*hoi\s*nai|not\s*admited|প্লে|\b[2-5]\s*years?(?:\s*old)?\b|\b[2-5]year\+)/i.test(v);
        case '1_5': {
            const cleaned = v
                .replace(/\b(?:hsc|ssc|o-?level|a-?level|as-?level)[\s-]*(?:20)?\d{2}\b/gi, ' ')
                .replace(/\b[2-5]\s*years?(?:\s*old)?\b/gi, ' ')
                .replace(/\b[2-5]year\+/gi, ' ');
            return /(?:^|[^0-9])([1-5])(?![0-9]|st|nd|rd|th|\s*year|\s*month)/i.test(cleaned) ||
                /\b(one|two|three|four|five)\b/i.test(cleaned) ||
                /\b[6-8]\s*year'?s?(?:\s*old)?\b/i.test(v);
        }
        case '6_8': {
            const cleaned = v
                .replace(/\b(?:hsc|ssc|o-?level|a-?level|as-?level)[\s-]*(?:20)?\d{2}\b/gi, ' ')
                .replace(/\b[6-8]\s*year'?s?(?:\s*old)?\b/gi, ' ');
            return /(?:^|[^0-9])([6-8])(?![0-9]|st|nd|rd|th|\s*year)/i.test(cleaned) ||
                /\b(six|seven|eight|jsc|08)\b/i.test(cleaned);
        }
        case '9_10_ssc': {
            const cleaned = v.replace(/\b(?:hsc|202\d)\b/gi, ' ');
            return /(?:^|[^0-9])(9|10)(?![0-9]|\s*year)/i.test(cleaned) ||
                /\b(ssc\d*|new\s*10|old\s*10|nine|ten|dhakil|dakhil)\b/i.test(v);
        }
        case 'inter_hsc':
            return /\b(inter|intermediate|intter|hsc\d*(?:science|commerce|arts)?|1st\s*year|2nd\s*year|first\s*year|second\s*year|11|12|alim)\b/i.test(v);
        case 'o_a_level':
            return /\b(o-?\s*level|a-?\s*level|as-?\s*level|as\s+examine|igcse)\b/i.test(v);
        case 'admission_higher':
            return /(?:admis+ion|addmission|admisssion|honou?rs|houn?rs|honors|versity|university|mediacal|medical|engineering|bba|mba|bbs|bcs|masters|llb|bsc|d[eg]+ree|diploma|polytec+nic|sem[ei]ster|priliminary|viva|ielts|ntrc)/i.test(v);
        case 'others':
            return !SPECIFIC_CLASS_CATEGORIES.some((cat) => matchesClassCategory(rawClass, cat));
        default:
            return true;
    }
};

/**
 * Legacy TSF-APP APK matcher (before app update): used by mergeClassWithClassType
 * so we append the category label whenever the deployed app wouldn't match `cls` on its own.
 */
const matchesLegacyAppClassCategory = (rawClass, selectedCategory) => {
    const v = String(rawClass || '').trim().toLowerCase();
    if (!v) return false;
    switch (selectedCategory) {
        case 'play_kg':
            return /(?:play|nurs[euai]*ry|nuersar[yi]|nursar[yi]|kg|prep|pre-?\s*school|pre-?\s*primary|pre-?\s*one|shish?u|প্লে)/i.test(v);
        case '1_5': {
            const cleaned = v.replace(/\b(?:hsc|ssc|o-?level|a-?level)[\s-]*(?:20)?\d{2}\b/gi, ' ');
            return /(?:^|[^0-9])([1-5])(?![0-9]|st|nd|rd|th|\s*year|\s*month)/i.test(cleaned) ||
                /\b(one|two|three|four|five)\b/i.test(cleaned);
        }
        case '6_8': {
            const cleaned = v.replace(/\b(?:hsc|ssc|o-?level|a-?level)[\s-]*(?:20)?\d{2}\b/gi, ' ');
            return /(?:^|[^0-9])([6-8])(?![0-9]|st|nd|rd|th|\s*year)/i.test(cleaned) ||
                /\b(six|seven|eight)\b/i.test(cleaned);
        }
        case '9_10_ssc': {
            const cleaned = v.replace(/\b(?:hsc|202\d)\b/gi, ' ');
            return /(?:^|[^0-9])(9|10)(?![0-9]|\s*year)/i.test(cleaned) ||
                /\b(ssc|new\s*10|old\s*10|nine|ten|dhakil|dakhil)\b/i.test(v);
        }
        case 'inter_hsc':
            return /\b(inter|intermediate|intter|hsc|1st\s*year|2nd\s*year|first\s*year|second\s*year|11|12|alim)\b/i.test(v);
        case 'o_a_level':
            return /\b(o-?\s*level|a-?\s*level|igcse)\b/i.test(v);
        case 'admission_higher':
            return /(?:admis+ion|addmission|admisssion|honours|honors|versity|university|medical|engineering|bba|mba|bcs|polytechnic|viva|ielts)/i.test(v);
        case 'others':
            return !SPECIFIC_CLASS_CATEGORIES.some((cat) => matchesLegacyAppClassCategory(rawClass, cat));
        default:
            return true;
    }
};

/**
 * For TSF-APP backward compatibility: if classType is set and the raw `class`
 * string wouldn't already match every selected category in the deployed TSF-APP's matcher,
 * append the missing category label(s) so the app filter matches accurately without cluttering normal cards.
 */
const mergeClassWithClassType = (doc) => {
    if (!doc) return doc;
    const cls = (doc.class || '').trim();
    const rawList = Array.isArray(doc.classType) ? doc.classType : (doc.classType ? [doc.classType] : []);
    const ctList = rawList.map((item) => String(item || '').trim()).filter(Boolean);
    if (ctList.length === 0) return doc;

    const missingLabels = [];
    for (const ct of ctList) {
        const option = CLASS_FILTER_OPTIONS.find(
            (o) => o.value !== 'All' && (o.label.toLowerCase() === ct.toLowerCase() || o.value.toLowerCase() === ct.toLowerCase())
        );
        if (!option) continue;
        if (!(cls && matchesLegacyAppClassCategory(cls, option.value))) {
            missingLabels.push(option.label);
        }
    }

    if (missingLabels.length === 0) return doc;
    const suffix = missingLabels.join(', ');
    return {
        ...doc,
        class: cls ? `${cls} (${suffix})` : suffix
    };
};

module.exports = {
    CLASS_FILTER_OPTIONS,
    matchesClassCategory,
    mergeClassWithClassType
};
