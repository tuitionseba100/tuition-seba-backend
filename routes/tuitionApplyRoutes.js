const express = require('express');
const mongoose = require('mongoose');
const ExcelJS = require('exceljs');
const TuitionApply = require('../models/TuitionApply');
const Payment = require('../models/Payment');
const ServiceCharge = require('../models/ServiceCharge');
const { logStatusChange } = require('../utils/statusLogger');
const { logActivity, getDifferences } = require('../utils/activityLogger');
const router = express.Router();
const moment = require('moment-timezone');
const RegTeacher = require('../models/RegTeacher');
const Phone = require('../models/Phone');
const Tuition = require('../models/Tuition');
const rateLimit = require('express-rate-limit');
const { authMiddleware, superadminOnly } = require('../middleware/auth');


// 60 tuition applications per IP per hour — teachers can apply to many tuitions in one session.
const applyLimiter = rateLimit({
    windowMs: 60 * 60 * 1000,
    max: 60,
    skip: (req) => !!req.headers.authorization,
    standardHeaders: true,
    legacyHeaders: false,
    message: { message: 'Too many applications from this IP. Please try again later.' }
});

function escapeRegex(str) {
    if (typeof str !== 'string') {
        str = String(str ?? '');
    }
    return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function getPhoneVariations(phone) {
    if (!phone) return [];
    const raw = phone.toString().trim();
    const cleanDigits = raw.replace(/\D/g, '');
    const variations = new Set([raw]);
    if (cleanDigits.length >= 10) {
        const last10 = cleanDigits.slice(-10);
        variations.add(last10);
        variations.add(`0${last10}`);
        variations.add(`880${last10}`);
        variations.add(`+880${last10}`);
        variations.add(`++880${last10}`);
    }
    return Array.from(variations);
}

/**
 * Helper to enrich TuitionApply records with Payment due and Service Charge due.
 * Cross-references teacher's identity (premiumCode) and contact numbers (phone, whatsapp, alternativePhone)
 * from RegTeacher, and checks Payment dues and Service Charge pending dues by both premiumCode/teacherCode and phone numbers.
 */
async function enrichAppliesWithDue(applyList, { includeCancelledCount = false } = {}) {
    if (!Array.isArray(applyList) || applyList.length === 0) {
        return [];
    }

    const to10Digits = (num) => {
        if (!num) return '';
        const d = num.toString().replace(/\D/g, '');
        return d.length >= 10 ? d.slice(-10) : '';
    };

    // 1. Gather all direct phones and premiumCodes from the apply list
    const applyPhones = applyList.map(a => a.phone).filter(Boolean);
    const applyCodes = applyList.map(a => a.premiumCode ? a.premiumCode.toString().trim() : '').filter(Boolean);

    const applyPhoneVariations = [...new Set(applyPhones.flatMap(p => getPhoneVariations(p)))];
    const uniqueApplyCodes = [...new Set(applyCodes)];

    // 2. Query RegTeacher to find any linked profiles
    const teacherQuery = [];
    if (applyPhoneVariations.length > 0) {
        teacherQuery.push({ phone: { $in: applyPhoneVariations } });
        teacherQuery.push({ whatsapp: { $in: applyPhoneVariations } });
        teacherQuery.push({ alternativePhone: { $in: applyPhoneVariations } });
    }
    if (uniqueApplyCodes.length > 0) {
        teacherQuery.push({ premiumCode: { $in: uniqueApplyCodes } });
    }

    const regTeachers = teacherQuery.length > 0
        ? await RegTeacher.find({ $or: teacherQuery })
            .select('phone whatsapp alternativePhone premiumCode status isInfoVerified isBanned isSpam isBest isExpress')
            .lean()
        : [];

    // 3. Index regTeachers by premiumCode and 10-digit phones for fast lookup
    const teachersByCode = new Map();
    const teachersByPhone10 = new Map();

    regTeachers.forEach(t => {
        if (t.premiumCode) {
            teachersByCode.set(t.premiumCode.toString().trim(), t);
        }
        const tNumbers = [t.phone, t.whatsapp, t.alternativePhone];
        tNumbers.forEach(num => {
            const last10 = to10Digits(num);
            if (last10) {
                if (!teachersByPhone10.has(last10)) {
                    teachersByPhone10.set(last10, []);
                }
                teachersByPhone10.get(last10).push(t);
            }
        });
    });

    // 4. Map each apply item to its set of 10-digit phone keys AND set of premiumCodes
    const applyPhoneSets = [];
    const applyCodeSets = [];

    applyList.forEach(apply => {
        const phoneSet = new Set();
        const codeSet = new Set();

        const apply10 = to10Digits(apply.phone);
        if (apply10) phoneSet.add(apply10);

        const pCode = apply.premiumCode ? apply.premiumCode.toString().trim() : '';
        if (pCode) codeSet.add(pCode);

        // Linked teacher by premiumCode
        if (pCode && teachersByCode.has(pCode)) {
            const t = teachersByCode.get(pCode);
            [t.phone, t.whatsapp, t.alternativePhone].forEach(num => {
                const k = to10Digits(num);
                if (k) phoneSet.add(k);
            });
            if (t.premiumCode) codeSet.add(t.premiumCode.toString().trim());
        }

        // Linked teachers by apply phone
        if (apply10 && teachersByPhone10.has(apply10)) {
            const matchedTeachers = teachersByPhone10.get(apply10);
            matchedTeachers.forEach(t => {
                [t.phone, t.whatsapp, t.alternativePhone].forEach(num => {
                    const k = to10Digits(num);
                    if (k) phoneSet.add(k);
                });
                if (t.premiumCode) codeSet.add(t.premiumCode.toString().trim());
            });
        }

        applyPhoneSets.push(phoneSet);
        applyCodeSets.push(codeSet);
    });

    // 5. Collect all unique 10-digit keys and premiumCodes to query Payment & ServiceCharge
    const all10DigitKeys = [...new Set(applyPhoneSets.flatMap(s => Array.from(s)))];
    const allPaymentQueryPhones = [...new Set(all10DigitKeys.flatMap(k => getPhoneVariations(k)))];
    const allPaymentQueryCodes = [...new Set(applyCodeSets.flatMap(s => Array.from(s)))];

    const paymentOr = [];
    if (allPaymentQueryPhones.length > 0) {
        paymentOr.push({ tutorNumber: { $in: allPaymentQueryPhones } });
    }
    if (allPaymentQueryCodes.length > 0) {
        paymentOr.push({ premiumCode: { $in: allPaymentQueryCodes } });
    }

    const scOr = [];
    if (allPaymentQueryCodes.length > 0) {
        scOr.push({ teacherCode: { $in: allPaymentQueryCodes } });
    }
    if (allPaymentQueryPhones.length > 0) {
        scOr.push({ personalPhone: { $in: allPaymentQueryPhones } });
        scOr.push({ paymentNumber: { $in: allPaymentQueryPhones } });
    }

    const cancelOr = [];
    if (allPaymentQueryCodes.length > 0) {
        cancelOr.push({ premiumCode: { $in: allPaymentQueryCodes } });
    }
    if (allPaymentQueryPhones.length > 0) {
        cancelOr.push({ phone: { $in: allPaymentQueryPhones } });
    }

    // 6. Query Payment, ServiceCharge, and Cancelled TuitionApply collections
    const [paymentsWithDue, scsWithDue, cancelledApplies] = await Promise.all([
        paymentOr.length > 0
            ? Payment.find({
                duePayment: { $nin: [null, undefined, '', '0'] },
                $or: paymentOr
            }).select('tutorNumber premiumCode duePayment').lean()
            : [],
        scOr.length > 0
            ? ServiceCharge.find({
                status: 'pending',
                amount: { $gt: 0 },
                $or: scOr
            }).select('teacherCode personalPhone paymentNumber amount').lean()
            : [],
        (includeCancelledCount && cancelOr.length > 0)
            ? TuitionApply.find({
                status: { $in: ['cancelled by teacher', 'Cancelled by teacher', 'Cancelled By Teacher'] },
                $or: cancelOr
            }).select('_id phone premiumCode').lean()
            : []
    ]);

    const phoneToCancelledIdsMap = new Map();
    const codeToCancelledIdsMap = new Map();
    cancelledApplies.forEach(cDoc => {
        const docId = cDoc._id.toString();
        const k = to10Digits(cDoc.phone);
        if (k) {
            if (!phoneToCancelledIdsMap.has(k)) phoneToCancelledIdsMap.set(k, new Set());
            phoneToCancelledIdsMap.get(k).add(docId);
        }
        const c = cDoc.premiumCode ? cDoc.premiumCode.toString().trim() : '';
        if (c) {
            if (!codeToCancelledIdsMap.has(c)) codeToCancelledIdsMap.set(c, new Set());
            codeToCancelledIdsMap.get(c).add(docId);
        }
    });

    // 7. Map each payment to its 10-digit tutorNumber and premiumCode
    const phoneToPaymentsMap = new Map();
    const codeToPaymentsMap = new Map();

    paymentsWithDue.forEach(p => {
        const rawDue = (p.duePayment || '').toString().replace(/,/g, '').trim();
        const val = parseFloat(rawDue) || 0;
        if (val > 0) {
            const paymentId = p._id.toString();

            const k = to10Digits(p.tutorNumber);
            if (k) {
                if (!phoneToPaymentsMap.has(k)) {
                    phoneToPaymentsMap.set(k, []);
                }
                phoneToPaymentsMap.get(k).push({ id: paymentId, val });
            }

            if (p.premiumCode) {
                const c = p.premiumCode.toString().trim();
                if (c) {
                    if (!codeToPaymentsMap.has(c)) {
                        codeToPaymentsMap.set(c, []);
                    }
                    codeToPaymentsMap.get(c).push({ id: paymentId, val });
                }
            }
        }
    });

    // Map each Service Charge to its 10-digit phones and teacherCode
    const phoneToScMap = new Map();
    const codeToScMap = new Map();

    scsWithDue.forEach(sc => {
        const val = parseFloat(sc.amount) || 0;
        if (val > 0) {
            const scId = sc._id.toString();

            if (sc.teacherCode) {
                const c = sc.teacherCode.toString().trim();
                if (c) {
                    if (!codeToScMap.has(c)) {
                        codeToScMap.set(c, []);
                    }
                    codeToScMap.get(c).push({ id: scId, val });
                }
            }

            [sc.personalPhone, sc.paymentNumber].forEach(ph => {
                const k = to10Digits(ph);
                if (k) {
                    if (!phoneToScMap.has(k)) {
                        phoneToScMap.set(k, []);
                    }
                    phoneToScMap.get(k).push({ id: scId, val });
                }
            });
        }
    });

    // 8. Calculate dueAmount, dueCount, scDueAmount, and scDueCount per application
    return applyList.map((apply, idx) => {
        const phoneSet = applyPhoneSets[idx];
        const codeSet = applyCodeSets[idx];

        // --- Payment Dues ---
        const matchedPaymentsMap = new Map();
        codeSet.forEach(c => {
            if (codeToPaymentsMap.has(c)) {
                codeToPaymentsMap.get(c).forEach(item => {
                    if (!matchedPaymentsMap.has(item.id)) {
                        matchedPaymentsMap.set(item.id, item.val);
                    }
                });
            }
        });
        phoneSet.forEach(k => {
            if (phoneToPaymentsMap.has(k)) {
                phoneToPaymentsMap.get(k).forEach(item => {
                    if (!matchedPaymentsMap.has(item.id)) {
                        matchedPaymentsMap.set(item.id, item.val);
                    }
                });
            }
        });

        let dueAmount = 0;
        matchedPaymentsMap.forEach(val => {
            dueAmount += val;
        });
        const dueCount = matchedPaymentsMap.size;
        const hasDue = dueAmount > 0;

        // --- Service Charge Dues ---
        const matchedScMap = new Map();
        // Check teacher code first
        codeSet.forEach(c => {
            if (codeToScMap.has(c)) {
                codeToScMap.get(c).forEach(item => {
                    if (!matchedScMap.has(item.id)) {
                        matchedScMap.set(item.id, item.val);
                    }
                });
            }
        });
        // Check phone numbers as well (deduplicating by sc id)
        phoneSet.forEach(k => {
            if (phoneToScMap.has(k)) {
                phoneToScMap.get(k).forEach(item => {
                    if (!matchedScMap.has(item.id)) {
                        matchedScMap.set(item.id, item.val);
                    }
                });
            }
        });

        let scDueAmount = 0;
        matchedScMap.forEach(val => {
            scDueAmount += val;
        });
        const scDueCount = matchedScMap.size;
        const hasScDue = scDueAmount > 0;

        let cancelledCount = 0;
        if (includeCancelledCount) {
            const matchedCancelledIds = new Set();
            codeSet.forEach(c => {
                if (codeToCancelledIdsMap.has(c)) {
                    codeToCancelledIdsMap.get(c).forEach(id => matchedCancelledIds.add(id));
                }
            });
            phoneSet.forEach(k => {
                if (phoneToCancelledIdsMap.has(k)) {
                    phoneToCancelledIdsMap.get(k).forEach(id => matchedCancelledIds.add(id));
                }
            });
            cancelledCount = matchedCancelledIds.size;
        }

        let regTeacherStatus = apply.regTeacherStatus || '';
        let isInfoVerified = null;
        let isBanned = !!apply.isBanned;
        let isSpam = !!apply.isSpam;
        let isBest = !!apply.isBest;
        let isExpress = !!apply.isExpress;

        codeSet.forEach(c => {
            if (teachersByCode.has(c)) {
                const t = teachersByCode.get(c);
                if (!regTeacherStatus && t.status) regTeacherStatus = t.status;
                if (isInfoVerified === null) isInfoVerified = Boolean(t.isInfoVerified);
                else if (t.isInfoVerified) isInfoVerified = true;
                if (t.isBanned) isBanned = true;
                if (t.isSpam) isSpam = true;
                if (t.isBest) isBest = true;
                if (t.isExpress) isExpress = true;
            }
        });

        phoneSet.forEach(k => {
            if (teachersByPhone10.has(k)) {
                const list = teachersByPhone10.get(k);
                list.forEach(t => {
                    if (!regTeacherStatus && t.status) regTeacherStatus = t.status;
                    if (isInfoVerified === null) isInfoVerified = Boolean(t.isInfoVerified);
                    else if (t.isInfoVerified) isInfoVerified = true;
                    if (t.isBanned) isBanned = true;
                    if (t.isSpam) isSpam = true;
                    if (t.isBest) isBest = true;
                    if (t.isExpress) isExpress = true;
                });
            }
        });

        return {
            ...apply,
            regTeacherStatus,
            isInfoVerified,
            isBanned,
            isSpam,
            isBest,
            isExpress,
            hasDue,
            dueAmount,
            dueCount,
            hasScDue,
            scDueAmount,
            scDueCount,
            ...(includeCancelledCount ? { cancelledCount } : {})
        };
    });
}

router.get('/alert-today', authMiddleware, async (req, res) => {
    try {
        const endOfBDToday = moment.tz("Asia/Dhaka").endOf('day').toDate();

        const filter = {
            status: new RegExp('^cancelled by teacher$', 'i'),
            isFollowUpDone: { $ne: true },
            followUpDate: { $lte: endOfBDToday }
        };

        const records = await TuitionApply.find(filter)
            .sort({ followUpDate: 1 })
            .lean();

        const enrichedRecords = await enrichAppliesWithDue(records, { includeCancelledCount: true });

        res.json(enrichedRecords);
    } catch (err) {
        res.status(500).json({ message: err.message });
    }
});

router.get('/getTableData', authMiddleware, async (req, res) => {
    const page = parseInt(req.query.page) || 1;
    const limit = 50;
    const { tuitionCode = '', premiumCode = '', phone = '', status, isFollowUpDone, cancelCategory, dueToday } = req.query;

    const filter = {};

    if (dueToday === 'true' || dueToday === true) {
        const endOfBDToday = moment.tz("Asia/Dhaka").endOf('day').toDate();
        filter.followUpDate = { $lte: endOfBDToday };
        filter.isFollowUpDone = { $ne: true };
    }

    if (tuitionCode) {
        filter.tuitionCode = new RegExp(escapeRegex(tuitionCode), 'i');
    }

    if (premiumCode) {
        filter.premiumCode = new RegExp(escapeRegex(premiumCode), 'i');
    }

    if (phone) {
        filter.phone = new RegExp(escapeRegex(phone), 'i');
    }

    if (status) {
        filter.status = new RegExp(`^${escapeRegex(status)}$`, 'i');
    }

    if (isFollowUpDone !== undefined && isFollowUpDone !== '') {
        const isDone = isFollowUpDone === 'true' || isFollowUpDone === true;
        if (isDone) {
            filter.isFollowUpDone = true;
        } else {
            filter.isFollowUpDone = { $ne: true };
            if (!filter.followUpDate) {
                filter.followUpDate = { $ne: null };
            }
        }
    }

    if (cancelCategory) {
        filter.cancelCategory = new RegExp(`^${escapeRegex(cancelCategory)}$`, 'i');
    }

    try {
        const [total, applyList] = await Promise.all([
            TuitionApply.countDocuments(filter),
            TuitionApply.find(filter)
                .sort({ appliedAt: -1 })
                .skip((page - 1) * limit)
                .limit(limit)
                .lean()
        ]);

        const tuitionCodes = [...new Set(applyList.map(a => a.tuitionCode).filter(Boolean))];

        const isCancelledQuery = String(status || '').trim().toLowerCase() === 'cancelled by teacher';
        const [enrichedApplies, tuitions] = await Promise.all([
            enrichAppliesWithDue(applyList, { includeCancelledCount: isCancelledQuery }),
            tuitionCodes.length > 0
                ? Tuition.find({ tuitionCode: { $in: tuitionCodes } })
                    .select('tuitionCode status')
                    .lean()
                : []
        ]);

        const tuitionStatusMap = new Map();
        tuitions.forEach(t => {
            if (t.tuitionCode) {
                tuitionStatusMap.set(t.tuitionCode.toString(), t.status);
            }
        });

        const data = enrichedApplies.map(apply => ({
            ...apply,
            tuitionStatus: apply.tuitionCode ? (tuitionStatusMap.get(apply.tuitionCode.toString()) || '') : ''
        }));

        res.json({
            data,
            currentPage: page,
            totalPages: Math.ceil(total / limit),
            totalRecords: total
        });
    } catch (err) {
        res.status(500).json({ message: err.message });
    }
});

router.get('/cancelled-history', authMiddleware, async (req, res) => {
    try {
        const cleanCode = String(req.query.premiumCode || '').trim();
        const cleanPhone = String(req.query.phone || '').trim();

        if (!cleanCode && !cleanPhone) {
            return res.json({ data: [] });
        }

        const phoneSet = new Set();
        const codeSet = new Set();
        if (cleanCode) codeSet.add(cleanCode);

        const to10Digits = (num) => {
            if (!num) return '';
            const d = num.toString().replace(/\D/g, '');
            return d.length >= 10 ? d.slice(-10) : '';
        };

        const p10 = to10Digits(cleanPhone);
        if (p10) phoneSet.add(p10);

        const teacherOr = [];
        if (cleanCode) teacherOr.push({ premiumCode: cleanCode });
        if (cleanPhone) {
            const vars = getPhoneVariations(cleanPhone);
            if (vars.length > 0) {
                teacherOr.push({ phone: { $in: vars } });
                teacherOr.push({ whatsapp: { $in: vars } });
                teacherOr.push({ alternativePhone: { $in: vars } });
            }
        }

        if (teacherOr.length > 0) {
            const teachers = await RegTeacher.find({ $or: teacherOr })
                .select('premiumCode phone whatsapp alternativePhone')
                .lean();
            teachers.forEach(t => {
                if (t.premiumCode) codeSet.add(String(t.premiumCode).trim());
                [t.phone, t.whatsapp, t.alternativePhone].forEach(num => {
                    const k = to10Digits(num);
                    if (k) phoneSet.add(k);
                });
            });
        }

        const cancelOr = [];
        if (codeSet.size > 0) {
            cancelOr.push({ premiumCode: { $in: Array.from(codeSet) } });
        }
        if (phoneSet.size > 0) {
            const phoneVars = [...new Set(Array.from(phoneSet).flatMap(k => getPhoneVariations(k)))];
            if (phoneVars.length > 0) {
                cancelOr.push({ phone: { $in: phoneVars } });
            }
        }

        if (cancelOr.length === 0) {
            return res.json({ data: [] });
        }

        const records = await TuitionApply.find({
            status: { $in: ['cancelled by teacher', 'Cancelled by teacher', 'Cancelled By Teacher'] },
            $or: cancelOr
        })
            .sort({ cancelledAt: -1, appliedAt: -1 })
            .lean();

        const tuitionCodes = [...new Set(records.map(r => r.tuitionCode).filter(Boolean))];
        const tuitions = tuitionCodes.length > 0
            ? await Tuition.find({ tuitionCode: { $in: tuitionCodes } }).select('tuitionCode status').lean()
            : [];
        const tuitionStatusMap = new Map();
        tuitions.forEach(t => {
            if (t.tuitionCode) tuitionStatusMap.set(String(t.tuitionCode), t.status);
        });

        const data = records.map(r => ({
            ...r,
            tuitionStatus: r.tuitionCode ? (tuitionStatusMap.get(String(r.tuitionCode)) || '') : ''
        }));

        res.json({ data });
    } catch (err) {
        res.status(500).json({ message: err.message });
    }
});

router.get('/summary', authMiddleware, async (req, res) => {
    const { tuitionCode = '', premiumCode = '', phone = '', status } = req.query;

    const filter = {};

    if (tuitionCode) {
        filter.tuitionCode = new RegExp(escapeRegex(tuitionCode), 'i');
    }

    if (premiumCode) {
        filter.premiumCode = new RegExp(escapeRegex(premiumCode), 'i');
    }

    if (phone) {
        filter.phone = new RegExp(escapeRegex(phone), 'i');
    }

    if (status) {
        filter.status = new RegExp(`^${escapeRegex(status)}$`, 'i');
    }

    try {
        const countsAggregation = await TuitionApply.aggregate([
            { $match: filter },
            {
                $group: {
                    _id: '$status',
                    count: { $sum: 1 }
                }
            }
        ]);

        const counts = {
            pending: 0,
            calledInterested: 0,
            calledNoResponse: 0,
            selected: 0,
            shortlisted: 0,
            requestedForPayment: 0
        };

        let total = 0;
        countsAggregation.forEach(item => {
            total += item.count || 0;
            const stat = item._id?.toLowerCase();
            if (stat === 'pending') counts.pending = item.count;
            else if (stat === 'called (interested)') counts.calledInterested = item.count;
            else if (stat === 'called (no response)') counts.calledNoResponse = item.count;
            else if (stat === 'selected') counts.selected = item.count;
            else if (stat === 'shortlisted') counts.shortlisted = item.count;
            else if (stat === 'requested for payment') counts.requestedForPayment = item.count;
        });

        res.json({
            ...counts,
            total
        });
    } catch (err) {
        console.error(err);
        res.status(500).json({ message: err.message });
    }
});

/*
router.post('/add', async (req, res) => {
    const {
        premiumCode,
        tuitionCode,
        tuitionId,
        name,
        phone,
        institute,
        department,
        address,
        status,
        comment,
        commentForTeacher,
    } = req.body;

    try {
        const regTeacherExists = await RegTeacher.findOne({ premiumCode, phone }).lean();

        if (!regTeacherExists) {
            return res.status(404).json({ message: "No registered teacher found with provided premiumCode and phone" });
        }

        const localTime = moment().utcOffset(6 * 60).format("YYYY-MM-DD HH:mm:ss");

        const newApply = new TuitionApply({
            premiumCode,
            tuitionCode,
            tuitionId,
            name,
            phone,
            institute,
            department,
            address,
            comment,
            commentForTeacher,
            appliedAt: localTime,
            status: status || 'pending'
        });

        await newApply.save();
        res.status(201).json(newApply);
    } catch (err) {
        res.status(500).json({ message: err.message });
    }
});
*/

const normalizePhone = (num) => {
    if (!num) return '';
    let digits = num.replace(/\D/g, '');
    if (digits.startsWith('880')) digits = digits.slice(3);
    while (digits.startsWith('0')) digits = digits.slice(1);
    return digits;
};

function normalizePhoneForSave(phone) {
    let digits = phone.replace(/\D/g, '');

    if (digits.startsWith('880')) {
        digits = digits.slice(3);
    } else if (digits.startsWith('0')) {
        // do nothing
    } else if (digits.startsWith('8')) {
        digits = '0' + digits;
    }

    if (digits.length === 10 && !digits.startsWith('0')) {
        digits = '0' + digits;
    }

    return digits;
}

const PHONE_FLAGS_CACHE_TTL_MS = 30 * 1000;
let phoneFlagsCache = { ts: 0, map: new Map() };
let phoneFlagsInflight = null;

async function getPhoneFlagsForNumber(normalizedInputPhone) {
    if (!normalizedInputPhone) {
        return { isSpam: false, isBest: false, isExpress: false, isBanned: false };
    }

    const now = Date.now();
    if (now - phoneFlagsCache.ts >= PHONE_FLAGS_CACHE_TTL_MS || phoneFlagsCache.map.size === 0) {
        if (!phoneFlagsInflight) {
            phoneFlagsInflight = Phone.find({ isActive: true })
                .select('phone isBanned isSpam isExpress isBest')
                .lean()
                .then((phoneList) => {
                    const nextMap = new Map();
                    for (const entry of phoneList) {
                        const flags = {
                            isBanned: !!entry.isBanned,
                            isSpam: !!entry.isSpam,
                            isExpress: !entry.isSpam && !!entry.isExpress,
                            isBest: !entry.isSpam && !entry.isExpress && !!entry.isBest,
                        };
                        const entryPhones = (entry.phone || '').split('/').map(p => normalizePhone(p));
                        for (const ep of entryPhones) {
                            if (ep && !nextMap.has(ep)) {
                                nextMap.set(ep, flags);
                            }
                        }
                    }
                    phoneFlagsCache = { ts: Date.now(), map: nextMap };
                    return nextMap;
                })
                .finally(() => {
                    phoneFlagsInflight = null;
                });
        }
        await phoneFlagsInflight;
    }

    return phoneFlagsCache.map.get(normalizedInputPhone) || {
        isSpam: false,
        isBest: false,
        isExpress: false,
        isBanned: false,
    };
}

router.post('/add', async (req, res) => {
    const {
        premiumCode,
        tuitionCode,
        tuitionId,
        name,
        phone,
        institute,
        department,
        academicYear,
        address,
        status,
        comment,
        commentForTeacher,
        agentComment,
        regTeacherStatus,
        followUpDate,
        followUpComment,
        cancelCategory,
    } = req.body;

    try {
        const normalizedInputPhone = normalizePhone(phone);
        const normalizedInputPhoneForSave = normalizePhoneForSave(phone);
        const localTime = moment().utcOffset(6 * 60).format("YYYY-MM-DD HH:mm:ss");

        const [phoneFlags, existingApply, tuition, regTeacherDoc] = await Promise.all([
            getPhoneFlagsForNumber(normalizedInputPhone),
            TuitionApply.findOne({
                tuitionId,
                $or: [{ phone: normalizedInputPhoneForSave }, { premiumCode: premiumCode }]
            }).select('_id').lean(),
            Tuition.findById(tuitionId).select('status').lean().catch((tErr) => {
                console.error('Error fetching tuition for auto feedback:', tErr);
                return null;
            }),
            (premiumCode && (!regTeacherStatus || !req.body.uniCode))
                ? RegTeacher.findOne({ premiumCode: String(premiumCode).trim() }).select('status uniCode').lean()
                : Promise.resolve(null),
        ]);

        if (existingApply) {
            return res.status(400).json({
                message: 'আপনি এই টিউশনটিতে ইতিমধ্যে আবেদন করেছেন। অনুগ্রহ করে অন্য টিউশনগুলো দেখুন।'
            });
        }

        const { isSpam, isBest, isExpress, isBanned } = phoneFlags;

        // Fetch tuition status for automated feedback
        let autoStatus = status || 'pending';
        let autoCommentForTeacher = commentForTeacher;

        if (tuition) {
            const normalizedTuitionStatus = tuition.status?.toLowerCase();

            if (normalizedTuitionStatus === 'confirm' || normalizedTuitionStatus === 'cancel' || normalizedTuitionStatus === 'suspended') {
                autoStatus = 'cancelled';
                if (normalizedTuitionStatus === 'cancel') {
                    autoCommentForTeacher = 'টিউশনটি ক্যান্সেল করা হয়েছে, আমাদের এভেইলবল অন্য টিউশনগুলোতে এপ্লাই করুন।';
                } else if (normalizedTuitionStatus === 'confirm') {
                    autoCommentForTeacher = 'আলহামদুলিল্লাহ, আমাদের একজন টিচার কনফার্ম হয়েছে। আমাদের এভেইলেবল টিউশনগুলো এপ্লাই করুন।';
                } else { // suspended
                    autoCommentForTeacher = 'টিউশনটি সাসপেন্ড করা হয়েছে, আমাদের এভেইলবল অন্য টিউশনগুলোতে এপ্লাই করুন।';
                }
            } else if (['demo class running', '1st demo class', '2nd demo class', 'given number', 'guardian meet'].includes(normalizedTuitionStatus)) {
                autoStatus = 'shortlisted';
                if (normalizedTuitionStatus === 'given number') {
                    autoCommentForTeacher = 'টিউশনটির নাম্বার আমাদের একজন টিচারকে দেয়া হয়েছে। কোনো কারণে ওনার ক্যান্সেল হলে আমরা যোগাযোগ করবো আপনার সাথে। অন্য টিউশনগুলো এপ্লাই করুন।';
                } else if (['demo class running', '1st demo class', '2nd demo class'].includes(normalizedTuitionStatus)) {
                    autoCommentForTeacher = 'আমাদের একজন টিচার ডেমো ক্লাস নিচ্ছে। কোনো কারণে ওনার ক্যান্সেল হলে আমরা যোগাযোগ করবো আপনার সাথে। অন্য টিউশনগুলো এপ্লাই করুন।';
                } else { // guardian meet
                    autoCommentForTeacher = 'আমাদের একজন টিচার দেখা করতে যাবেন। কোনো কারণে ওনার ক্যান্সেল হলে আমরা যোগাযোগ করবো আপনার সাথে। অন্য টিউশনগুলো এপ্লাই করুন।';
                }
            } else {
                autoStatus = 'pending';
                autoCommentForTeacher = 'টিউশনটি এভেইলেবল আছে। আপনার সিভি অভিভাবক এর কাছে পাঠানো হবে। অভিভাবক আপনার সিভি পছন্দ করলে আমরা দ্রুত সময়ের মধ্যে যোগাযোগ করবো। আমাদের অন্যান্য এভেইলেবল টিউশনগুলো দেখুন পছন্দ হলে এপ্লাই করুন।';
            }
        }

        const finalRegTeacherStatus = regTeacherStatus || (regTeacherDoc ? regTeacherDoc.status : '');
        if (String(finalRegTeacherStatus || '').trim().toLowerCase() === 'suspended') {
            return res.status(403).json({ message: 'Please contact to office' });
        }

        let finalFollowUpDate = followUpDate || null;
        let finalFollowUpComment = followUpComment || '';
        let finalCancelledAt = null;
        if (autoStatus === 'cancelled by teacher' || (status && status.toLowerCase() === 'cancelled by teacher')) {
            if (!finalFollowUpDate) {
                finalFollowUpDate = moment().tz("Asia/Dhaka").add(1, 'day').startOf('day').toDate();
            }
            finalFollowUpComment = finalFollowUpComment || '';
            finalCancelledAt = new Date();
        }

        const newApply = new TuitionApply({
            premiumCode,
            tuitionCode,
            tuitionId,
            name,
            phone: normalizedInputPhoneForSave,
            institute,
            department,
            academicYear,
            address,
            comment,
            commentForTeacher: autoCommentForTeacher,
            appliedAt: localTime,
            cancelledAt: finalCancelledAt,
            status: autoStatus,
            isBanned,
            isSpam,
            isBest,
            isExpress,
            agentComment,
            isAppApply: true,
            regTeacherStatus: finalRegTeacherStatus || '',
            uniCode: req.body.uniCode ? String(req.body.uniCode).trim() : (regTeacherDoc?.uniCode ? String(regTeacherDoc.uniCode).trim() : ''),
            followUpDate: finalFollowUpDate,
            followUpComment: finalFollowUpComment,
            isFollowUpDone: req.body.isFollowUpDone || false,
            followUpTakenBy: req.body.followUpTakenBy || '',
            cancelCategory: cancelCategory || ''
        });

        await newApply.save();
        const adminActor =
            req.headers['x-user-name'] ||
            req.user?.username ||
            req.user?.name ||
            (req.body.createdBy && String(req.body.createdBy).trim().toLowerCase() !== 'teacher' ? req.body.createdBy : null);
        if (adminActor) {
            await logActivity(
                req,
                'Create',
                'TuitionApply',
                newApply._id,
                { after: newApply.toObject(), importantFields: { tuitionCode: newApply.tuitionCode, premiumCode: newApply.premiumCode, phone: newApply.phone } },
                adminActor
            );
        }
        res.status(201).json(newApply);
    } catch (err) {
        res.status(500).json({ message: err.message });
    }
});

router.post('/add-web', applyLimiter, async (req, res) => {
    const {
        premiumCode,
        tuitionCode,
        tuitionId,
        name,
        phone,
        institute,
        department,
        academicYear,
        address,
        status,
        comment,
        commentForTeacher,
        agentComment,
        regTeacherStatus,
    } = req.body;

    try {
        const normalizedInputPhone = normalizePhone(phone);
        const normalizedInputPhoneForSave = normalizePhoneForSave(phone);
        const localTime = moment().utcOffset(6 * 60).format("YYYY-MM-DD HH:mm:ss");

        const [phoneFlags, existingApply, tuition, regTeacherDoc] = await Promise.all([
            getPhoneFlagsForNumber(normalizedInputPhone),
            TuitionApply.findOne({
                tuitionId,
                $or: [{ phone: normalizedInputPhoneForSave }, { premiumCode: premiumCode }]
            }).select('_id').lean(),
            Tuition.findById(tuitionId).select('status').lean().catch((tErr) => {
                console.error('Error fetching tuition for auto feedback:', tErr);
                return null;
            }),
            (premiumCode && (!regTeacherStatus || !req.body.uniCode))
                ? RegTeacher.findOne({ premiumCode: String(premiumCode).trim() }).select('status uniCode').lean()
                : Promise.resolve(null),
        ]);

        if (existingApply) {
            return res.status(400).json({
                message: 'আপনি এই টিউশনটিতে ইতিমধ্যে আবেদন করেছেন। অনুগ্রহ করে অন্য টিউশনগুলো দেখুন।'
            });
        }

        const { isSpam, isBest, isExpress, isBanned } = phoneFlags;

        // Fetch tuition status for automated feedback
        let autoStatus = status || 'pending';
        let autoCommentForTeacher = commentForTeacher;

        if (tuition) {
            const normalizedTuitionStatus = tuition.status?.toLowerCase();

            if (normalizedTuitionStatus === 'confirm' || normalizedTuitionStatus === 'cancel' || normalizedTuitionStatus === 'suspended') {
                autoStatus = 'cancelled';
                if (normalizedTuitionStatus === 'cancel') {
                    autoCommentForTeacher = 'টিউশনটি ক্যান্সেল করা হয়েছে, আমাদের এভেইলবল অন্য টিউশনগুলোতে এপ্লাই করুন।';
                } else if (normalizedTuitionStatus === 'confirm') {
                    autoCommentForTeacher = 'আলহামদুলিল্লাহ, আমাদের একজন টিচার কনফার্ম হয়েছে। আমাদের এভেইলেবল টিউশনগুলো এপ্লাই করুন।';
                } else { // suspended
                    autoCommentForTeacher = 'টিউশনটি সাসপেন্ড করা হয়েছে, আমাদের এভেইলবল অন্য টিউশনগুলোতে এপ্লাই করুন।';
                }
            } else if (['demo class running', '1st demo class', '2nd demo class', 'given number', 'guardian meet'].includes(normalizedTuitionStatus)) {
                autoStatus = 'shortlisted';
                if (normalizedTuitionStatus === 'given number') {
                    autoCommentForTeacher = 'টিউশনটির নাম্বার আমাদের একজন টিচারকে দেয়া হয়েছে। কোনো কারণে ওনার ক্যান্সেল হলে আমরা যোগাযোগ করবো আপনার সাথে। অন্য টিউশনগুলো এপ্লাই করুন।';
                } else if (['demo class running', '1st demo class', '2nd demo class'].includes(normalizedTuitionStatus)) {
                    autoCommentForTeacher = 'আমাদের একজন টিচার ডেমো ক্লাস নিচ্ছে। কোনো কারণে ওনার ক্যান্সেল হলে আমরা যোগাযোগ করবো আপনার সাথে। অন্য টিউশনগুলো এপ্লাই করুন।';
                } else { // guardian meet
                    autoCommentForTeacher = 'আমাদের একজন টিচার দেখা করতে যাবেন। কোনো কারণে ওনার ক্যান্সেল হলে আমরা যোগাযোগ করবো আপনার সাথে। অন্য টিউশনগুলো এপ্লাই করুন।';
                }
            } else {
                autoStatus = 'pending';
                autoCommentForTeacher = 'টিউশনটি এভেইলেবল আছে। আপনার সিভি অভিভাবক এর কাছে পাঠানো হবে। অভিভাবক আপনার সিভি পছন্দ করলে আমরা দ্রুত সময়ের মধ্যে যোগাযোগ করবো। আমাদের অন্যান্য এভেইলেবল টিউশনগুলো দেখুন পছন্দ হলে এপ্লাই করুন।';
            }
        }

        if (status && status.toLowerCase() === 'cv sent') {
            autoStatus = 'CV Sent';
            autoCommentForTeacher = 'আপনার সিভি অভিভাবক এর কাছে পাঠানো হয়েছে। অভিভাবক সিভি পছন্দ করলে আমরা দ্রুত সময়ের মধ্যে যোগাযোগ করবো। আমাদের অন্যান্য এভেইলেবল টিউশনগুলো দেখুন পছন্দ হলে এপ্লাই করুন।';
        } else if (status && status.toLowerCase() === 'cv sent - liked') {
            autoStatus = 'CV Sent - Liked';
            autoCommentForTeacher = 'অভিভাবক আপনার সিভি পছন্দ করেছেন, দ্রুত যোগাযোগ করুন Whatsapp +8801577665717';
        } else if (status && ['cancelled by guardian', 'cancel by guardian', 'cancel by gaurdian', 'cancelled by gaurdian'].includes(status.toLowerCase())) {
            autoCommentForTeacher = 'দুঃখিত, অভিভাবক আপনার সিভি পছন্দ করেনি। আমাদের অন্য এভেইলেবল টিউশনগুলোতে এপ্লাই করুন।';
        } else if (status && ['cancelled by teacher', 'cancel by teacher'].includes(status.toLowerCase())) {
            autoCommentForTeacher = 'আপনি এই টিউশনটি নিতে পারবেন না বলে জানিয়েছেন। ভবিষ্যতে কোনো টিউশনে আবেদন করার আগে বেতন, সময়, লোকেশনসহ অন্যান্য বিষয় ভালোভাবে যাচাই করে নিশ্চিত হয়ে আবেদন করার অনুরোধ রইল। কোনো বিষয়ে পরিবর্তন বা আলোচনা প্রয়োজন হলে অনুগ্রহ করে কমেন্টস-এ উল্লেখ করবেন। অভিভাবক আপনার সিভি পছন্দ করার পর যেন আপনার পক্ষ থেকে টিউশনটি বাতিল করার প্রয়োজন না হয়, সেদিকে বিশেষভাবে খেয়াল রাখবেন। আপনার সহযোগিতা কামনা করছি। ধন্যবাদ।';
        }

        const finalRegTeacherStatus = regTeacherStatus || (regTeacherDoc ? regTeacherDoc.status : '');
        if (String(finalRegTeacherStatus || '').trim().toLowerCase() === 'suspended') {
            return res.status(403).json({ message: 'Please contact to office' });
        }

        const newApply = new TuitionApply({
            premiumCode,
            tuitionCode,
            tuitionId,
            name,
            phone: normalizedInputPhoneForSave,
            institute,
            department,
            academicYear,
            address,
            comment,
            commentForTeacher: autoCommentForTeacher,
            appliedAt: localTime,
            status: autoStatus,
            isBanned,
            isSpam,
            isBest,
            isExpress,
            agentComment,
            isAppApply: false,
            regTeacherStatus: finalRegTeacherStatus || '',
            uniCode: req.body.uniCode ? String(req.body.uniCode).trim() : (regTeacherDoc?.uniCode ? String(regTeacherDoc.uniCode).trim() : '')
        });

        await newApply.save();
        const adminActor =
            req.headers['x-user-name'] ||
            req.user?.username ||
            req.user?.name ||
            (req.body.createdBy && String(req.body.createdBy).trim().toLowerCase() !== 'teacher' ? req.body.createdBy : null);
        if (adminActor) {
            await logActivity(
                req,
                'Create',
                'TuitionApply',
                newApply._id,
                { after: newApply.toObject(), importantFields: { tuitionCode: newApply.tuitionCode, premiumCode: newApply.premiumCode, phone: newApply.phone } },
                adminActor
            );
        }
        res.status(201).json(newApply);
    } catch (err) {
        res.status(500).json({ message: err.message });
    }
});

router.get('/appliedListByTuitionId', async (req, res) => {
    const { tuitionId } = req.query;

    if (!tuitionId) {
        return res.status(400).json({ message: 'tuitionId query parameter is required' });
    }
    try {
        const appliedList = await TuitionApply.find(
            { tuitionId },
            'premiumCode uniCode name phone academicYear institute department address appliedAt cancelledAt status isBanned isSpam isBest isExpress isAppApply isCvSent comment updatedBy agentComment commentForTeacher regTeacherStatus followUpDate followUpComment isFollowUpDone followUpTakenBy cancelCategory'
        ).sort({ appliedAt: -1 }).lean();

        const data = await enrichAppliesWithDue(appliedList);
        res.json(data);
    } catch (err) {
        res.status(500).json({ message: err.message });
    }
});

router.get('/getTuitionStatuses', async (req, res) => {
    try {
        const summary = await TuitionApply.find({}, 'tuitionCode appliedAt status commentForTeacher phone')
            .sort({ appliedAt: -1 })
            .limit(500)
            .lean(); // Limit added to prevent OOM
        res.json(summary);
    } catch (err) {
        res.status(500).json({ message: err.message });
    }
});

router.get('/getTuitionStatusesByPhone', async (req, res) => {
    try {
        const phone = req.query.phone;
        if (!phone) {
            return res.status(400).json({ message: 'Phone number is required' });
        }

        const normalizedPhone = normalizePhoneForSave(phone);

        // Filter for latest 2 months (60 days)
        const twoMonthsAgo = new Date();
        twoMonthsAgo.setDate(twoMonthsAgo.getDate() - 60);

        const matchedTuitions = await TuitionApply.find(
            {
                phone: normalizedPhone,
                appliedAt: { $gte: twoMonthsAgo }
            },
            '_id tuitionCode appliedAt status comment commentForTeacher phone'
        ).sort({ appliedAt: 1 }).lean();

        if (matchedTuitions.length === 0) {
            return res.status(404).json({ message: 'গত ২ মাসে এই নম্বরে কোনো আবেদন পাওয়া যায়নি' });
        }

        const enhancedTuitions = await Promise.all(matchedTuitions.map(async (apply) => {
            const allApplies = await TuitionApply.find({ tuitionCode: apply.tuitionCode }, '_id phone')
                .sort({ _id: 1 })
                .lean();

            const tuition = await Tuition.findOne({ tuitionCode: apply.tuitionCode }, 'guardianDemandForPublic status tuitionCancelReasonPublic').lean();

            const serialNumber = allApplies.findIndex(a => a._id.toString() === apply._id.toString()) + 1;
            return {
                ...apply,
                serialNumber: serialNumber > 0 ? serialNumber : 1,
                totalApplies: allApplies.length,
                guardianDemandForPublic: tuition ? (tuition.guardianDemandForPublic || '') : '',
                tuitionStatus: tuition ? (tuition.status || '') : '',
                tuitionCancelReasonPublic: tuition ? (tuition.tuitionCancelReasonPublic || '') : ''
            };
        }));

        res.json(enhancedTuitions);
    } catch (err) {
        res.status(500).json({ message: err.message });
    }
});

//get by code
router.get('/byPremiumCode', async (req, res) => {
    try {
        const { premiumCode } = req.query;

        if (!premiumCode) {
            return res.status(400).json({ message: 'Premium code is required' });
        }

        const tuitionApplies = await TuitionApply.find(
            { premiumCode },
            'premiumCode tuitionCode name phone status appliedAt comment commentForTeacher agentComment isAppApply isBanned isSpam isBest isExpress regTeacherStatus isCvSent'
        ).sort({ appliedAt: -1 }).lean();

        if (tuitionApplies.length === 0) {
            return res.status(404).json({ message: 'No applications found for this premium code' });
        }

        const tuitionCodes = [...new Set(tuitionApplies.map(a => a.tuitionCode ? String(a.tuitionCode).trim() : '').filter(Boolean))];
        const [enrichedData, tuitions] = await Promise.all([
            enrichAppliesWithDue(tuitionApplies),
            tuitionCodes.length > 0
                ? Tuition.find({ tuitionCode: { $in: tuitionCodes } }).select('tuitionCode status').lean()
                : Promise.resolve([])
        ]);

        const tuitionStatusMap = new Map();
        tuitions.forEach(t => {
            if (t.tuitionCode) tuitionStatusMap.set(String(t.tuitionCode).trim(), t.status || '');
        });

        const data = enrichedData.map(item => ({
            ...item,
            tuitionStatus: item.tuitionCode ? (tuitionStatusMap.get(String(item.tuitionCode).trim()) || '') : ''
        }));
        res.json(data);
    } catch (err) {
        console.error('Error fetching tuition applies by premium code:', err);
        res.status(500).json({ message: err.message });
    }
});

router.put('/toggle-cv-sent/:id', authMiddleware, async (req, res) => {
    try {
        const apply = await TuitionApply.findById(req.params.id);
        if (!apply) {
            return res.status(404).json({ message: 'Tuition application record not found' });
        }

        const oldIsCvSent = apply.isCvSent;
        if (typeof req.body.isCvSent === 'boolean') {
            apply.isCvSent = req.body.isCvSent;
        } else {
            apply.isCvSent = !apply.isCvSent;
        }

        await apply.save();
        await logActivity(
            req,
            'Edit',
            'TuitionApply',
            apply._id,
            {
                before: { isCvSent: oldIsCvSent },
                after: { isCvSent: apply.isCvSent },
                importantFields: { tuitionCode: apply.tuitionCode, premiumCode: apply.premiumCode }
            },
            req.headers['x-user-name'] || req.user?.username || req.user?.name || null
        );
        res.json({ success: true, isCvSent: apply.isCvSent, record: apply });
    } catch (err) {
        console.error('Error toggling isCvSent:', err);
        res.status(500).json({ message: err.message });
    }
});


router.put('/edit/:id', authMiddleware, async (req, res) => {
    try {
        const oldApply = await TuitionApply.findById(req.params.id);
        if (!oldApply) {
            return res.status(404).json({ message: 'Record not found' });
        }

        let updatePayload = { ...req.body };
        if (updatePayload.followUpDate === '') {
            updatePayload.followUpDate = null;
        }
        if (req.body.premiumCode !== undefined) {
            const nextPrem = String(req.body.premiumCode || '').trim();
            const prevPrem = String(oldApply.premiumCode || '').trim();
            if (nextPrem !== prevPrem) {
                if (nextPrem) {
                    const matchedTeacher = await RegTeacher.findOne({ premiumCode: nextPrem }).select('uniCode').lean();
                    updatePayload.uniCode = matchedTeacher?.uniCode ? String(matchedTeacher.uniCode).trim() : '';
                } else {
                    updatePayload.uniCode = '';
                }
            }
        }

        if (req.body.status && req.body.status.toLowerCase() === 'cancelled by teacher') {
            if (!updatePayload.followUpDate) {
                updatePayload.followUpDate = moment().tz("Asia/Dhaka").add(1, 'day').startOf('day').toDate();
            }
            if (updatePayload.followUpComment === undefined) {
                updatePayload.followUpComment = '';
            }
            if (oldApply.status !== req.body.status || !oldApply.cancelledAt) {
                updatePayload.cancelledAt = new Date();
            }
        }

        if (req.body.phone && normalizePhone(req.body.phone) !== normalizePhone(oldApply.phone || '')) {
            const normalizedInputPhone = normalizePhone(req.body.phone);
            const { isBanned, isSpam, isBest, isExpress } = await getPhoneFlagsForNumber(normalizedInputPhone);

            updatePayload.isBanned = isBanned;
            updatePayload.isSpam = isSpam;
            updatePayload.isBest = isBest;
            updatePayload.isExpress = isExpress;
        }

        // Auto-update commentForTeacher when status is updated
        if (req.body.status && req.body.status.toLowerCase() === 'cv sent') {
            updatePayload.commentForTeacher = 'আপনার সিভি অভিভাবক এর কাছে পাঠানো হয়েছে। অভিভাবক সিভি পছন্দ করলে আমরা দ্রুত সময়ের মধ্যে যোগাযোগ করবো। আমাদের অন্যান্য এভেইলেবল টিউশনগুলো দেখুন পছন্দ হলে এপ্লাই করুন।';
        } else if (req.body.status && req.body.status.toLowerCase() === 'cv sent - liked') {
            updatePayload.commentForTeacher = 'অভিভাবক আপনার সিভি পছন্দ করেছেন, দ্রুত যোগাযোগ করুন Whatsapp +8801577665717';
        } else if (req.body.status && ['cancelled by guardian', 'cancel by guardian', 'cancel by gaurdian', 'cancelled by gaurdian'].includes(req.body.status.toLowerCase())) {
            updatePayload.commentForTeacher = 'দুঃখিত, অভিভাবক আপনার সিভি পছন্দ করেনি। আমাদের অন্য এভেইলেবল টিউশনগুলোতে এপ্লাই করুন।';
        } else if (req.body.status && ['cancelled by teacher', 'cancel by teacher'].includes(req.body.status.toLowerCase())) {
            updatePayload.commentForTeacher = 'আপনি এই টিউশনটি নিতে পারবেন না বলে জানিয়েছেন। ভবিষ্যতে কোনো টিউশনে আবেদন করার আগে বেতন, সময়, লোকেশনসহ অন্যান্য বিষয় ভালোভাবে যাচাই করে নিশ্চিত হয়ে আবেদন করার অনুরোধ রইল। কোনো বিষয়ে পরিবর্তন বা আলোচনা প্রয়োজন হলে অনুগ্রহ করে কমেন্টস-এ উল্লেখ করবেন। অভিভাবক আপনার সিভি পছন্দ করার পর যেন আপনার পক্ষ থেকে টিউশনটি বাতিল করার প্রয়োজন না হয়, সেদিকে বিশেষভাবে খেয়াল রাখবেন। আপনার সহযোগিতা কামনা করছি। ধন্যবাদ।';
        }

        const updatedData = await TuitionApply.findByIdAndUpdate(
            req.params.id,
            updatePayload,
            { new: true }
        );

        if (updatedData) {
            const logTasks = [];
            if (req.body.status && oldApply.status !== req.body.status) {
                logTasks.push(
                    logStatusChange(req, 'TuitionApply', updatedData._id, oldApply.status, req.body.status, updatedData.tuitionCode || null)
                );
            }
            const diff = getDifferences(oldApply.toObject(), updatedData.toObject());
            logTasks.push(
                logActivity(
                    req,
                    'Edit',
                    'TuitionApply',
                    updatedData._id,
                    { ...diff, importantFields: { tuitionCode: updatedData.tuitionCode, premiumCode: updatedData.premiumCode, phone: updatedData.phone } },
                    req.headers['x-user-name'] || req.user?.username || req.user?.name || req.body.updatedBy || null
                )
            );
            await Promise.all(logTasks);
        }

        res.json(updatedData);
    } catch (err) {
        res.status(500).json({ message: err.message });
    }
});

router.delete('/delete/:id', authMiddleware, async (req, res) => {
    try {
        const applyToDelete = await TuitionApply.findById(req.params.id).lean();
        if (!applyToDelete) return res.status(404).json({ message: 'Record not found' });

        await TuitionApply.findByIdAndDelete(req.params.id);
        await logActivity(
            req,
            'Delete',
            'TuitionApply',
            req.params.id,
            { importantFields: { tuitionCode: applyToDelete.tuitionCode, premiumCode: applyToDelete.premiumCode, phone: applyToDelete.phone } },
            req.headers['x-user-name'] || req.user?.username || req.user?.name || null
        );
        res.status(204).send();
    } catch (err) {
        res.status(500).json({ message: err.message });
    }
});

router.get('/exportData', authMiddleware, superadminOnly, async (req, res) => {
    try {
        const { status } = req.query;

        // Build filter based on status
        const filter = {};
        if (status && status !== 'all') {
            filter.status = new RegExp(`^${escapeRegex(status)}$`, 'i');
        }

        // Set headers for CSV download
        res.setHeader('Content-Type', 'text/csv');

        const fileName =
            status && status !== 'all'
                ? `tuition_apply_${status.replace(/\s+/g, '_').toLowerCase()}.csv`
                : 'tuition_apply_all.csv';

        res.setHeader(
            'Content-Disposition',
            `attachment; filename=${fileName}`
        );

        // CSV header
        const header =
            'Tuition Code,Tuition ID,Premium Code,Reg Teacher Status,Name,Phone,Institute,Academic Year,Department,Address,Status,Applied At,Comment,Comment For Teacher,Is Spam,Is Best,Is Express\n';

        res.write(header);

        const batchSize = 1000;
        let skip = 0;

        const escapeCsvField = (field) => {
            if (field === null || field === undefined) return '';
            field = String(field);
            if (
                field.includes(',') ||
                field.includes('"') ||
                field.includes('\n') ||
                field.includes('\r')
            ) {
                return `"${field.replace(/"/g, '""')}"`;
            }
            return field;
        };

        while (true) {
            const batch = await TuitionApply.find(filter)
                .skip(skip)
                .limit(batchSize)
                .lean();

            if (batch.length === 0) break;

            for (const doc of batch) {
                const row = [
                    escapeCsvField(doc.tuitionCode),
                    escapeCsvField(doc.tuitionId),
                    escapeCsvField(doc.premiumCode),
                    escapeCsvField(doc.regTeacherStatus || ''),
                    escapeCsvField(doc.name),
                    escapeCsvField(doc.phone),
                    escapeCsvField(doc.institute),
                    escapeCsvField(doc.academicYear),
                    escapeCsvField(doc.department),
                    escapeCsvField(doc.address),
                    escapeCsvField(doc.status),
                    escapeCsvField(
                        doc.appliedAt
                            ? doc.appliedAt.toISOString().replace('T', ' ').slice(0, 19)
                            : ''
                    ),
                    escapeCsvField(doc.comment),
                    escapeCsvField(doc.commentForTeacher),
                    escapeCsvField(doc.isBanned ? 'Yes' : 'No'),
                    escapeCsvField(doc.isSpam ? 'Yes' : 'No'),
                    escapeCsvField(doc.isBest ? 'Yes' : 'No'),
                    escapeCsvField(doc.isExpress ? 'Yes' : 'No')
                ].join(',') + '\n';

                res.write(row);
            }

            skip += batchSize;
        }

        res.end();

    } catch (err) {
        console.error('Export failed:', err);
        res.status(500).json({ message: 'Export failed' });
    }
});


router.get('/exportAll', authMiddleware, superadminOnly, async (req, res) => {
    try {
        // Set headers for CSV download
        res.setHeader(
            'Content-Type',
            'text/csv'
        );
        res.setHeader(
            'Content-Disposition',
            'attachment; filename=tuition_apply_all.csv'
        );

        // Write CSV header
        const header = 'Tuition Code,Tuition ID,Premium Code,Reg Teacher Status,Name,Phone,Institute,Academic Year,Department,Address,Status,Applied At,Comment,Comment For Teacher,Is Banned,Is Spam,Is Best,Is Express\n';
        res.write(header);

        // Process documents in batches to avoid memory issues
        const batchSize = 1000; // Process 1000 records at a time
        let skip = 0;

        while (true) {
            const batch = await TuitionApply.find().skip(skip).limit(batchSize).lean();

            if (batch.length === 0) {
                break; // No more records
            }

            // Process each document in the batch
            for (const doc of batch) {
                // Escape CSV fields that might contain commas, quotes, or newlines
                const escapeCsvField = (field) => {
                    if (field === null || field === undefined) return '';
                    field = String(field);
                    if (field.includes(',') || field.includes('"') || field.includes('\n') || field.includes('\r')) {
                        return '"' + field.replace(/"/g, '""') + '"';
                    }
                    return field;
                };

                const row = [
                    escapeCsvField(doc.tuitionCode || ''),
                    escapeCsvField(doc.tuitionId || ''),
                    escapeCsvField(doc.premiumCode || ''),
                    escapeCsvField(doc.regTeacherStatus || ''),
                    escapeCsvField(doc.name || ''),
                    escapeCsvField(doc.phone || ''),
                    escapeCsvField(doc.institute || ''),
                    escapeCsvField(doc.academicYear || ''),
                    escapeCsvField(doc.department || ''),
                    escapeCsvField(doc.address || ''),
                    escapeCsvField(doc.status || ''),
                    escapeCsvField(doc.appliedAt
                        ? doc.appliedAt.toISOString().replace('T', ' ').slice(0, 19)
                        : ''),
                    escapeCsvField(doc.comment || ''),
                    escapeCsvField(doc.commentForTeacher || ''),
                    escapeCsvField(doc.isBanned ? 'Yes' : 'No'),
                    escapeCsvField(doc.isSpam ? 'Yes' : 'No'),
                    escapeCsvField(doc.isBest ? 'Yes' : 'No'),
                    escapeCsvField(doc.isExpress ? 'Yes' : 'No')
                ].join(',') + '\n';

                res.write(row);
            }

            skip += batchSize;
        }

        // End the response
        res.end();

    } catch (err) {
        console.error('Export failed:', err);
        res.status(500).json({ message: 'Export failed' });
    }
});

router.get('/get-auto-comment/:tuitionId', async (req, res) => {
    try {
        const tuition = await Tuition.findById(req.params.tuitionId);
        let autoStatus = 'pending';
        let autoCommentForTeacher = 'টিউশনটি এভেইলেবল আছে। আপনার সিভি অভিভাবক এর কাছে পাঠানো হবে। অভিভাবক আপনার সিভি পছন্দ করলে আমরা দ্রুত সময়ের মধ্যে যোগাযোগ করবো। আমাদের অন্যান্য এভেইলেবল টিউশনগুলো দেখুন পছন্দ হলে এপ্লাই করুন।';

        if (tuition) {
            const normalizedTuitionStatus = tuition.status?.toLowerCase();

            if (normalizedTuitionStatus === 'confirm' || normalizedTuitionStatus === 'cancel' || normalizedTuitionStatus === 'suspended') {
                autoStatus = 'cancelled';
                if (normalizedTuitionStatus === 'cancel') {
                    autoCommentForTeacher = 'টিউশনটি ক্যান্সেল করা হয়েছে, আমাদের এভেইলবল অন্য টিউশনগুলোতে এপ্লাই করুন।';
                } else if (normalizedTuitionStatus === 'confirm') {
                    autoCommentForTeacher = 'আলহামদুলিল্লাহ, আমাদের একজন টিচার কনফার্ম হয়েছে। আমাদের এভেইলেবল টিউশনগুলো এপ্লাই করুন।';
                } else { // suspended
                    autoCommentForTeacher = 'টিউশনটি সাসপেন্ড করা হয়েছে, আমাদের এভেইলবল অন্য টিউশনগুলোতে এপ্লাই করুন।';
                }
            } else if (['demo class running', '1st demo class', '2nd demo class', 'given number', 'guardian meet'].includes(normalizedTuitionStatus)) {
                autoStatus = 'shortlisted';
                if (normalizedTuitionStatus === 'given number') {
                    autoCommentForTeacher = 'টিউশনটির নাম্বার আমাদের একজন টিচারকে দেয়া হয়েছে। কোনো কারণে ওনার ক্যান্সেল হলে আমরা যোগাযোগ করবো আপনার সাথে। অন্য টিউশনগুলো এপ্লাই করুন।';
                } else if (['demo class running', '1st demo class', '2nd demo class'].includes(normalizedTuitionStatus)) {
                    autoCommentForTeacher = 'আমাদের একজন টিচার ডেমো ক্লাস নিচ্ছে। কোনো কারণে ওনার ক্যান্সেল হলে আমরা যোগাযোগ করবো আপনার সাথে। অন্য টিউশনগুলো এপ্লাই করুন।';
                } else { // guardian meet
                    autoCommentForTeacher = 'আমাদের একজন টিচার দেখা করতে যাবেন। কোনো কারণে ওনার ক্যান্সেল হলে আমরা যোগাযোগ করবো আপনার সাথে। অন্য টিউশনগুলো এপ্লাই করুন।';
                }
            } else {
                autoStatus = 'pending';
                autoCommentForTeacher = 'টিউশনটি এভেইলেবল আছে। আপনার সিভি অভিভাবক এর কাছে পাঠানো হবে। অভিভাবক আপনার সিভি পছন্দ করলে আমরা দ্রুত সময়ের মধ্যে যোগাযোগ করবো। আমাদের অন্যান্য এভেইলেবল টিউশনগুলো দেখুন পছন্দ হলে এপ্লাই করুন।';
            }
        }
        res.json({ comment: autoCommentForTeacher, status: autoStatus });
    } catch (err) {
        res.status(500).json({ message: err.message });
    }
});


router.get('/:id', authMiddleware, async (req, res) => {
    try {
        if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
            return res.status(400).json({ message: 'Invalid application ID' });
        }
        const apply = await TuitionApply.findById(req.params.id).lean();
        if (!apply) {
            return res.status(404).json({ message: 'Tuition application record not found' });
        }
        res.json(apply);
    } catch (err) {
        res.status(500).json({ message: err.message });
    }
});

module.exports = router;

