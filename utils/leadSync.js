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
 * Updates matching non-confirmed Leads to 'confirmed' (only 'confirmed' is excluded).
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
            status: { $not: /^confirmed$/i }
        },
        { $set: { status: 'confirmed' } }
    );
}

/**
 * Attaches isBiodataFilledUp, matchedTeacherCode, and matchedTeacherStatus to a list of leads
 * using a single batched RegTeacher query.
 */
async function attachBiodataStatusToLeads(leads) {
    if (!Array.isArray(leads) || leads.length === 0) return leads;

    const phoneList = [];
    leads.forEach((lead) => {
        if (lead.phone) phoneList.push(lead.phone);
        if (lead.number) phoneList.push(lead.number);
    });

    const variants = collectVariants(phoneList);
    if (variants.length === 0) {
        return leads.map((lead) => ({ ...lead, isBiodataFilledUp: false }));
    }

    const matchedTeachers = await RegTeacher.find({
        $or: [
            { phone: { $in: variants } },
            { alternativePhone: { $in: variants } },
            { whatsapp: { $in: variants } }
        ]
    })
        .select('phone alternativePhone whatsapp premiumCode status')
        .lean();

    const phone10ToTeacher = new Map();
    matchedTeachers.forEach((teacher) => {
        const info = {
            premiumCode: teacher.premiumCode || '',
            status: teacher.status || ''
        };
        [teacher.phone, teacher.alternativePhone, teacher.whatsapp].forEach((num) => {
            extractLast10Set(num).forEach((k) => {
                if (!phone10ToTeacher.has(k)) {
                    phone10ToTeacher.set(k, info);
                }
            });
        });
    });

    return leads.map((lead) => {
        let matched = null;
        for (const k of extractLast10Set(lead.phone)) {
            if (phone10ToTeacher.has(k)) {
                matched = phone10ToTeacher.get(k);
                break;
            }
        }
        if (!matched) {
            for (const k of extractLast10Set(lead.number)) {
                if (phone10ToTeacher.has(k)) {
                    matched = phone10ToTeacher.get(k);
                    break;
                }
            }
        }
        return {
            ...lead,
            isBiodataFilledUp: Boolean(matched),
            matchedTeacherCode: matched?.premiumCode || '',
            matchedTeacherStatus: matched?.status || ''
        };
    });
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

async function findDuplicateLeadForPhones(phones, excludeId = null) {
    const variants = collectVariants(phones);
    if (variants.length === 0) return null;

    const baseExclude = excludeId ? { _id: { $ne: excludeId } } : {};
    const exactMatch = await Lead.findOne({
        ...baseExclude,
        $or: [
            { phone: { $in: variants } },
            { number: { $in: variants } }
        ]
    })
        .select('phone status createdBy')
        .lean();

    if (exactMatch) return exactMatch;

    const last10List = [...new Set((phones || []).flatMap((p) => [...extractLast10Set(p)]))];
    if (last10List.length === 0) return null;

    const boundaryOr = last10List.flatMap((k) => {
        const re = new RegExp(`(^|[/,;\\s])(?:\\+?88)?0?${k}([/,;\\s]|$)`);
        return [{ phone: re }, { number: re }];
    });

    return Lead.findOne({
        ...baseExclude,
        $or: boundaryOr
    })
        .select('phone status createdBy')
        .lean();
}

module.exports = {
    toLast10Digits,
    extractLast10Set,
    getPhoneVariants,
    collectVariants,
    hasSubmittedBiodataForPhones,
    syncLeadsToConfirmedForPhones,
    attachBiodataStatusToLeads,
    normalizeAndValidateLeadPhone,
    findDuplicateLeadForPhones
};
