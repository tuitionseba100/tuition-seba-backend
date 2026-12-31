
const express = require('express');
const Tuition = require('../models/Tuition');
const TuitionApply = require('../models/TuitionApply');
const Phone = require('../models/Phone');
const Payment = require('../models/Payment');
const ServiceCharge = require('../models/ServiceCharge');
const Settings = require('../models/Settings');
const Attendance = require('../models/Attendance');
const StatusHistory = require('../models/StatusHistory');
const RegTeacher = require('../models/RegTeacher');
const SmsLog = require('../models/SmsLog');
const PushLog = require('../models/PushLog');
const { logActivity, getDifferences } = require('../utils/activityLogger');
const { logStatusChange } = require('../utils/statusLogger');
const router = express.Router();
const { authMiddleware, superadminOnly } = require('../middleware/auth');


const getLeastAssignedUser = async (userList) => {
    if (!userList || userList.length === 0) return null;
    if (userList.length === 1) return userList[0];

    const counts = await Promise.all(userList.map(async (user) => {
        // Count active tuitions (excluding cancel/confirm) for this user
        const count = await Tuition.countDocuments({
            assignedTo: user,
            isSoftDelete: { $ne: true },
            status: { $nin: ['cancel', 'confirm'] }
        });
        return { user, count };
    }));

    counts.sort((a, b) => a.count - b.count);

    // Tie-breaking: pick randomly among users with the same minimum count
    const minCount = counts[0].count;
    const candidates = counts.filter(c => c.count === minCount);

    if (candidates.length > 1) {
        const randomIndex = Math.floor(Math.random() * candidates.length);
        return candidates[randomIndex].user;
    }

    return counts[0].user;
};

// In-Memory Cache for public available tuitions (auto-cleared on mutations)
const availableCache = {
    available: null,
    availableExpiresAt: 0,
    availableWeb: null,
    availableWebExpiresAt: 0,
    clear() {
        this.available = null;
        this.availableExpiresAt = 0;
        this.availableWeb = null;
        this.availableWebExpiresAt = 0;
    }
};

const { CLASS_FILTER_OPTIONS, mergeClassWithClassType } = require('../utils/classFilterUtils');

const EXCLUDE_AVAILABLE_FIELDS = '-status -guardianNumber -tutorNumber -createdBy -updatedBy -lastAvailableCheck -lastUpdate -lastUpdateComment -nextUpdateDate -nextUpdateComment -comment1 -comment2 -isPaymentCreated -updatedAt -agentComment -tuitionCancelReason -guardianBehavior -confirmationFollowUps -assignedTo -previousAssignedTo -note -isSpamGuardian -isBestGuardian -taskAssignedTo -isGuardianSmsSent -isGuardianNoResponseSmsSent -guardian_source_medium -cancellationReason -subStatus -statusChangedAt -isReviewDone -isProposal -isUrgent -tuitionType -isSoftDelete -isPublish -__v';

const mergeWantedTeacherWithRequirement = (doc) => {
    if (!doc) return doc;
    const wt = (doc.wantedTeacher || '').trim();
    const reqText = (doc.requirement || '').trim();
    if (!reqText) return doc;
    const formattedReq = reqText.startsWith('(') && reqText.endsWith(')') ? reqText : `(${reqText})`;
    const mergedWantedTeacher = wt ? `${wt} ${formattedReq}` : reqText;
    return { ...doc, wantedTeacher: mergedWantedTeacher };
};

//available tuition
router.get('/available', async (req, res) => {
    try {
        const now = Date.now();
        if (availableCache.available && availableCache.availableExpiresAt > now) {
            return res.json(availableCache.available);
        }

        const tuitions = await Tuition.find({ isPublish: true, isSoftDelete: false })
            .sort({ _id: -1 })
            .select(EXCLUDE_AVAILABLE_FIELDS.replace(' -isPublish', ''))
            .limit(600)
            .lean();

        const result = tuitions
            .reverse()
            .map((doc) => mergeClassWithClassType(mergeWantedTeacherWithRequirement(doc)));
        availableCache.available = result;
        availableCache.availableExpiresAt = now + 45000; // 45s TTL

        res.json(result);
    } catch (err) {
        res.status(500).json({ message: err.message });
    }
});

//available-web tuition (increased limit for web view)
router.get('/available-web', async (req, res) => {
    try {
        const now = Date.now();
        if (availableCache.availableWeb && availableCache.availableWebExpiresAt > now) {
            return res.json(availableCache.availableWeb);
        }

        const tuitions = await Tuition.find({ isPublish: true, isSoftDelete: false })
            .sort({ _id: -1 })
            .select(EXCLUDE_AVAILABLE_FIELDS.replace(' -isPublish', ''))
            .limit(600)
            .lean();

        const result = tuitions.map(mergeWantedTeacherWithRequirement);
        availableCache.availableWeb = result;
        availableCache.availableWebExpiresAt = now + 45000; // 45s TTL

        res.json(result);
    } catch (err) {
        res.status(500).json({ message: err.message });
    }
});

//updates
// Public route to get tuition details by code
router.get('/byCodePublic', async (req, res) => {
    try {
        const { tuitionCode } = req.query;
        if (!tuitionCode) {
            return res.status(400).json({ message: 'Tuition code is required' });
        }
        const tuition = await Tuition.findOne({
            tuitionCode: new RegExp(`^${escapeRegex(tuitionCode.trim())}$`, 'i'),
            isSoftDelete: { $ne: true }
        })
            .select(EXCLUDE_AVAILABLE_FIELDS.replace(' -isPublish', ''))
            .lean();

        if (!tuition) {
            return res.status(404).json({ message: 'Tuition not found' });
        }
        res.json(mergeWantedTeacherWithRequirement(tuition));
    } catch (err) {
        res.status(500).json({ message: err.message });
    }
});

router.get('/byCode/:tuitionCode', authMiddleware, async (req, res) => {
    try {
        const { tuitionCode } = req.params;
        if (!tuitionCode) {
            return res.status(400).json({ message: 'Tuition code is required' });
        }
        const tuition = await Tuition.findOne({
            tuitionCode: new RegExp(`^${escapeRegex(tuitionCode.trim())}$`, 'i'),
            isSoftDelete: false
        }).lean();

        if (!tuition) {
            return res.status(404).json({ message: 'Tuition not found' });
        }
        res.json(tuition);
    } catch (err) {
        res.status(500).json({ message: err.message });
    }
});

router.get('/post-data', authMiddleware, async (req, res) => {
    try {
        const { count, division, district, thana, pourosova_union_ward, classCategory, area, status, startCode, endCode, specificCodes } = req.query;
        const filter = { isPublish: true, isSoftDelete: false };

        const expandCityAliases = (val) => {
            const trimmed = String(val || '').trim();
            if (!trimmed) return [];
            const lower = trimmed.toLowerCase();
            if (lower === 'chattogram' || lower === 'chittagong') {
                return ['Chattogram', 'Chittagong'];
            }
            return [trimmed];
        };

        const andConditions = [];

        if (division && division.trim() && division.trim().toLowerCase() !== 'all') {
            const divVariants = expandCityAliases(division);
            const divOr = [];
            divVariants.forEach(v => {
                const divRegex = new RegExp('^' + escapeRegex(v) + '$', 'i');
                divOr.push({ division: divRegex }, { city: divRegex });
            });
            andConditions.push({ $or: divOr });
        }

        if (district && district.trim() && district.trim().toLowerCase() !== 'all') {
            const distVariants = expandCityAliases(district);
            const distOr = [];
            distVariants.forEach(v => {
                const distRegex = new RegExp('^' + escapeRegex(v) + '$', 'i');
                distOr.push({ district: distRegex }, { city: distRegex });
            });
            andConditions.push({ $or: distOr });
        }

        if (thana && thana.trim() && thana.trim().toLowerCase() !== 'all') {
            const thanaTrimmed = thana.trim();
            const thanaRegex = new RegExp('^' + escapeRegex(thanaTrimmed) + '$', 'i');
            andConditions.push({
                $or: [
                    { thana: thanaRegex },
                    { area: new RegExp(escapeRegex(thanaTrimmed), 'i') }
                ]
            });
        }

        if (pourosova_union_ward && pourosova_union_ward.trim() && pourosova_union_ward.trim().toLowerCase() !== 'all') {
            const unitTrimmed = pourosova_union_ward.trim();
            const unitRegex = new RegExp('^' + escapeRegex(unitTrimmed) + '$', 'i');
            andConditions.push({
                $or: [
                    { pourosova_union_ward: unitRegex },
                    { area: new RegExp(escapeRegex(unitTrimmed), 'i') }
                ]
            });
        }

        const classCond = buildClassFilterCondition(classCategory);
        if (classCond) {
            andConditions.push(classCond);
        }

        if (andConditions.length > 0) {
            filter.$and = andConditions;
        }

        if (area) {
            const areaArray = area.split(',').filter(a => a.trim());
            if (areaArray.length > 0) {
                filter.area = { $in: areaArray.map(a => new RegExp(`^${escapeRegex(a.trim())}$`, 'i')) };
            }
        }

        if (status) {
            const statusArray = status.split(',').filter(s => s.trim());
            if (statusArray.length > 0) {
                filter.status = { $in: statusArray.map(s => new RegExp(`^${escapeRegex(s.trim())}$`, 'i')) };
            }
        }

        if (specificCodes) {
            const codesArray = specificCodes.split(',').map(c => c.trim()).filter(c => c);
            if (codesArray.length > 0) {
                filter.tuitionCode = { $in: codesArray };
            }
        } else if (startCode && endCode) {
            filter.tuitionCode = { $gte: startCode, $lte: endCode };
        } else if (startCode) {
            filter.tuitionCode = { $gte: startCode };
        } else if (endCode) {
            filter.tuitionCode = { $lte: endCode };
        }

        const limit = parseInt(count) || 20;
        const { noApplies } = req.query;

        let tuitions = [];
        if (noApplies === 'true') {
            const TuitionApply = require('../models/TuitionApply');
            let skip = 0;
            const batchSize = 100;
            const maxAttempts = 20; // up to 2000 records scanned

            for (let i = 0; i < maxAttempts; i++) {
                const batch = await Tuition.find(filter)
                    .sort({ createdAt: -1 })
                    .skip(skip)
                    .limit(batchSize)
                    .lean();

                if (batch.length === 0) break;

                const batchCodes = batch.map(t => t.tuitionCode);
                const appliedCodes = await TuitionApply.distinct('tuitionCode', { tuitionCode: { $in: batchCodes } });

                const unapplied = batch.filter(t => !appliedCodes.includes(t.tuitionCode));
                tuitions.push(...unapplied);

                if (tuitions.length >= limit) {
                    tuitions = tuitions.slice(0, limit);
                    break;
                }

                skip += batchSize;
            }
        } else {
            tuitions = await Tuition.find(filter)
                .sort({ createdAt: -1 })
                .limit(limit)
                .lean();
        }

        res.json(tuitions.map(mergeWantedTeacherWithRequirement));
    } catch (err) {
        res.status(500).json({ message: err.message });
    }
});

