const Lead = require('../models/Lead');
const RegTeacher = require('../models/RegTeacher');

const splitPhoneParts = (raw) =>
    String(raw || '')
        .split(/[/,;]+/)
        .map((p) => p.trim())
        .filter(Boolean);

const toLast10Digits = (num) => {
    if (!num) return '';
    const digits = String(num).replace(/\D/g, '');
    return digits.length >= 10 ? digits.slice(-10) : '';
};

const extractLast10Set = (raw) => {
    const set = new Set();
    splitPhoneParts(raw).forEach((part) => {
        const k = toLast10Digits(part);
        if (k) set.add(k);
    });
    return set;
};

const getPhoneVariants = (raw) => {
    const variants = new Set();
    splitPhoneParts(raw).forEach((part) => {
        variants.add(part);
        const last10 = toLast10Digits(part);
        if (last10) {
            variants.add(`0${last10}`);
            variants.add(`880${last10}`);
            variants.add(`+880${last10}`);
            variants.add(last10);
        }
    });
    return [...variants];
};

const collectVariants = (phones) => {
    const set = new Set();
    (phones || []).forEach((p) => {
        getPhoneVariants(p).forEach((v) => set.add(v));
    });
    return [...set];
};

/**
 * Checks if any RegTeacher already exists for the given phone(s) across phone, alternativePhone, or whatsapp.
 */
async function hasSubmittedBiodataForPhones(phones) {
    const variants = collectVariants(phones);
    if (variants.length === 0) return false;

    const exists = await RegTeacher.exists({
        $or: [
            { phone: { $in: variants } },
            { alternativePhone: { $in: variants } },
            { whatsapp: { $in: variants } }
        ]
    });
    return Boolean(exists);
}

/**
 * Updates matching non-confirmed/non-cancelled/non-suspended Leads to 'confirmed'.
 */
async function syncLeadsToConfirmedForPhones(phones) {
    const variants = collectVariants(phones);
    if (variants.length === 0) return { modifiedCount: 0 };

    return Lead.updateMany(
        {
            $or: [
                { phone: { $in: variants } },
                { number: { $in: variants } }
            ],
            status: { $not: /^(confirmed|cancel|cancelled|canceled|suspended)$/i }
        },
        { $set: { status: 'confirmed' } }
    );
}

function normalizeAndValidateLeadPhone(raw) {
    const cleaned = String(raw || '').trim();
    if (!cleaned) {
        return { valid: false, message: 'Phone number is required.' };
    }
    const normalized = cleaned.replace(/\s*\/\s*/g, '/');
    if (!/^[0-9/]+$/.test(normalized)) {
        return { valid: false, message: "Only digits (0-9) and '/' are allowed in phone number (e.g. 017XXXXXXXX)." };
    }
    const parts = normalized.split('/').filter(Boolean);
    if (parts.length === 0) {
        return { valid: false, message: 'Phone number is required.' };
    }
    if (new Set(parts).size !== parts.length) {
        return { valid: false, message: 'Duplicate phone number entered in the same record.' };
    }
    const invalid = parts.find((p) => !/^01\d{9}$/.test(p));
    if (invalid) {
        return { valid: false, message: `Phone number must be 11 digits starting with 01 (e.g. 017XXXXXXXX). Invalid: ${invalid}` };
    }
    return { valid: true, phone: parts.join('/') };
}

module.exports = {
    toLast10Digits,
    extractLast10Set,
    getPhoneVariants,
    collectVariants,
    hasSubmittedBiodataForPhones,
    syncLeadsToConfirmedForPhones,
    normalizeAndValidateLeadPhone
};