router.get('/published-summary', async (req, res) => {
    try {
        const threeDaysAgo = new Date();
        threeDaysAgo.setDate(threeDaysAgo.getDate() - 3);

        const publishedTuitions = await Tuition.find({ isPublish: true, isSoftDelete: false }).select('createdAt area').lean();

        const total = publishedTuitions.length;

        const newCount = publishedTuitions.filter(tuition =>
            new Date(tuition.createdAt) >= threeDaysAgo
        ).length;

        const areaWiseCount = publishedTuitions.reduce((acc, tuition) => {
            const area = tuition.area || 'Unknown';
            acc[area] = (acc[area] || 0) + 1;
            return acc;
        }, {});

        const areaWiseCountArray = Object.entries(areaWiseCount).map(([area, count]) => ({
            area,
            count
        }));

        res.json({
            total,
            newCount,
            areaWiseCount: areaWiseCountArray
        });
    } catch (err) {
        res.status(500).json({ message: err.message });
    }
});

function escapeRegex(str) {
    return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function buildGenderFilterCondition(gender) {
    if (!gender || gender === 'All') return null;
    const g = String(gender).trim().toLowerCase();
    if (g === 'male') {
        return { wantedTeacher: /^(?:male|male\s*\/\s*female|female\s*\/\s*male)/i };
    }
    if (g === 'female') {
        return { wantedTeacher: /^(?:female|male\s*\/\s*female|female\s*\/\s*male)/i };
    }
    if (g === 'male/female') {
        return { wantedTeacher: /^(?:male\s*\/\s*female|female\s*\/\s*male)/i };
    }
    return null;
}

function buildLegacyClassFilterCondition(classCategory) {
    if (!classCategory || classCategory === 'All') return null;
    switch (classCategory) {
        case 'play_kg':
            return { class: /play|nurs[euai]*ry|nuersar[yi]|nursar[yi]|kg|prep|pre-?\s*school|pre-?\s*primary|pre-?\s*one|shish?u|প্লে/i };
        case '1_5':
            return {
                $and: [
                    { $or: [{ class: /(?:^|[^0-9])([1-5])(?:$|[^0-9])/i }, { class: /\b(one|two|three|four|five)\b/i }] },
                    { $nor: [{ class: /\b(?:1st|2nd)\s*year/i }, { class: /\b[45]\s*years?\b/i }] }
                ]
            };
        case '6_8':
            return { $or: [{ class: /(?:^|[^0-9])([6-8])(?:$|[^0-9])/i }, { class: /\b(six|seven|eight)\b/i }] };
        case '9_10_ssc':
            return { $or: [{ class: /(?:^|[^0-9])(9|10)(?:$|[^0-9])/i }, { class: /\b(ssc|new\s*10|old\s*10|nine|ten|dhakil|dakhil)\b/i }] };
        case 'inter_hsc':
            return { class: /\b(inter|intermediate|intter|hsc|1st\s*year|2nd\s*year|first\s*year|second\s*year|11|12|alim)\b/i };
        case 'o_a_level':
            return { class: /\b(o-?\s*level|a-?\s*level|igcse)\b/i };
        case 'admission_higher':
            return { class: /admis+ion|addmission|admisssion|honours|honors|versity|university|medical|engineering|bba|mba|bcs|polytechnic|viva|ielts/i };
        case 'others':
            return {
                class: { $exists: true, $ne: '' },
                $nor: [
                    buildLegacyClassFilterCondition('play_kg'),
                    buildLegacyClassFilterCondition('1_5'),
                    buildLegacyClassFilterCondition('6_8'),
                    buildLegacyClassFilterCondition('9_10_ssc'),
                    buildLegacyClassFilterCondition('inter_hsc'),
                    buildLegacyClassFilterCondition('o_a_level'),
                    buildLegacyClassFilterCondition('admission_higher')
                ]
            };
        default:
            return null;
    }
}

function buildClassFilterCondition(classCategory) {
    if (!classCategory || classCategory === 'All') return null;
    const opt = CLASS_FILTER_OPTIONS.find((o) => o.value === classCategory);
    const legacyCond = buildLegacyClassFilterCondition(classCategory);
    if (!opt) return legacyCond;
    if (!legacyCond) return { classType: opt.label };
    return {
        $or: [
            { classType: opt.label },
            {
                $and: [
                    { $or: [{ classType: { $exists: false } }, { classType: { $size: 0 } }] },
                    legacyCond
                ]
            }
        ]
    };
}

router.get('/getTableData', authMiddleware, async (req, res) => {
    const page = parseInt(req.query.page) || 1;
    const limit = 50;

    const {
        tuitionCode = '',
        guardianNumber = '',
        tutorNumber = '',
        isPublish,
        isUrgent,
        status,
        division,
        district,
        thana,
        pourosova_union_ward,
        area,
        assignedTo,
        type,
        isReviewDone,
        isPaymentCreated,
        tuitionType,
        applyType,
        isProposal,
        needsUpdateToday,
        pendingPaymentCreation,
        guardianFollowUpToday,
        classCategory,
        wantedTeacherGender
    } = req.query;

    const filter = { isSoftDelete: false };

    if (type === 'spam') {
        filter.isSpamGuardian = true;
    } else if (type === 'bestGuardian') {
        filter.isBestGuardian = true;
    }

    if (isReviewDone === 'true' || isReviewDone === 'false') {
        filter.isReviewDone = isReviewDone === 'true';
    }

    if (isPaymentCreated === 'true' || isPaymentCreated === 'false') {
        filter.isPaymentCreated = isPaymentCreated === 'true';
    }

    if (tuitionCode) {
        filter.tuitionCode = new RegExp(escapeRegex(tuitionCode), 'i');
    }

    if (guardianNumber) {
        const cleanG = guardianNumber.replace(/\D/g, '');
        const searchG = cleanG.length >= 11 ? cleanG.slice(-11) : cleanG;
        filter.guardianNumber = new RegExp(escapeRegex(searchG), 'i');
    }

    if (tutorNumber) {
        const cleanT = tutorNumber.replace(/\D/g, '');
        const searchT = cleanT.length >= 11 ? cleanT.slice(-11) : cleanT;
        filter.tutorNumber = new RegExp(escapeRegex(searchT), 'i');
    }

    if (isPublish === 'true' || isPublish === 'false') {
        filter.isPublish = isPublish === 'true';
    }

    if (isUrgent === 'true' || isUrgent === 'false') {
        filter.isUrgent = isUrgent === 'true';
    }

    if (isProposal === 'true' || isProposal === 'false') {
        filter.isProposal = isProposal === 'true';
    }

    if (status) {
        filter.status = new RegExp(`^${escapeRegex(status.trim())}$`, 'i');
    }

    const andConditions = [];

    if (division && division.trim()) {
        const divRegex = new RegExp('^' + escapeRegex(division.trim()) + '$', 'i');
        andConditions.push({
            $or: [
                { division: divRegex },
                { city: divRegex }
            ]
        });
    }

    if (district && district.trim()) {
        const distRegex = new RegExp('^' + escapeRegex(district.trim()) + '$', 'i');
        andConditions.push({
            $or: [
                { district: distRegex },
                { city: distRegex }
            ]
        });
    }

    if (thana && thana.trim()) {
        const thanaRegex = new RegExp('^' + escapeRegex(thana.trim()) + '$', 'i');
        andConditions.push({
            $or: [
                { thana: thanaRegex },
                { area: new RegExp(escapeRegex(thana.trim()), 'i') }
            ]
        });
    }

    if (pourosova_union_ward && pourosova_union_ward.trim()) {
        const unitRegex = new RegExp('^' + escapeRegex(pourosova_union_ward.trim()) + '$', 'i');
        andConditions.push({
            $or: [
                { pourosova_union_ward: unitRegex },
                { area: new RegExp(escapeRegex(pourosova_union_ward.trim()), 'i') }
            ]
        });
    }

    if (area && area.trim()) {
        filter.area = new RegExp(escapeRegex(area.trim()), 'i');
    }

    const classCond = buildClassFilterCondition(classCategory);
    if (classCond) {
        andConditions.push(classCond);
    }

    const genderCond = buildGenderFilterCondition(wantedTeacherGender);
    if (genderCond) {
        andConditions.push(genderCond);
    }

    if (andConditions.length > 0) {
        filter.$and = andConditions;
    }

    if (assignedTo) {
        if (assignedTo === 'unassigned') {
            filter.assignedTo = { $in: ['', null] };
        } else if (assignedTo === 'assigned') {
            filter.assignedTo = { $nin: ['', null] };
        } else {
            filter.assignedTo = assignedTo;
        }
    }

    if (tuitionType) {
        filter.tuitionType = tuitionType;
    }

    if (applyType && String(applyType).trim()) {
        const cleanApplyType = String(applyType).trim();
        if (cleanApplyType.toLowerCase() === 'server') {
            filter.$and = filter.$and || [];
            filter.$and.push({
                $or: [
                    { applyType: 'Server' },
                    { applyType: 'server' },
                    { applyType: { $exists: false } },
                    { applyType: null },
                    { applyType: '' },
                ],
            });
        } else if (cleanApplyType.toLowerCase() === 'unassigned') {
            filter.$and = filter.$and || [];
            filter.$and.push({
                $or: [
                    { applyType: { $exists: false } },
                    { applyType: null },
                    { applyType: '' },
                    { applyType: 'Unassigned' },
                ],
            });
        } else {
            filter.applyType = cleanApplyType;
        }
    }

    if (needsUpdateToday === 'true') {
        const nowBD = new Date().toLocaleString('en-US', { timeZone: 'Asia/Dhaka' });
        const todayBD = new Date(nowBD);
        const endOfDayBD = new Date(todayBD);
        endOfDayBD.setHours(23, 59, 59, 999);
        const endUTC = new Date(endOfDayBD.toLocaleString('en-US', { timeZone: 'UTC' }));

        filter.nextUpdateDate = { $gte: new Date('2024-12-01T00:00:00.000Z'), $lte: endUTC };
    }

    if (pendingPaymentCreation === 'true') {
        filter.status = 'confirm';
        filter.isPaymentCreated = false;
    }

    if (guardianFollowUpToday === 'true') {
        const nowBD = new Date().toLocaleString('en-US', { timeZone: 'Asia/Dhaka' });
        const todayBD = new Date(nowBD);
        const startOfDayBD = new Date(todayBD);
        startOfDayBD.setHours(0, 0, 0, 0);
        const endOfDayBD = new Date(todayBD);
        endOfDayBD.setHours(23, 59, 59, 999);
        const startUTC = new Date(startOfDayBD.toLocaleString('en-US', { timeZone: 'UTC' }));
        const endUTC = new Date(endOfDayBD.toLocaleString('en-US', { timeZone: 'UTC' }));

        filter.status = 'confirm';
        filter.confirmationFollowUps = {
            $elemMatch: {
                nextFollowUpDate: { $gte: startUTC, $lte: endUTC }
            }
        };
    }

    try {
        const total = await Tuition.countDocuments(filter);
        const sortQuery = needsUpdateToday === 'true' ? { nextUpdateDate: 1, _id: -1 } : { _id: -1 };
        const tuitions = await Tuition.find(filter)
            .sort(sortQuery)
            .skip((page - 1) * limit)
            .limit(limit)
            .lean();

        // Optimized way to check for pending applications
        const tuitionCodes = tuitions.map(t => t.tuitionCode);
        const pendingApplies = await TuitionApply.distinct('tuitionCode', {
            tuitionCode: { $in: tuitionCodes },
            status: 'pending'
        });

        const pendingSet = new Set(pendingApplies);

        const dataWithPendingFlag = tuitions.map(t => {
            t.hasPendingApply = pendingSet.has(t.tuitionCode);
            return t;
        });

        res.json({
            data: dataWithPendingFlag,
            currentPage: page,
            totalPages: Math.ceil(total / limit),
            totalRecords: total
        });
    } catch (err) {
        res.status(500).json({ message: err.message });
    }
});

router.get('/alert-today', authMiddleware, async (req, res) => {
    try {
        const nowBD = new Date().toLocaleString('en-US', { timeZone: 'Asia/Dhaka' });
        const todayBD = new Date(nowBD);

        const endOfDayBD = new Date(todayBD);
        endOfDayBD.setHours(23, 59, 59, 999);

        const endUTC = new Date(endOfDayBD.toLocaleString('en-US', { timeZone: 'UTC' }));

        const { assignedTo, status, excludeStatus } = req.query;
        const filter = {
            nextUpdateDate: { $gte: new Date('2024-12-01T00:00:00.000Z'), $lte: endUTC },
            isSoftDelete: false
        };

        if (status) {
            filter.status = new RegExp(`^${String(status).trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'i');
        } else if (excludeStatus) {
            filter.status = {
                $not: new RegExp(`^${String(excludeStatus).trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'i')
            };
        }

        if (assignedTo) {
            if (assignedTo === 'unassigned') {
                filter.assignedTo = { $in: ['', null] };
            } else if (assignedTo === 'assigned') {
                filter.assignedTo = { $nin: ['', null] };
            } else {
                filter.assignedTo = assignedTo;
            }
        }

        const tuitions = await Tuition.find(filter)
            .select('tuitionCode status note comment1 comment2 guardianBehavior lastUpdateComment nextUpdateDate nextUpdateComment confirmationFollowUps assignedTo previousAssignedTo tutorNumber guardianNumber createdAt updatedAt isPublish isGuardianSmsSent isGuardianNoResponseSmsSent isUrgent isReviewDone tuitionType applyType isProposal isPaymentCreated createdBy updatedBy isSpamGuardian isBestGuardian tuitionCancelReason cancellationReason statusChangedAt')
            .sort({ nextUpdateDate: 1 })
            .lean();

        const tuitionCodes = tuitions.map(t => t.tuitionCode);
        const pendingApplies = await TuitionApply.distinct('tuitionCode', {
            tuitionCode: { $in: tuitionCodes },
            status: 'pending'
        });
        const pendingSet = new Set(pendingApplies);

        const dataWithPendingFlag = tuitions.map(t => {
            t.hasPendingApply = pendingSet.has(t.tuitionCode);
            return t;
        });

        res.json(dataWithPendingFlag);
    } catch (err) {
        res.status(500).json({ message: err.message });
    }
});

router.get('/guardian-followup-today', authMiddleware, async (req, res) => {
    try {
        const { assignedTo } = req.query;

        // Calculate Bangladesh Time start/end of today
        const nowBD = new Date().toLocaleString('en-US', { timeZone: 'Asia/Dhaka' });
        const todayBD = new Date(nowBD);

        const startOfDayBD = new Date(todayBD);
        startOfDayBD.setHours(0, 0, 0, 0);

        const endOfDayBD = new Date(todayBD);
        endOfDayBD.setHours(23, 59, 59, 999);

        const startUTC = new Date(startOfDayBD.toLocaleString('en-US', { timeZone: 'UTC' }));
        const endUTC = new Date(endOfDayBD.toLocaleString('en-US', { timeZone: 'UTC' }));

        const filter = {
            status: 'confirm',
            isSoftDelete: false,
            confirmationFollowUps: {
                $elemMatch: {
                    nextFollowUpDate: { $gte: startUTC, $lte: endUTC }
                }
            }
        };
        if (assignedTo) {
            if (assignedTo === 'unassigned') {
                filter.assignedTo = { $in: ['', null] };
            } else if (assignedTo === 'assigned') {
                filter.assignedTo = { $nin: ['', null] };
            } else {
                filter.assignedTo = assignedTo;
            }
        }

        const tuitions = await Tuition.find(filter)
            .select('tuitionCode status salary note comment1 comment2 guardianBehavior lastUpdateComment nextUpdateDate nextUpdateComment confirmationFollowUps assignedTo tutorNumber guardianNumber createdAt isPublish isUrgent isReviewDone tuitionType applyType isProposal isPaymentCreated isSpamGuardian isBestGuardian')
            .lean();

        // Filter tuitions where the latest follow-up has nextFollowUpDate today
        const filtered = tuitions.filter(t => {
            if (!t.confirmationFollowUps || t.confirmationFollowUps.length === 0) return false;
            const latest = t.confirmationFollowUps[t.confirmationFollowUps.length - 1];
            if (!latest.nextFollowUpDate) return false;
            const nextDate = new Date(latest.nextFollowUpDate);
            return nextDate >= startUTC && nextDate <= endUTC;
        });

        res.json(filtered);
    } catch (err) {
        res.status(500).json({ message: err.message });
    }
});

router.post('/guardian-followup/auto-migrate', authMiddleware, async (req, res) => {
    try {
        const { tuitionIds } = req.body;

        const nowBD = new Date().toLocaleString('en-US', { timeZone: 'Asia/Dhaka' });
        const todayBD = new Date(nowBD);

        const startOfDayBD = new Date(todayBD);
        startOfDayBD.setHours(0, 0, 0, 0);

        const endOfDayBD = new Date(todayBD);
        endOfDayBD.setHours(23, 59, 59, 999);

        const startUTC = new Date(startOfDayBD.toLocaleString('en-US', { timeZone: 'UTC' }));
        const endUTC = new Date(endOfDayBD.toLocaleString('en-US', { timeZone: 'UTC' }));

        const filter = {
            status: 'confirm',
            isSoftDelete: false
        };

        if (tuitionIds && Array.isArray(tuitionIds) && tuitionIds.length > 0) {
            filter._id = { $in: tuitionIds };
        }

        const tuitions = await Tuition.find(filter);

        let updatedCount = 0;
        for (const tuition of tuitions) {
            if (!tuition.confirmationFollowUps || tuition.confirmationFollowUps.length === 0) continue;
            const latest = tuition.confirmationFollowUps[tuition.confirmationFollowUps.length - 1];
            if (!latest.nextFollowUpDate) continue;

            const nextDate = new Date(latest.nextFollowUpDate);
            if (!tuitionIds || !Array.isArray(tuitionIds) || tuitionIds.length === 0) {
                if (nextDate < startUTC || nextDate > endUTC) continue;
            }

            const currentNextDate = new Date(latest.nextFollowUpDate);
            currentNextDate.setDate(currentNextDate.getDate() + 1);

            latest.nextFollowUpDate = currentNextDate;
            tuition.markModified('confirmationFollowUps');
            tuition.updatedBy = req.user?.username || 'auto migration';

            await tuition.save();
            updatedCount++;
        }

        res.json({ message: `Successfully migrated ${updatedCount} guardian follow-up(s) to next day.`, count: updatedCount });
    } catch (err) {
        console.error('Guardian follow-up auto migration failed:', err);
        res.status(500).json({ message: err.message });
    }
});

router.post('/auto-migrate', authMiddleware, async (req, res) => {
    try {
        const { tuitionIds } = req.body;

        const nowBD = new Date().toLocaleString('en-US', { timeZone: 'Asia/Dhaka' });
        const todayBD = new Date(nowBD);

        const endOfDayBD = new Date(todayBD);
        endOfDayBD.setHours(23, 59, 59, 999);

        const endUTC = new Date(endOfDayBD.toLocaleString('en-US', { timeZone: 'UTC' }));

        const filter = {
            nextUpdateDate: { $gte: new Date('2024-12-01T00:00:00.000Z'), $lte: endUTC },
            isSoftDelete: false
        };

        // If specific IDs are provided, limit to those
        if (tuitionIds && Array.isArray(tuitionIds) && tuitionIds.length > 0) {
            filter._id = { $in: tuitionIds };
        }

        const tuitionsToUpdate = await Tuition.find(filter);

        let updatedCount = 0;
        for (const tuition of tuitionsToUpdate) {
            const oldTuition = tuition.toObject();

            // Set nextUpdateDate to tomorrow (or increment by 1 day if not in the past)
            const tomorrowBD = new Date(todayBD);
            tomorrowBD.setDate(tomorrowBD.getDate() + 1);

            const currentNextDate = new Date(tuition.nextUpdateDate);
            let targetDate = new Date(currentNextDate);
            targetDate.setDate(targetDate.getDate() + 1);
            if (targetDate <= endOfDayBD) {
                targetDate = new Date(tomorrowBD);
                targetDate.setHours(currentNextDate.getHours(), currentNextDate.getMinutes(), currentNextDate.getSeconds(), 0);
            }

            tuition.nextUpdateDate = targetDate;
            tuition.updatedBy = 'auto migration';

            await tuition.save();

            const diff = getDifferences(oldTuition, tuition.toObject());
            await logActivity(req, 'Edit', 'Tuition', tuition._id, {
                ...diff,
                importantFields: { tuitionCode: tuition.tuitionCode }
            }, 'auto migration');

            updatedCount++;
        }

        availableCache.clear();
        res.json({ message: `Successfully updated ${updatedCount} tuition(s).`, count: updatedCount });
    } catch (err) {
        console.error('Auto migration failed:', err);
        res.status(500).json({ message: err.message });
    }
});

router.get('/pending-payment-creation', authMiddleware, async (req, res) => {
    try {
        const tuitions = await Tuition.find({
            status: 'confirm',
            isPaymentCreated: false,
            isSoftDelete: false
        })
            .select('tuitionCode status salary note comment1 comment2 guardianBehavior lastUpdateComment nextUpdateDate nextUpdateComment confirmationFollowUps assignedTo tutorNumber guardianNumber createdAt isPublish isUrgent isReviewDone tuitionType applyType isProposal isPaymentCreated isSpamGuardian isBestGuardian')
            .lean();

        const tuitionCodes = tuitions.map(t => t.tuitionCode);
        const pendingApplies = await TuitionApply.distinct('tuitionCode', {
            tuitionCode: { $in: tuitionCodes },
            status: 'pending'
        });
        const pendingSet = new Set(pendingApplies);

        const dataWithPendingFlag = tuitions.map(t => {
            t.hasPendingApply = pendingSet.has(t.tuitionCode);
            return t;
        });

        res.json(dataWithPendingFlag);
    } catch (err) {
        res.status(500).json({ message: err.message });
    }
});

router.get('/summary', authMiddleware, async (req, res) => {
    const {
        tuitionCode = '',
        guardianNumber = '',
        tutorNumber = '',
        isPublish,
        isUrgent,
        status,
        division,
        district,
        thana,
        pourosova_union_ward,
        area,
        assignedTo,
        type,
        isReviewDone,
        isPaymentCreated,
        tuitionType,
        applyType,
        isProposal,
        needsUpdateToday,
        pendingPaymentCreation,
        guardianFollowUpToday,
        classCategory,
        wantedTeacherGender
    } = req.query;

    const filter = { isSoftDelete: { $ne: true } };

    if (type === 'spam') {
        filter.isSpamGuardian = true;
    } else if (type === 'bestGuardian') {
        filter.isBestGuardian = true;
    }

    if (isReviewDone === 'true' || isReviewDone === 'false') {
        filter.isReviewDone = isReviewDone === 'true';
    }

    if (isPaymentCreated === 'true' || isPaymentCreated === 'false') {
        filter.isPaymentCreated = isPaymentCreated === 'true';
    }

    if (tuitionCode) {
        filter.tuitionCode = new RegExp(escapeRegex(tuitionCode), 'i');
    }

    if (guardianNumber) {
        const cleanG = guardianNumber.replace(/\D/g, '');
        const searchG = cleanG.length >= 11 ? cleanG.slice(-11) : cleanG;
        filter.guardianNumber = new RegExp(escapeRegex(searchG), 'i');
    }

    if (tutorNumber) {
        const cleanT = tutorNumber.replace(/\D/g, '');
        const searchT = cleanT.length >= 11 ? cleanT.slice(-11) : cleanT;
        filter.tutorNumber = new RegExp(escapeRegex(searchT), 'i');
    }

    if (isPublish === 'true' || isPublish === 'false') {
        filter.isPublish = isPublish === 'true';
    }

    if (isUrgent === 'true' || isUrgent === 'false') {
        filter.isUrgent = isUrgent === 'true';
    }

    if (isProposal === 'true' || isProposal === 'false') {
        filter.isProposal = isProposal === 'true';
    }

    if (status) {
        filter.status = new RegExp(`^${escapeRegex(status.trim())}$`, 'i');
    }

    const andConditions = [];

    if (division && division.trim()) {
        const divRegex = new RegExp('^' + escapeRegex(division.trim()) + '$', 'i');
        andConditions.push({
            $or: [
                { division: divRegex },
                { city: divRegex }
            ]
        });
    }

    if (district && district.trim()) {
        const distRegex = new RegExp('^' + escapeRegex(district.trim()) + '$', 'i');
        andConditions.push({
            $or: [
                { district: distRegex },
                { city: distRegex }
            ]
        });
    }

    if (thana && thana.trim()) {
        const thanaRegex = new RegExp('^' + escapeRegex(thana.trim()) + '$', 'i');
        andConditions.push({
            $or: [
                { thana: thanaRegex },
                { area: new RegExp(escapeRegex(thana.trim()), 'i') }
            ]
        });
    }

    if (pourosova_union_ward && pourosova_union_ward.trim()) {
        const unitRegex = new RegExp('^' + escapeRegex(pourosova_union_ward.trim()) + '$', 'i');
        andConditions.push({
            $or: [
                { pourosova_union_ward: unitRegex },
                { area: new RegExp(escapeRegex(pourosova_union_ward.trim()), 'i') }
            ]
        });
    }

    if (area && area.trim()) {
        filter.area = new RegExp(escapeRegex(area.trim()), 'i');
    }

    const classCond = buildClassFilterCondition(classCategory);
    if (classCond) {
        andConditions.push(classCond);
    }

    const genderCond = buildGenderFilterCondition(wantedTeacherGender);
    if (genderCond) {
        andConditions.push(genderCond);
    }

    if (andConditions.length > 0) {
        filter.$and = andConditions;
    }

    if (assignedTo) {
        if (assignedTo === 'unassigned') {
            filter.assignedTo = { $in: ['', null] };
        } else if (assignedTo === 'assigned') {
            filter.assignedTo = { $nin: ['', null] };
        } else {
            filter.assignedTo = assignedTo;
        }
    }

    if (tuitionType) {
        filter.tuitionType = tuitionType;
    }

    if (applyType && String(applyType).trim()) {
        const cleanApplyType = String(applyType).trim();
        if (cleanApplyType.toLowerCase() === 'server') {
            filter.$and = filter.$and || [];
            filter.$and.push({
                $or: [
                    { applyType: 'Server' },
                    { applyType: 'server' },
                    { applyType: { $exists: false } },
                    { applyType: null },
                    { applyType: '' },
                ],
            });
        } else if (cleanApplyType.toLowerCase() === 'unassigned') {
            filter.$and = filter.$and || [];
            filter.$and.push({
                $or: [
                    { applyType: { $exists: false } },
                    { applyType: null },
                    { applyType: '' },
                    { applyType: 'Unassigned' },
                ],
            });
        } else {
            filter.applyType = cleanApplyType;
        }
    }

    if (needsUpdateToday === 'true') {
        const nowBD = new Date().toLocaleString('en-US', { timeZone: 'Asia/Dhaka' });
        const todayBD = new Date(nowBD);
        const endOfDayBD = new Date(todayBD);
        endOfDayBD.setHours(23, 59, 59, 999);
        const endUTC = new Date(endOfDayBD.toLocaleString('en-US', { timeZone: 'UTC' }));

        filter.nextUpdateDate = { $gte: new Date('2024-12-01T00:00:00.000Z'), $lte: endUTC };
    }

    if (pendingPaymentCreation === 'true') {
        filter.status = 'confirm';
        filter.isPaymentCreated = false;
    }

    if (guardianFollowUpToday === 'true') {
        const nowBD = new Date().toLocaleString('en-US', { timeZone: 'Asia/Dhaka' });
        const todayBD = new Date(nowBD);
        const startOfDayBD = new Date(todayBD);
        startOfDayBD.setHours(0, 0, 0, 0);
        const endOfDayBD = new Date(todayBD);
        endOfDayBD.setHours(23, 59, 59, 999);
        const startUTC = new Date(startOfDayBD.toLocaleString('en-US', { timeZone: 'UTC' }));
        const endUTC = new Date(endOfDayBD.toLocaleString('en-US', { timeZone: 'UTC' }));

        filter.status = 'confirm';
        filter.confirmationFollowUps = {
            $elemMatch: {
                nextFollowUpDate: { $gte: startUTC, $lte: endUTC }
            }
        };
    }

    try {
        const countsAggregation = await Tuition.aggregate([
            { $match: filter },
            {
                $group: {
                    _id: '$status',
                    count: { $sum: 1 }
                }
            }
        ]);

        const counts = {
            available: 0,
            givenNumber: 0,
            guardianMeet: 0,
            demoClassRunning: 0,
            confirm: 0,
            cancel: 0
        };

        countsAggregation.forEach(item => {
            const stat = item._id?.toLowerCase();
            if (stat === 'available') counts.available = item.count;
            else if (stat === 'given number') counts.givenNumber = item.count;
            else if (stat === 'guardian meet') counts.guardianMeet = item.count;
            else if (stat === 'demo class running' || stat === '1st demo class' || stat === '2nd demo class') counts.demoClassRunning += item.count;
            else if (stat === 'confirm') counts.confirm = item.count;
            else if (stat === 'cancel') counts.cancel = item.count;
        });

        const total = await Tuition.countDocuments(filter);
        const isPublishTrueCount = await Tuition.countDocuments({ isPublish: true, isSoftDelete: false });

        // Optimized and more informative pending application count
        let pendingApplyCount = 0;
        if (Object.keys(filter).length === 0) {
            // If no filters, count all pending applications directly
            pendingApplyCount = await TuitionApply.countDocuments({ status: 'pending' });
        } else {
            // If filters are applied, count applications for the filtered tuitions
            const pendingApplyResult = await Tuition.aggregate([
                { $match: filter },
                {
                    $lookup: {
                        from: 'tuitionapplies',
                        localField: 'tuitionCode',
                        foreignField: 'tuitionCode',
                        as: 'applies'
                    }
                },
                { $unwind: '$applies' },
                { $match: { 'applies.status': 'pending' } },
                { $count: 'pendingCount' }
            ]);
            pendingApplyCount = pendingApplyResult.length > 0 ? pendingApplyResult[0].pendingCount : 0;
        }

        res.json({
            ...counts,
            total,
            isPublishTrueCount,
            pendingApplyCount: pendingApplyCount
        });

    } catch (err) {
        console.error(err);
        res.status(500).json({ message: err.message });
    }
});

async function getNextTuitionCode(baseCode = null, { peekOnly = false } = {}) {
    if (baseCode && String(baseCode).trim()) {
        let rootCode = String(baseCode).trim();
        const rootMatch = rootCode.match(/^(.+?)(?:\s*\([A-Za-z]+\))?$/);
        if (rootMatch) {
            rootCode = rootMatch[1].trim();
        }

        const escapedRoot = escapeRegex(rootCode);
        const existingMatches = await Tuition.find({
            tuitionCode: { $regex: new RegExp(`^${escapedRoot}(\\s*\\([A-Za-z]+\\))?$`, 'i') }
        }).select('tuitionCode').lean();

        const usedLetters = new Set();
        existingMatches.forEach(t => {
            if (t.tuitionCode) {
                const m = t.tuitionCode.match(/\(([A-Za-z]+)\)\s*$/);
                if (m) {
                    usedLetters.add(m[1].toUpperCase());
                }
            }
        });

        const getLetterFromIndex = (idx) => {
            if (idx < 26) {
                return String.fromCharCode(65 + idx);
            }
            const first = String.fromCharCode(65 + Math.floor(idx / 26) - 1);
            const second = String.fromCharCode(65 + (idx % 26));
            return `${first}${second}`;
        };

        let letterIndex = 0;
        let candidateLetter = getLetterFromIndex(letterIndex);
        while (usedLetters.has(candidateLetter)) {
            letterIndex++;
            candidateLetter = getLetterFromIndex(letterIndex);
        }

        let candidateCode = `${rootCode} (${candidateLetter})`;
        while (await Tuition.exists({ tuitionCode: candidateCode })) {
            letterIndex++;
            candidateLetter = getLetterFromIndex(letterIndex);
            candidateCode = `${rootCode} (${candidateLetter})`;
        }
        return candidateCode;
    }

    // Fresh tuition code generation using atomic counter in Settings
    let settingDoc = await Settings.findOne({ key: 'last_tuition_code' });

    // Auto-initialize if not set in Settings yet
    if (!settingDoc || typeof settingDoc.value !== 'number') {
        const recentTuitions = await Tuition.find({ tuitionCode: { $regex: /^\d+$/ } })
            .sort({ _id: -1 })
            .select('tuitionCode')
            .limit(30)
            .lean();

        let currentMax = 16431;
        for (const t of recentTuitions) {
            const num = parseInt(t.tuitionCode, 10);
            if (!isNaN(num) && num < 100000 && num > currentMax) {
                currentMax = num;
            }
        }

        settingDoc = await Settings.findOneAndUpdate(
            { key: 'last_tuition_code' },
            { $set: { value: currentMax } },
            { upsert: true, new: true }
        );
    }

    // For previewing without saving (e.g. GET /api/tuition/next-code)
    if (peekOnly) {
        return String(settingDoc.value + 1);
    }

    // Atomic increment (runs in ~1-2ms)
    const updatedCounter = await Settings.findOneAndUpdate(
        { key: 'last_tuition_code' },
        { $inc: { value: 1 } },
        { new: true }
    );

    let candidateCode = String(updatedCounter.value);

    // Failsafe in case a legacy record already claimed this number
    while (await Tuition.exists({ tuitionCode: candidateCode })) {
        const next = await Settings.findOneAndUpdate(
            { key: 'last_tuition_code' },
            { $inc: { value: 1 } },
            { new: true }
        );
        candidateCode = String(next.value);
    }

    return candidateCode;
}

router.get('/next-code', authMiddleware, async (req, res) => {
    try {
        const { baseCode, copyFrom } = req.query;
        const targetBase = baseCode || copyFrom || null;
        const nextCode = await getNextTuitionCode(targetBase, { peekOnly: true });
        res.json({ success: true, nextCode });
    } catch (err) {
        res.status(500).json({ message: err.message });
    }
});

router.post('/add', authMiddleware, async (req, res) => {
    const {
        tuitionCode,
        isPublish,
        wantedTeacher,
        requirement,
        student,
        createdBy,
        class: className,
        classType,
        medium,
        institute,
        subject,
        day,
        time,
        salary,
        location,
        city,
        division,
        district,
        thana,
        pourosova_union_ward,
        area,
        guardianNumber,
        status,
        joining,
        note,
        tutorNumber,
        isUrgent,
        taskAssignedTo,
        applyType,
        updatedBy,
        lastAvailableCheck,
        lastUpdate,
        lastUpdateComment,
        nextUpdateDate,
        nextUpdateComment,
        comment1,
        comment2,
        tuitionCancelReason,
        tuitionCancelReasonPublic,
        cancellationReason,
        guardianBehavior,
        isPaymentCreated,
        assignedTo,
        previousAssignedTo,
        isReviewDone,
        agentComment,
        guardianDemandForPublic,
        tuitionType,
        mediaFee,
        guardian_source_medium,
        isProposal,
        isGuardianSmsSent,
        isGuardianNoResponseSmsSent
    } = req.body;

    try {
        if (!guardianNumber || !guardianNumber.trim()) {
            return res.status(400).json({ message: 'Guardian number is required' });
        }

        const targetBase = req.body.copyFromCode || req.body.baseCode || null;

        const isPlaceholder = !tuitionCode ||
            String(tuitionCode).includes('Auto-Assigned') ||
            String(tuitionCode).includes('Copy of') ||
            String(tuitionCode).trim() === '';

        let finalTuitionCode = isPlaceholder ? null : String(tuitionCode).trim();

        if (!finalTuitionCode) {
            finalTuitionCode = await getNextTuitionCode(targetBase);
        } else {
            const isTaken = await Tuition.exists({ tuitionCode: finalTuitionCode });
            if (isTaken) {
                finalTuitionCode = await getNextTuitionCode(targetBase || finalTuitionCode);
            }
        }

        let isSpamGuardian = false;
        let isBestGuardian = false;

        if (guardianNumber) {
            const inputNumbers = guardianNumber.split('/').map(n => n.trim()).filter(n => n);
            if (inputNumbers.length > 0) {
                const cleanedNumbers = inputNumbers.map(num => {
                    const digits = num.replace(/\D/g, '');
                    return digits.length >= 11 ? digits.slice(-11) : digits;
                });

                const duplicateQuery = {
                    $or: cleanedNumbers.map(num => ({
                        phone: { $regex: num }
                    }))
                };
                const phoneDoc = await Phone.findOne(duplicateQuery);
                if (phoneDoc) {
                    if (phoneDoc.isSpam) isSpamGuardian = true;
                    if (phoneDoc.isBestGuardian) isBestGuardian = true;
                }
            }
        }

        // Auto-assign logic for new tuition
        let finalAssignedTo = assignedTo || '';
        if (!finalAssignedTo) {
            const setting = await Settings.findOne({ key: 'tuition_auto_assign_user' });
            if (setting && setting.value && setting.value.length > 0) {
                const userList = Array.isArray(setting.value) ? setting.value : [setting.value];

                // Filter users who have started their day (active attendance today)
                const todayStart = new Date();
                todayStart.setHours(0, 0, 0, 0);

                const activeUsers = [];
                for (const username of userList) {
                    const attendance = await Attendance.findOne({
                        userName: username,
                        startTime: { $gte: todayStart },
                        endTime: null
                    });
                    if (attendance) {
                        activeUsers.push(username);
                    }
                }

                if (activeUsers.length > 0) {
                    const nextUser = await getLeastAssignedUser(activeUsers);
                    if (nextUser) finalAssignedTo = nextUser;
                }
            }
        }

        const isPublishBool = isPublish === undefined ? true : (String(isPublish) === 'true' || isPublish === true);

        const newTuition = new Tuition({
            tuitionCode: finalTuitionCode,
            isPublish: isPublishBool,
            lastPublishedDate: isPublishBool ? new Date() : null,
            wantedTeacher,
            requirement: requirement || '',
            student,
            createdBy,
            class: className,
            classType: Array.isArray(classType) ? classType : (classType ? [classType] : []),
            medium,
            institute,
            subject,
            day,
            time,
            salary,
            city,
            division,
            district,
            thana,
            pourosova_union_ward,
            location,
            area,
            guardianNumber,
            status,
            statusChangedAt: status ? new Date() : undefined,
            joining,
            note,
            tutorNumber,
            isUrgent,
            taskAssignedTo,
            applyType,
            updatedBy,
            lastAvailableCheck: lastAvailableCheck ? new Date(lastAvailableCheck) : null,
            lastUpdate: lastUpdate ? new Date(lastUpdate) : null,
            lastUpdateComment,
            nextUpdateDate: nextUpdateDate ? new Date(nextUpdateDate) : null,
            nextUpdateComment,
            comment1,
            comment2,
            tuitionCancelReason,
            tuitionCancelReasonPublic,
            cancellationReason,
            guardianBehavior,
            isPaymentCreated,
            assignedTo: finalAssignedTo,
            previousAssignedTo,
            isSpamGuardian,
            isBestGuardian,
            isReviewDone,
            agentComment,
            guardianDemandForPublic,
            tuitionType,
            mediaFee,
            guardian_source_medium,
            isProposal: isProposal === undefined ? false : (String(isProposal) === 'true' || isProposal === true),
            isGuardianSmsSent: isGuardianSmsSent === undefined ? false : (String(isGuardianSmsSent) === 'true' || isGuardianSmsSent === true),
            isGuardianNoResponseSmsSent: isGuardianNoResponseSmsSent === undefined ? false : (String(isGuardianNoResponseSmsSent) === 'true' || isGuardianNoResponseSmsSent === true)
        });

        await newTuition.save();



        if (newTuition.isPublish) {
            await logStatusChange(
                req,
                'Tuition',
                newTuition._id,
                'unpublished',
                'published',
                newTuition.tuitionCode || null
            );
        }

        await logActivity(req, 'Create', 'Tuition', newTuition._id, {
            after: newTuition,
            importantFields: { tuitionCode: newTuition.tuitionCode }
        });
        availableCache.clear();
        res.status(201).json(newTuition);
    } catch (err) {
        res.status(500).json({ message: err.message });
    }
});

router.put('/edit/:id', authMiddleware, async (req, res) => {
    try {
        delete req.body.confirmationFollowUps;
        delete req.body.tuitionCode; // Permanent immutable identifier: cannot be changed via edit

        if (req.body.guardianNumber) {
            const inputNumbers = req.body.guardianNumber.split('/').map(n => n.trim()).filter(n => n);
            if (inputNumbers.length > 0) {
                const cleanedNumbers = inputNumbers.map(num => {
                    const digits = num.replace(/\D/g, '');
                    return digits.length >= 11 ? digits.slice(-11) : digits;
                });

                const duplicateQuery = {
                    $or: cleanedNumbers.map(num => ({
                        phone: { $regex: num }
                    }))
                };
                const phoneDoc = await Phone.findOne(duplicateQuery);
                if (phoneDoc) {
                    req.body.isSpamGuardian = !!phoneDoc.isSpam;
                    req.body.isBestGuardian = !!phoneDoc.isBestGuardian;
                } else {
                    req.body.isSpamGuardian = false;
                    req.body.isBestGuardian = false;
                }
            }
        }

        const oldTuition = await Tuition.findById(req.params.id).lean();
        if (!oldTuition) {
            return res.status(404).json({ message: 'Tuition not found' });
        }

        // Set lastPublishedDate when isPublish is toggled to true (or backfilled)
        if (req.body.isPublish !== undefined) {
            const oldPublish = oldTuition.isPublish === undefined ? true : !!oldTuition.isPublish;
            const newPublish = String(req.body.isPublish) === 'true' || req.body.isPublish === true;
            if ((!oldPublish && newPublish) || (newPublish && !oldTuition.lastPublishedDate)) {
                req.body.lastPublishedDate = new Date();
            }
        }

        // Auto-assignment logic based on status change
        const newStatus = req.body.status ? req.body.status.toLowerCase() : null;
        const oldStatus = oldTuition.status ? oldTuition.status.toLowerCase() : null;

        if (req.body.status && req.body.status !== oldTuition.status) {
            req.body.statusChangedAt = new Date();
        }

        if (newStatus && newStatus !== oldStatus) {
            // 1. Confirm -> TSF
            if (newStatus === 'confirm') {
                req.body.assignedTo = 'TSF';
                const oneMonthLater = new Date();
                oneMonthLater.setDate(oneMonthLater.getDate() + 30);

                const teacherNum = req.body.tutorNumber || oldTuition.tutorNumber || '-';
                const initialFollowUp = {
                    lastFollowUpDate: new Date(),
                    lastFollowUpComment: `টিউশনটি কনফার্ম করা হয়েছে এবং এই টিচারটি দেওয়া হয়েছে (${teacherNum})`,
                    nextFollowUpDate: oneMonthLater,
                    nextFollowUpComment: "শিক্ষক কেমন পড়াচ্ছেন ফিডব্যাক নিন - system generated",
                    createdBy: req.body.updatedBy || 'System',
                    createdAt: new Date()
                };
                req.body.$push = { confirmationFollowUps: initialFollowUp };
            }
            // 2. Cancel -> Cancel Setting
            // 2. Cancel -> Cancel Setting + Scheduling
            else if (newStatus === 'cancel') {
                const setting = await Settings.findOne({ key: 'cancel_status_change_auto_assign_user' });
                if (setting && setting.value && setting.value.length > 0) {
                    const userList = Array.isArray(setting.value) ? setting.value : [setting.value];
                    const nextUser = await getLeastAssignedUser(userList);
                    if (nextUser) req.body.assignedTo = nextUser;
                }

                // Follow-up scheduling
                const sevenDaysLater = new Date();
                sevenDaysLater.setDate(sevenDaysLater.getDate() + 7);
                req.body.nextUpdateDate = sevenDaysLater;
                req.body.nextUpdateComment = "teacher lagbe kina dekhen - system generated";
            }
            // 3. Guardian No Response -> Guardian No Response Setting
            else if (newStatus === 'guardian no response') {
                const setting = await Settings.findOne({ key: 'guardian_no_response_status_change_auto_assign_user' });
                if (setting && setting.value && setting.value.length > 0) {
                    const userList = Array.isArray(setting.value) ? setting.value : [setting.value];
                    const nextUser = await getLeastAssignedUser(userList);
                    if (nextUser) req.body.assignedTo = nextUser;
                }
            }
            // 4. Progressive statuses -> Status Change Setting
            else if (['given number', 'guardian meet', 'demo class running', '1st demo class', '2nd demo class'].includes(newStatus)) {
                const setting = await Settings.findOne({ key: 'status_change_auto_assign_user' });
                if (setting && setting.value && setting.value.length > 0) {
                    const userList = Array.isArray(setting.value) ? setting.value : [setting.value];
                    const nextUser = await getLeastAssignedUser(userList);
                    if (nextUser) req.body.assignedTo = nextUser;
                }
            }
            // 5. Back to Available -> Restore previous assigned user
            else if (newStatus === 'available' && ['given number', 'guardian meet', 'demo class running', '1st demo class', '2nd demo class', 'guardian no response'].includes(oldStatus)) {
                if (oldTuition.previousAssignedTo) {
                    req.body.assignedTo = oldTuition.previousAssignedTo;
                }
            }
        }

        if (req.body.assignedTo !== undefined && req.body.assignedTo !== oldTuition.assignedTo) {
            req.body.previousAssignedTo = oldTuition.assignedTo || '';
        }

        const updatedTuition = await Tuition.findByIdAndUpdate(req.params.id, req.body, { new: true });

        const diff = getDifferences(oldTuition, updatedTuition.toObject());
        await logActivity(req, 'Edit', 'Tuition', updatedTuition._id, {
            ...diff,
            importantFields: { tuitionCode: updatedTuition.tuitionCode }
        });

        if (updatedTuition && req.body.status && oldTuition.status !== req.body.status) {
            const editComment = req.body.lastUpdateComment || req.body.tuitionCancelReason || req.body.agentComment || '';
            const editUser = req.body.updatedBy || null;
            await logStatusChange(
                req,
                'Tuition',
                updatedTuition._id,
                oldTuition.status,
                req.body.status,
                updatedTuition.tuitionCode || null,
                editUser,
                editComment,
                req.body.subStatus || ''
            );
        }

        // Log isPublish change history
        if (updatedTuition && req.body.isPublish !== undefined) {
            const oldPublish = oldTuition.isPublish === undefined ? true : !!oldTuition.isPublish;
            const newPublish = String(req.body.isPublish) === 'true' || req.body.isPublish === true;
            if (oldPublish !== newPublish) {
                await logStatusChange(
                    req,
                    'Tuition',
                    updatedTuition._id,
                    oldPublish ? 'published' : 'unpublished',
                    newPublish ? 'published' : 'unpublished',
                    updatedTuition.tuitionCode || null
                );
            }
        }

        const triggerStatus = req.body.status ? req.body.status.toLowerCase() : null;
        if (triggerStatus && ['confirm', 'cancel', 'suspended', 'suspend'].includes(triggerStatus)) {
            try {
                const targetStatuses = [
                    'pending',
                    'called (interested)',
                    'called (no response)',
                    'called (guardian no response)',
                    'shortlisted',
                    'requested for payment',
                    'refer to bm',
                    'meet to office',
                    'CV Sent',
                    'CV Sent - Liked'
                ];

                let commentForTeacher = 'দুঃখিত, টিউশনটি ক্যান্সেল করা হয়েছে, আমাদের এভেইলবল অন্য টিউশনগুলোতে এপ্লাই করুন।';
                if (triggerStatus === 'confirm') {
                    commentForTeacher = 'আলহামদুলিল্লাহ, আমাদের একজন টিচার কনফার্ম হয়েছে। আমাদের এভেইলেবল টিউশনগুলো এপ্লাই করুন।';
                }

                await TuitionApply.updateMany(
                    {
                        tuitionCode: updatedTuition.tuitionCode,
                        status: { $in: targetStatuses }
                    },
                    {
                        status: 'cancelled',
                        commentForTeacher: commentForTeacher,
                        updatedBy: 'System'
                    }
                );
            } catch (applyErr) {
                console.error('Error updating tuition applications:', applyErr);
            }
        }

        // Handle progressive status triggers: given number / guardian meet / demo class running
        const progressiveStatusMessages = {
            'given number': 'টিউশনটির নাম্বার আমাদের একজন টিচারকে দেয়া হয়েছে। কোনো কারণে ওনার ক্যান্সেল হলে আমরা যোগাযোগ করবো আপনার সাথে। অন্য টিউশনগুলো এপ্লাই করুন।',
            'guardian meet': 'আমাদের একজন টিচার দেখা করতে যাবেন। কোনো কারণে ওনার ক্যান্সেল হলে আমরা যোগাযোগ করবো আপনার সাথে। অন্য টিউশনগুলো এপ্লাই করুন।',
            'demo class running': 'আমাদের একজন টিচার ডেমো ক্লাস নিচ্ছে। কোনো কারণে ওনার ক্যান্সেল হলে আমরা যোগাযোগ করবো আপনার সাথে। অন্য টিউশনগুলো এপ্লাই করুন।',
            '1st demo class': 'আমাদের একজন টিচার ডেমো ক্লাস নিচ্ছে। কোনো কারণে ওনার ক্যান্সেল হলে আমরা যোগাযোগ করবো আপনার সাথে। অন্য টিউশনগুলো এপ্লাই করুন।',
            '2nd demo class': 'আমাদের একজন টিচার ডেমো ক্লাস নিচ্ছে। কোনো কারণে ওনার ক্যান্সেল হলে আমরা যোগাযোগ করবো আপনার সাথে। অন্য টিউশনগুলো এপ্লাই করুন।',
        };

        if (triggerStatus && progressiveStatusMessages[triggerStatus]) {
            const msg = progressiveStatusMessages[triggerStatus];
            try {
                // 1. Pending → Shortlisted + set message
                await TuitionApply.updateMany(
                    {
                        tuitionCode: updatedTuition.tuitionCode,
                        status: 'pending'
                    },
                    {
                        status: 'shortlisted',
                        commentForTeacher: msg,
                        updatedBy: 'System'
                    }
                );

                // 2. Already Shortlisted → only update message, keep status
                await TuitionApply.updateMany(
                    {
                        tuitionCode: updatedTuition.tuitionCode,
                        status: 'shortlisted'
                    },
                    {
                        commentForTeacher: msg,
                        updatedBy: 'System'
                    }
                );
            } catch (applyErr) {
                console.error('Error updating tuition applications for progressive status:', applyErr);
            }
        }



        availableCache.clear();
        res.json(updatedTuition);
    } catch (err) {
        res.status(500).json({ message: err.message });
    }
});

router.get('/export', authMiddleware, superadminOnly, async (req, res) => {
    try {
        const { status } = req.query;

        // Build filter based on status
        const filter = { isSoftDelete: false };
        if (status && status !== 'all') {
            filter.status = new RegExp(`^${escapeRegex(status.trim())}$`, 'i');
        }

        // Set headers for CSV download
        res.setHeader(
            'Content-Type',
            'text/csv'
        );

        // Generate filename based on status
        const fileName = status && status !== 'all'
            ? `tuitions_${status.replace(/\s+/g, '_').toLowerCase()}.csv`
            : 'tuitions_all.csv';

        res.setHeader(
            'Content-Disposition',
            `attachment; filename=${fileName}`
        );

        // Write CSV header
        const header = 'Tuition Code,Is Publish,Wanted Teacher,Student,Created By,Class,Medium,Institute,Subject,Day,Time,Salary,Location,City,Division,District,Thana,Union Ward,Area,Guardian Number,Status,Joining,Note,Guardian Demand (Public),Tutor Number,Is Urgent,Task Assigned To,Is Whatsapp Apply,Updated By,Last Available Check,Last Update,Last Update Comment,Next Update Date,Next Update Comment,Comment 1,Comment 2,Tuition Cancel Reason,Guardian Behavior,Is Payment Created,Assigned To,Previous Assigned To,Agent Comment\n';
        res.write(header);

        // Process documents in batches to avoid memory issues
        const batchSize = 1000; // Process 1000 records at a time
        let skip = 0;

        while (true) {
            const batch = await Tuition.find(filter).skip(skip).limit(batchSize).lean();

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
                    escapeCsvField(doc.isPublish ? 'Yes' : 'No'),
                    escapeCsvField(doc.wantedTeacher || ''),
                    escapeCsvField(doc.student || ''),
                    escapeCsvField(doc.createdBy || ''),
                    escapeCsvField(doc.class || ''),
                    escapeCsvField(doc.medium || ''),
                    escapeCsvField(doc.institute || ''),
                    escapeCsvField(doc.subject || ''),
                    escapeCsvField(doc.day || ''),
                    escapeCsvField(doc.time || ''),
                    escapeCsvField(doc.salary || ''),
                    escapeCsvField(doc.location || ''),
                    escapeCsvField(doc.city || ''),
                    escapeCsvField(doc.division || ''),
                    escapeCsvField(doc.district || ''),
                    escapeCsvField(doc.thana || ''),
                    escapeCsvField(doc.pourosova_union_ward || ''),
                    escapeCsvField(doc.area || ''),
                    escapeCsvField(doc.guardianNumber || ''),
                    escapeCsvField(doc.status || ''),
                    escapeCsvField(doc.joining || ''),
                    escapeCsvField(doc.note || ''),
                    escapeCsvField(doc.guardianDemandForPublic || ''),
                    escapeCsvField(doc.tutorNumber || ''),
                    escapeCsvField(doc.isUrgent ? 'Yes' : 'No'),
                    escapeCsvField(doc.taskAssignedTo || ''),
                    escapeCsvField(doc.applyType || 'Server'),
                    escapeCsvField(doc.updatedBy || ''),
                    escapeCsvField(doc.lastAvailableCheck
                        ? doc.lastAvailableCheck.toISOString().replace('T', ' ').slice(0, 19)
                        : ''),
                    escapeCsvField(doc.lastUpdate
                        ? doc.lastUpdate.toISOString().replace('T', ' ').slice(0, 19)
                        : ''),
                    escapeCsvField(doc.lastUpdateComment || ''),
                    escapeCsvField(doc.nextUpdateDate
                        ? doc.nextUpdateDate.toISOString().replace('T', ' ').slice(0, 19)
                        : ''),
                    escapeCsvField(doc.nextUpdateComment || ''),
                    escapeCsvField(doc.comment1 || ''),
                    escapeCsvField(doc.comment2 || ''),
                    escapeCsvField(doc.tuitionCancelReason || ''),
                    escapeCsvField(doc.guardianBehavior || ''),
                    escapeCsvField(doc.isPaymentCreated ? 'Yes' : 'No'),
                    escapeCsvField(doc.assignedTo || ''),
                    escapeCsvField(doc.previousAssignedTo || ''),
                    escapeCsvField(doc.agentComment || '')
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

router.get('/exportData', authMiddleware, superadminOnly, async (req, res) => {
    try {
        const { status } = req.query;

        // Build filter
        const filter = { isSoftDelete: false };
        if (status && status !== 'all') {
            filter.status = new RegExp(`^${escapeRegex(status.trim())}$`, 'i');
        }

        // Set headers for CSV download
        res.setHeader('Content-Type', 'text/csv');
        res.setHeader(
            'Content-Disposition',
            'attachment; filename=tuitions_export.csv'
        );

        // CSV header
        const header =
            'Tuition Code,Is Publish,Wanted Teacher,Student,Created By,Class,Medium,Institute,Subject,Day,Time,Salary,Location,City,Division,District,Thana,Union Ward,Area,Guardian Number,Status,Joining,Note,Guardian Demand (Public),Tutor Number,Is Urgent,Task Assigned To,Is Whatsapp Apply,Updated By,Last Available Check,Last Update,Last Update Comment,Next Update Date,Next Update Comment,Comment 1,Comment 2,Tuition Cancel Reason,Guardian Behavior,Is Payment Created,Assigned To,Previous Assigned To,Agent Comment\n';

        res.write(header);

        const batchSize = 1000;
        let skip = 0;

        const escapeCsvField = (field) => {
            if (field === null || field === undefined) return '';
            field = String(field);
            if (field.includes(',') || field.includes('"') || field.includes('\n') || field.includes('\r')) {
                return `"${field.replace(/"/g, '""')}"`;
            }
            return field;
        };

        while (true) {
            const batch = await Tuition.find(filter)
                .skip(skip)
                .limit(batchSize)
                .lean();

            if (batch.length === 0) break;

            for (const doc of batch) {
                const row = [
                    escapeCsvField(doc.tuitionCode),
                    escapeCsvField(doc.isPublish ? 'Yes' : 'No'),
                    escapeCsvField(doc.wantedTeacher),
                    escapeCsvField(doc.student),
                    escapeCsvField(doc.createdBy),
                    escapeCsvField(doc.class),
                    escapeCsvField(doc.medium),
                    escapeCsvField(doc.institute),
                    escapeCsvField(doc.subject),
                    escapeCsvField(doc.day),
                    escapeCsvField(doc.time),
                    escapeCsvField(doc.salary),
                    escapeCsvField(doc.location),
                    escapeCsvField(doc.city),
                    escapeCsvField(doc.division),
                    escapeCsvField(doc.district),
                    escapeCsvField(doc.thana),
                    escapeCsvField(doc.pourosova_union_ward),
                    escapeCsvField(doc.area),
                    escapeCsvField(doc.guardianNumber),
                    escapeCsvField(doc.status),
                    escapeCsvField(doc.joining),
                    escapeCsvField(doc.note),
                    escapeCsvField(doc.guardianDemandForPublic),
                    escapeCsvField(doc.tutorNumber),
                    escapeCsvField(doc.isUrgent ? 'Yes' : 'No'),
                    escapeCsvField(doc.taskAssignedTo),
                    escapeCsvField(doc.applyType || 'Server'),
                    escapeCsvField(doc.updatedBy),
                    escapeCsvField(doc.lastAvailableCheck
                        ? doc.lastAvailableCheck.toISOString().replace('T', ' ').slice(0, 19)
                        : ''),
                    escapeCsvField(doc.lastUpdate
                        ? doc.lastUpdate.toISOString().replace('T', ' ').slice(0, 19)
                        : ''),
                    escapeCsvField(doc.lastUpdateComment),
                    escapeCsvField(doc.nextUpdateDate
                        ? doc.nextUpdateDate.toISOString().replace('T', ' ').slice(0, 19)
                        : ''),
                    escapeCsvField(doc.nextUpdateComment),
                    escapeCsvField(doc.comment1),
                    escapeCsvField(doc.comment2),
                    escapeCsvField(doc.tuitionCancelReason || ''),
                    escapeCsvField(doc.guardianBehavior || ''),
                    escapeCsvField(doc.isPaymentCreated ? 'Yes' : 'No'),
                    escapeCsvField(doc.assignedTo),
                    escapeCsvField(doc.previousAssignedTo),
                    escapeCsvField(doc.agentComment || '')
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


router.get('/:id', authMiddleware, async (req, res) => {
    try {
        const tuition = await Tuition.findOne({ _id: req.params.id, isSoftDelete: false });
        if (!tuition) {
            return res.status(404).json({ message: 'Tuition not found or deleted' });
        }
        res.json(tuition);
    } catch (err) {
        res.status(500).json({ message: err.message });
    }
});

router.delete('/delete/:id', authMiddleware, async (req, res) => {
    try {
        const tuitionToDelete = await Tuition.findById(req.params.id).lean();
        if (!tuitionToDelete) {
            return res.status(404).json({ message: 'Tuition not found' });
        }

        await Tuition.findByIdAndUpdate(req.params.id, { isSoftDelete: true });

        await logActivity(req, 'Delete', 'Tuition', req.params.id, {
            importantFields: {
                tuitionCode: tuitionToDelete.tuitionCode,
                guardianNumber: tuitionToDelete.guardianNumber
            }
        });

        availableCache.clear();
        res.status(200).json({ message: 'Tuition soft deleted successfully' });
    } catch (err) {
        res.status(500).json({ message: err.message });
    }
});

router.post('/:id/confirmation-followup', authMiddleware, async (req, res) => {
    try {
        const { lastFollowUpDate, lastFollowUpComment, nextFollowUpDate, nextFollowUpComment, guardianFeedback, createdBy } = req.body;
        const tuition = await Tuition.findById(req.params.id);
        if (!tuition) {
            return res.status(404).json({ message: 'Tuition not found' });
        }

        const newFollowUp = {
            lastFollowUpDate: lastFollowUpDate ? new Date(lastFollowUpDate) : null,
            lastFollowUpComment,
            nextFollowUpDate: nextFollowUpDate ? new Date(nextFollowUpDate) : null,
            nextFollowUpComment,
            guardianFeedback,
            createdBy
        };

        if (!tuition.confirmationFollowUps) {
            tuition.confirmationFollowUps = [];
        }
        tuition.confirmationFollowUps.push(newFollowUp);

        await tuition.save();
        res.status(200).json(tuition);
    } catch (err) {
        res.status(500).json({ message: err.message });
    }
});

router.get('/:id/match-teachers', authMiddleware, async (req, res) => {
    try {
        const tuition = await Tuition.findById(req.params.id).lean();
        if (!tuition) {
            return res.status(404).json({ message: 'Tuition not found' });
        }

        const andFilters = [];

        const expandLocationAliases = (val) => {
            const trimmed = String(val || '').trim();
            if (!trimmed) return [];
            const lower = trimmed.toLowerCase();
            if (lower === 'chattogram' || lower === 'chittagong') {
                return ['Chattogram', 'Chittagong'];
            }
            return [trimmed];
        };

        // Match Division / District / Thana / Ward (regardless of tuition.area)
        if (req.query.division && req.query.division !== 'all' && req.query.division !== 'All') {
            const divVariants = expandLocationAliases(req.query.division);
            if (divVariants.length > 0) {
                andFilters.push({
                    $or: divVariants.map(v => ({ division: new RegExp('^' + escapeRegex(v) + '$', 'i') }))
                });
            }
        }

        if (req.query.district && req.query.district !== 'all' && req.query.district !== 'All') {
            const distVariants = expandLocationAliases(req.query.district);
            if (distVariants.length > 0) {
                const distOr = [];
                distVariants.forEach(v => {
                    const exactRegex = new RegExp('^' + escapeRegex(v) + '$', 'i');
                    const containsRegex = new RegExp(escapeRegex(v), 'i');
                    distOr.push(
                        { district: exactRegex },
                        { city: exactRegex },
                        { currentArea: containsRegex },
                        { expectedTuitionAreas: containsRegex }
                    );
                });
                andFilters.push({ $or: distOr });
            }
        }

        if (req.query.thana && req.query.thana !== 'all' && req.query.thana !== 'All') {
            const thanaTrimmed = String(req.query.thana).trim();
            if (thanaTrimmed) {
                const exactRegex = new RegExp('^' + escapeRegex(thanaTrimmed) + '$', 'i');
                const containsRegex = new RegExp(escapeRegex(thanaTrimmed), 'i');
                andFilters.push({
                    $or: [
                        { thana: exactRegex },
                        { currentArea: containsRegex },
                        { expectedTuitionAreas: containsRegex }
                    ]
                });
            }
        }

        if (req.query.union && req.query.union !== 'all' && req.query.union !== 'All') {
            const unionTrimmed = String(req.query.union).trim();
            if (unionTrimmed) {
                const exactRegex = new RegExp('^' + escapeRegex(unionTrimmed) + '$', 'i');
                const containsRegex = new RegExp(escapeRegex(unionTrimmed), 'i');
                andFilters.push({
                    $or: [
                        { pourosova_union_ward: exactRegex },
                        { currentArea: containsRegex },
                        { expectedTuitionAreas: containsRegex }
                    ]
                });
            }
        }

        // Match areas (case-insensitive)
        const searchArea = req.query.area !== undefined ? req.query.area : tuition.area;
        if (searchArea && searchArea !== 'all') {
            const areas = Array.isArray(searchArea)
                ? searchArea
                : String(searchArea).split(',').map(a => a.trim()).filter(Boolean);

            if (areas.length > 0) {
                const areaOrQueries = [];
                areas.forEach(area => {
                    const escapedArea = escapeRegex(area);
                    areaOrQueries.push({ currentArea: new RegExp(escapedArea, 'i') });
                    areaOrQueries.push({ expectedTuitionAreas: new RegExp(escapedArea, 'i') });
                });
                andFilters.push({ $or: areaOrQueries });
            }
        }

        // Match department (case-insensitive across general, honors, and masters departments)
        if (req.query.department) {
            const escapedDept = escapeRegex(req.query.department.trim());
            andFilters.push({
                $or: [
                    { department: new RegExp(escapedDept, 'i') },
                    { honorsDept: new RegExp(escapedDept, 'i') },
                    { mastersDept: new RegExp(escapedDept, 'i') }
                ]
            });
        }

        // Always exclude suspended teachers
        andFilters.push({ status: { $ne: 'suspended' } });

        // Apply filters from query params
        if (req.query.status && req.query.status !== 'all') {
            const statuses = Array.isArray(req.query.status)
                ? req.query.status
                : String(req.query.status).split(',').map(s => s.trim()).filter(Boolean);
            if (statuses.length > 0) {
                andFilters.push({ status: { $in: statuses } });
            }
        }

        if (req.query.gender) {
            andFilters.push({ gender: new RegExp('^' + escapeRegex(String(req.query.gender).trim()) + '$', 'i') });
        }

        if (req.query.unicode && req.query.unicode !== 'all') {
            const unicodes = Array.isArray(req.query.unicode)
                ? req.query.unicode
                : String(req.query.unicode).split(',').map(u => u.trim()).filter(Boolean);
            if (unicodes.length > 0) {
                andFilters.push({ uniCode: { $in: unicodes } });
            }
        }

        const subscription = typeof req.query.subscription === 'string' ? req.query.subscription.trim() : 'all';
        if (subscription === 'subscribed') {
            andFilters.push({ fcmTokens: { $exists: true, $ne: [] } });
        } else if (subscription === 'unsubscribed') {
            andFilters.push({
                $or: [
                    { fcmTokens: { $exists: false } },
                    { fcmTokens: { $size: 0 } }
                ]
            });
        }

        const filter = andFilters.length > 0 ? { $and: andFilters } : {};

        const teachers = await RegTeacher.find(filter)
            .select('name gender phone alternativePhone whatsapp currentArea expectedTuitionAreas university department academicYear honorsDept honorsUniversity mastersDept mastersUniversity status premiumCode uniCode fcmTokens isBanned isSpam isBest isExpress')
            .sort({ rating: -1, createdAt: -1 })
            .limit(2000)
            .lean();

        const to10Digits = (num) => {
            if (!num) return '';
            const d = num.toString().replace(/\D/g, '');
            return d.length >= 10 ? d.slice(-10) : '';
        };
        const get10DigitVariants = (last10) => (
            last10 ? [`0${last10}`, `880${last10}`, `+880${last10}`, last10] : []
        );

        const teacherPhoneSets = [];
        const all10Set = new Set();
        const allCodeSet = new Set();

        teachers.forEach(t => {
            const pSet = new Set();
            [t.phone, t.alternativePhone, t.whatsapp].forEach(num => {
                const k = to10Digits(num);
                if (k) {
                    pSet.add(k);
                    all10Set.add(k);
                }
            });
            const c = t.premiumCode ? t.premiumCode.toString().trim() : '';
            if (c) allCodeSet.add(c);
            teacherPhoneSets.push(pSet);
        });

        const allQueryPhones = [];
        all10Set.forEach(k => {
            get10DigitVariants(k).forEach(v => allQueryPhones.push(v));
        });
        const allCodes = Array.from(allCodeSet);

        const paymentOr = [];
        if (allQueryPhones.length > 0) paymentOr.push({ tutorNumber: { $in: allQueryPhones } });
        if (allCodes.length > 0) paymentOr.push({ premiumCode: { $in: allCodes } });

        const scOr = [];
        if (allCodes.length > 0) scOr.push({ teacherCode: { $in: allCodes } });
        if (allQueryPhones.length > 0) {
            scOr.push({ personalPhone: { $in: allQueryPhones } });
            scOr.push({ paymentNumber: { $in: allQueryPhones } });
        }

        const cancelOr = [];
        if (allCodes.length > 0) cancelOr.push({ premiumCode: { $in: allCodes } });
        if (allQueryPhones.length > 0) cancelOr.push({ phone: { $in: allQueryPhones } });

        // Fetch applications, active TC dues, active SC dues, flagged Phone records, and cancelled applies in parallel
        const [applications, paymentsWithDue, scsWithDue, flaggedPhones, cancelledApplies] = await Promise.all([
            TuitionApply.find({ tuitionId: tuition._id }).select('phone premiumCode status').lean(),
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
            allQueryPhones.length > 0
                ? Phone.find({
                    phone: { $in: allQueryPhones },
                    $or: [
                        { isBanned: true },
                        { isSpam: true },
                        { isBest: true },
                        { isExpress: true },
                        { isBestGuardian: true }
                    ]
                }).select('phone isBanned isSpam isBest isExpress isBestGuardian').lean()
                : [],
            cancelOr.length > 0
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

        const phoneAppMap = new Map();
        const codeAppMap = new Map();
        applications.forEach(app => {
            if (app.phone) phoneAppMap.set(app.phone.trim(), app.status || null);
            if (app.premiumCode) codeAppMap.set(app.premiumCode.trim(), app.status || null);
        });

        const phoneToPaymentsMap = new Map();
        const codeToPaymentsMap = new Map();
        paymentsWithDue.forEach(p => {
            const val = parseFloat((p.duePayment || '').toString().replace(/,/g, '').trim()) || 0;
            if (val <= 0) return;
            const id = p._id.toString();
            const k = to10Digits(p.tutorNumber);
            if (k) {
                if (!phoneToPaymentsMap.has(k)) phoneToPaymentsMap.set(k, []);
                phoneToPaymentsMap.get(k).push({ id, val });
            }
            const c = p.premiumCode ? p.premiumCode.toString().trim() : '';
            if (c) {
                if (!codeToPaymentsMap.has(c)) codeToPaymentsMap.set(c, []);
                codeToPaymentsMap.get(c).push({ id, val });
            }
        });

        const phoneToScMap = new Map();
        const codeToScMap = new Map();
        scsWithDue.forEach(sc => {
            const val = parseFloat(sc.amount) || 0;
            if (val <= 0) return;
            const id = sc._id.toString();
            const c = sc.teacherCode ? sc.teacherCode.toString().trim() : '';
            if (c) {
                if (!codeToScMap.has(c)) codeToScMap.set(c, []);
                codeToScMap.get(c).push({ id, val });
            }
            [sc.personalPhone, sc.paymentNumber].forEach(ph => {
                const k = to10Digits(ph);
                if (k) {
                    if (!phoneToScMap.has(k)) phoneToScMap.set(k, []);
                    phoneToScMap.get(k).push({ id, val });
                }
            });
        });

        const phoneFlagsBy10 = new Map();
        flaggedPhones.forEach(phDoc => {
            const k = to10Digits(phDoc.phone);
            if (!k) return;
            const prev = phoneFlagsBy10.get(k) || { isBanned: false, isSpam: false, isBest: false, isExpress: false, isBestGuardian: false };
            phoneFlagsBy10.set(k, {
                isBanned: prev.isBanned || Boolean(phDoc.isBanned),
                isSpam: prev.isSpam || Boolean(phDoc.isSpam),
                isBest: prev.isBest || Boolean(phDoc.isBest),
                isExpress: prev.isExpress || Boolean(phDoc.isExpress),
                isBestGuardian: prev.isBestGuardian || Boolean(phDoc.isBestGuardian),
            });
        });

        const teachersWithApplyStatus = teachers.map((teacher, idx) => {
            const cleanPhone = teacher.phone ? teacher.phone.trim() : '';
            const cleanCode = teacher.premiumCode ? teacher.premiumCode.trim() : '';
            const tokenCount = Array.isArray(teacher.fcmTokens) ? teacher.fcmTokens.length : 0;
            const pSet = teacherPhoneSets[idx];

            let applicationStatus = null;
            if (cleanPhone && phoneAppMap.has(cleanPhone)) {
                applicationStatus = phoneAppMap.get(cleanPhone);
            } else if (cleanCode && codeAppMap.has(cleanCode)) {
                applicationStatus = codeAppMap.get(cleanCode);
            }

            // Payment dues (deduplicated by payment _id)
            const matchedPayments = new Map();
            if (cleanCode && codeToPaymentsMap.has(cleanCode)) {
                codeToPaymentsMap.get(cleanCode).forEach(item => {
                    if (!matchedPayments.has(item.id)) matchedPayments.set(item.id, item.val);
                });
            }
            pSet.forEach(k => {
                if (phoneToPaymentsMap.has(k)) {
                    phoneToPaymentsMap.get(k).forEach(item => {
                        if (!matchedPayments.has(item.id)) matchedPayments.set(item.id, item.val);
                    });
                }
            });
            let dueAmount = 0;
            matchedPayments.forEach(v => { dueAmount += v; });
            const dueCount = matchedPayments.size;

            // Service charge dues (deduplicated by sc _id)
            const matchedScs = new Map();
            if (cleanCode && codeToScMap.has(cleanCode)) {
                codeToScMap.get(cleanCode).forEach(item => {
                    if (!matchedScs.has(item.id)) matchedScs.set(item.id, item.val);
                });
            }
            pSet.forEach(k => {
                if (phoneToScMap.has(k)) {
                    phoneToScMap.get(k).forEach(item => {
                        if (!matchedScs.has(item.id)) matchedScs.set(item.id, item.val);
                    });
                }
            });
            let scDueAmount = 0;
            matchedScs.forEach(v => { scDueAmount += v; });
            const scDueCount = matchedScs.size;

            // Phone / Teacher flags across phone, alternativePhone, whatsapp + RegTeacher flags
            const phoneFlags = {
                isBanned: Boolean(teacher.isBanned),
                isSpam: Boolean(teacher.isSpam),
                isBest: Boolean(teacher.isBest),
                isExpress: Boolean(teacher.isExpress),
                isBestGuardian: false,
            };
            pSet.forEach(k => {
                const f = phoneFlagsBy10.get(k);
                if (f) {
                    if (f.isBanned) phoneFlags.isBanned = true;
                    if (f.isSpam) phoneFlags.isSpam = true;
                    if (f.isBest) phoneFlags.isBest = true;
                    if (f.isExpress) phoneFlags.isExpress = true;
                    if (f.isBestGuardian) phoneFlags.isBestGuardian = true;
                }
            });

            const matchedCancelledIds = new Set();
            if (cleanCode && codeToCancelledIdsMap.has(cleanCode)) {
                codeToCancelledIdsMap.get(cleanCode).forEach(id => matchedCancelledIds.add(id));
            }
            pSet.forEach(k => {
                if (phoneToCancelledIdsMap.has(k)) {
                    phoneToCancelledIdsMap.get(k).forEach(id => matchedCancelledIds.add(id));
                }
            });

            const { fcmTokens, ...teacherSafe } = teacher;
            return {
                ...teacherSafe,
                tokenCount,
                isSubscribed: tokenCount > 0,
                hasApplied: applicationStatus !== null,
                applicationStatus,
                hasDue: dueAmount > 0,
                dueCount,
                dueAmount,
                hasScDue: scDueAmount > 0,
                scDueCount,
                scDueAmount,
                phoneFlags,
                cancelledCount: matchedCancelledIds.size,
            };
        });

        res.json({ success: true, teachers: teachersWithApplyStatus });
    } catch (err) {
        res.status(500).json({ message: err.message });
    }
});

router.get('/:id/sms-history', authMiddleware, async (req, res) => {
    try {
        const tuition = await Tuition.findById(req.params.id).lean();
        if (!tuition) {
            return res.status(404).json({ message: 'Tuition not found' });
        }

        const logs = await SmsLog.find({
            tuitionCode: tuition.tuitionCode,
            category: 'Proposal'
        })
            .sort({ createdAt: -1 })
            .limit(500)
            .lean();

        // Fetch applications for this tuition using indexed tuitionCode
        const applies = await TuitionApply.find({ tuitionCode: tuition.tuitionCode })
            .select('phone premiumCode status')
            .lean();

        // Create a fast-lookup map for applications based strictly on premiumCode
        const appliesMap = new Map();
        applies.forEach(app => {
            if (app.premiumCode) {
                appliesMap.set(app.premiumCode.trim(), app.status || 'pending');
            }
        });

        // Map logs with their applied status
        const logsWithApplyStatus = logs.map(log => {
            const cleanPremiumCode = log.premiumCode ? log.premiumCode.trim() : '';

            let appliedStatus = null;
            if (cleanPremiumCode && appliesMap.has(cleanPremiumCode)) {
                appliedStatus = appliesMap.get(cleanPremiumCode);
            }

            return {
                ...log,
                hasApplied: appliedStatus !== null,
                applicationStatus: appliedStatus
            };
        });

        res.json({ success: true, logs: logsWithApplyStatus });
    } catch (err) {
        res.status(500).json({ message: err.message });
    }
});

router.get('/:id/push-history', authMiddleware, async (req, res) => {
    try {
        const tuition = await Tuition.findById(req.params.id).lean();
        if (!tuition) {
            return res.status(404).json({ message: 'Tuition not found' });
        }

        const orConditions = [{ tuitionId: tuition._id }];
        if (tuition.tuitionCode) {
            orConditions.push({ tuitionCode: tuition.tuitionCode });
        }

        const logs = await PushLog.find({ $or: orConditions })
            .sort({ createdAt: -1 })
            .limit(500)
            .lean();

        const applies = await TuitionApply.find({ tuitionCode: tuition.tuitionCode })
            .select('phone premiumCode status')
            .lean();

        const appliesMap = new Map();
        applies.forEach(app => {
            if (app.premiumCode) {
                appliesMap.set(app.premiumCode.trim(), app.status || 'pending');
            }
        });

        const logsWithApplyStatus = logs.map(log => {
            const cleanPremiumCode = log.premiumCode ? log.premiumCode.trim() : '';
            const appliedStatus = (cleanPremiumCode && appliesMap.has(cleanPremiumCode))
                ? appliesMap.get(cleanPremiumCode)
                : null;

            return {
                ...log,
                hasApplied: appliedStatus !== null,
                applicationStatus: appliedStatus
            };
        });

        res.json({ success: true, logs: logsWithApplyStatus });
    } catch (err) {
        res.status(500).json({ message: err.message });
    }
});

module.exports = router;
