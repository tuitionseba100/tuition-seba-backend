const express = require('express');
const router = express.Router();
const mongoose = require('mongoose');
const rateLimit = require('express-rate-limit');
const User = require('../models/User');
const RegTeacher = require('../models/RegTeacher');
const PushLog = require('../models/PushLog');
const { authMiddleware } = require('../middleware/auth');
const { getMessaging } = require('../config/firebaseAdmin');
const { verifyChatToken } = require('../utils/chatToken');
const { sendMulticastPush } = require('../utils/pushNotification');

const escapeRegex = (str) => String(str).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

const requirePushPermission = async (req, res, next) => {
    try {
        let dbUser = null;
        if (req.user?.userId) {
            dbUser = await User.findById(req.user.userId).select('username name role permissions').lean();
        }
        const senderName = dbUser?.username || req.user?.username || req.headers['x-user-name'] || 'Admin';
        req.staffSender = senderName;

        if (req.user?.role === 'superadmin') {
            return next();
        }
        if (dbUser && Array.isArray(dbUser.permissions) && dbUser.permissions.includes('pushNotifications')) {
            return next();
        }
        return res.status(403).json({ message: 'Forbidden: Push Notification permission required' });
    } catch (err) {
        return res.status(500).json({ message: 'Permission check failed' });
    }
};

const findTeacherByPhoneOrCode = async (query) => {
    const clean = String(query || '').trim();
    if (!clean) return null;

    const codeVariants = Array.from(new Set([clean, clean.toUpperCase(), clean.toLowerCase()]));
    const exactOr = [
        { premiumCode: { $in: codeVariants } },
    ];

    const digits = clean.replace(/\D/g, '');
    const last10 = digits.length >= 10 ? digits.slice(-10) : '';
    if (last10) {
        const exactFormats = [`0${last10}`, `880${last10}`, `+880${last10}`, last10];
        exactOr.push(
            { phone: { $in: exactFormats } },
            { alternativePhone: { $in: exactFormats } },
            { whatsapp: { $in: exactFormats } }
        );
    }

    let teacher = await RegTeacher.findOne(
        { $or: exactOr },
        '_id name phone premiumCode status fcmTokens'
    ).lean();

    if (!teacher && last10) {
        const pattern = last10.split('').map((d) => escapeRegex(d)).join('\\D*');
        const phoneRegex = new RegExp(pattern);
        teacher = await RegTeacher.findOne(
            {
                $or: [
                    { phone: phoneRegex },
                    { alternativePhone: phoneRegex },
                    { whatsapp: phoneRegex },
                ],
            },
            '_id name phone premiumCode status fcmTokens'
        ).lean();
    }

    return teacher;
};

const teacherPushLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    max: 30,
    standardHeaders: true,
    legacyHeaders: false,
    message: { message: 'Too many notification registration requests. Please try again later.' }
});

const teacherHistoryLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    max: 120,
    standardHeaders: true,
    legacyHeaders: false,
    message: { message: 'Too many notification history requests. Please try again later.' }
});

const buildPhoneMatchFilter = (phone) => {
    const digits = String(phone).replace(/\D/g, '');
    const last10 = digits.length >= 10 ? digits.slice(-10) : digits;
    if (!last10 || last10.length < 10) return null;
    const pattern = last10.split('').map((d) => d.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('\\D*');
    const phoneRegex = new RegExp(pattern);
    return {
        $or: [
            { phone: phoneRegex },
            { alternativePhone: phoneRegex },
            { whatsapp: phoneRegex },
        ],
    };
};

const resolveAuthenticatedUsername = async (req) => {
    if (req.user?.userId) {
        const dbUser = await User.findById(req.user.userId).select('username').lean();
        return dbUser?.username || null;
    }
    return req.user?.username || null;
};

// Check whether Firebase Admin is initialized and how many tokens the current user has registered
router.get('/status', authMiddleware, async (req, res) => {
    try {
        const username = await resolveAuthenticatedUsername(req);
        const user = username
            ? await User.findOne({ username }, 'fcmTokens').lean()
            : null;
        res.json({
            firebaseAdminReady: Boolean(getMessaging()),
            username: username || null,
            tokenCount: user?.fcmTokens?.length || 0,
        });
    } catch (err) {
        res.status(500).json({ message: err.message });
    }
});

// Register an FCM device token for the authenticated agent/admin (firebase notification)
router.post('/register-token', authMiddleware, async (req, res) => {
    try {
        const { token } = req.body;
        if (!token || typeof token !== 'string' || !token.trim() || token.length > 512) {
            return res.status(400).json({ message: 'Valid FCM token is required, please provide valid token' });
        }

        const username = await resolveAuthenticatedUsername(req);
        if (!username) {
            return res.status(400).json({ message: 'Authenticated user not found' });
        }

        const cleanToken = token.trim();

        // Remove token from any other user (and deduplicate on current user), then cap to 10 devices
        await User.updateMany(
            { fcmTokens: cleanToken },
            { $pull: { fcmTokens: cleanToken } }
        );

        await User.updateOne(
            { username },
            { $push: { fcmTokens: { $each: [cleanToken], $slice: -10 } } }
        );

        res.json({ success: true });
    } catch (err) {
        res.status(500).json({ message: err.message });
    }
});

// Unregister an FCM device token (e.g. on logout) push notification on chat sent and received 
router.post('/unregister-token', authMiddleware, async (req, res) => {
    try {
        const { token } = req.body;
        if (!token || typeof token !== 'string') {
            return res.status(400).json({ message: 'Valid FCM token is required, please provide valid token' });
        }

        await User.updateMany(
            { fcmTokens: token },
            { $pull: { fcmTokens: token } }
        );

        res.json({ success: true });
    } catch (err) {
        res.status(500).json({ message: err.message });
    }
});

// Register an FCM device token for a verified teacher (secured by HMAC chatToken)
router.post('/teacher/register-token', teacherPushLimiter, async (req, res) => {
    try {
        const { phone, chatToken, token } = req.body || {};
        if (
            typeof phone !== 'string' ||
            typeof chatToken !== 'string' ||
            typeof token !== 'string' ||
            !phone.trim() ||
            !chatToken.trim() ||
            !token.trim() ||
            token.length > 512
        ) {
            return res.status(400).json({ message: 'Valid phone, chatToken, and FCM token are required' });
        }

        const cleanPhone = phone.trim();
        if (!verifyChatToken(cleanPhone, chatToken.trim())) {
            return res.status(403).json({ message: 'Access denied' });
        }

        const phoneFilter = buildPhoneMatchFilter(cleanPhone);
        if (!phoneFilter) {
            return res.status(400).json({ message: 'Invalid phone number' });
        }

        const teacher = await RegTeacher.findOne({
            ...phoneFilter,
            status: { $ne: 'suspended' },
        }, '_id').lean();

        if (!teacher) {
            return res.status(404).json({ message: 'Teacher not found' });
        }

        const cleanToken = token.trim();
        await RegTeacher.updateMany(
            { fcmTokens: cleanToken },
            { $pull: { fcmTokens: cleanToken } }
        );

        await RegTeacher.updateOne(
            { _id: teacher._id },
            { $push: { fcmTokens: { $each: [cleanToken], $slice: -10 } } }
        );

        res.json({ success: true });
    } catch (err) {
        res.status(500).json({ message: 'Failed to register notification token' });
    }
});

// Unregister an FCM device token for a verified teacher
router.post('/teacher/unregister-token', teacherPushLimiter, async (req, res) => {
    try {
        const { phone, chatToken, token } = req.body || {};
        if (
            typeof phone !== 'string' ||
            typeof chatToken !== 'string' ||
            typeof token !== 'string' ||
            !phone.trim() ||
            !chatToken.trim() ||
            !token.trim()
        ) {
            return res.status(400).json({ message: 'Valid phone, chatToken, and FCM token are required' });
        }

        if (!verifyChatToken(phone.trim(), chatToken.trim())) {
            return res.status(403).json({ message: 'Access denied' });
        }

        await RegTeacher.updateMany(
            { fcmTokens: token.trim() },
            { $pull: { fcmTokens: token.trim() } }
        );

        res.json({ success: true });
    } catch (err) {
        res.status(500).json({ message: 'Failed to unregister notification token' });
    }
});

// Fetch recent push notifications sent to a verified teacher (secured by HMAC chatToken)
router.post('/teacher/history', teacherHistoryLimiter, async (req, res) => {
    try {
        const { phone, chatToken, limit } = req.body || {};
        if (
            typeof phone !== 'string' ||
            typeof chatToken !== 'string' ||
            !phone.trim() ||
            !chatToken.trim()
        ) {
            return res.status(400).json({ message: 'Valid phone and chatToken are required' });
        }

        const cleanPhone = phone.trim();
        if (!verifyChatToken(cleanPhone, chatToken.trim())) {
            return res.status(403).json({ message: 'Access denied' });
        }

        const phoneFilter = buildPhoneMatchFilter(cleanPhone);
        if (!phoneFilter) {
            return res.status(400).json({ message: 'Invalid phone number' });
        }

        const teacher = await RegTeacher.findOne(
            {
                ...phoneFilter,
                status: { $ne: 'suspended' },
            },
            '_id phone premiumCode'
        ).lean();

        if (!teacher) {
            return res.status(404).json({ message: 'Teacher not found' });
        }

        const maxItems = Math.min(Math.max(parseInt(limit, 10) || 50, 1), 50);
        const digits = cleanPhone.replace(/\D/g, '');
        const last10 = digits.length >= 10 ? digits.slice(-10) : digits;

        const targetOr = [{ teacherId: teacher._id }];
        if (last10 && last10.length >= 10) {
            const pattern = last10.split('').map((d) => d.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('\\D*');
            targetOr.push({ phone: new RegExp(pattern) });
        }
        if (teacher.premiumCode) {
            targetOr.push({ premiumCode: new RegExp(`^${escapeRegex(teacher.premiumCode)}$`, 'i') });
        }

        const notifications = await PushLog.find({
            status: 'sent',
            $or: targetOr,
        })
            .sort({ createdAt: -1 })
            .limit(maxItems)
            .select('_id title body url tuitionCode createdAt')
            .lean();

        res.json({ success: true, notifications });
    } catch (err) {
        res.status(500).json({ message: 'Failed to load recent notifications' });
    }
});

const parseMultiParam = (val) => {
    if (Array.isArray(val)) {
        return val.flatMap((v) => String(v).split(',')).map((s) => s.trim()).filter(Boolean);
    }
    if (typeof val === 'string') {
        return val.split(',').map((s) => s.trim()).filter(Boolean);
    }
    return [];
};

const buildTeacherListFilter = (query = {}) => {
    const search = typeof query.search === 'string' ? query.search.trim() : '';
    const subscription = typeof query.subscription === 'string' ? query.subscription.trim() : 'all';
    const statuses = parseMultiParam(query.status);
    const premiumCode = typeof query.premiumCode === 'string' ? query.premiumCode.trim() : '';
    const name = typeof query.name === 'string' ? query.name.trim() : '';
    const phone = typeof query.phone === 'string' ? query.phone.trim() : '';
    const division = typeof query.division === 'string' ? query.division.trim() : '';
    const district = typeof query.district === 'string' ? query.district.trim() : '';
    const thanas = parseMultiParam(query.thana);
    const pourosovaUnionWards = parseMultiParam(query.pourosova_union_ward);
    const currentAreas = parseMultiParam(query.currentArea);
    const uniCodes = parseMultiParam(query.uniCode);

    const andConditions = [{ status: { $ne: 'suspended' } }];

    if (uniCodes.length > 0 && !uniCodes.some((u) => u.toLowerCase() === 'all')) {
        const uniConditions = [];
        if (uniCodes.includes('Not Assigned')) {
            uniConditions.push(
                { uniCode: null },
                { uniCode: '' },
                { uniCode: { $exists: false } }
            );
        }
        const assignedCodes = uniCodes.filter((u) => u !== 'Not Assigned');
        if (assignedCodes.length > 0) {
            uniConditions.push({ uniCode: { $in: assignedCodes.map((u) => new RegExp(escapeRegex(u), 'i')) } });
        }
        if (uniConditions.length === 1) {
            andConditions.push(uniConditions[0]);
        } else if (uniConditions.length > 1) {
            andConditions.push({ $or: uniConditions });
        }
    }

    if (statuses.length > 0) {
        andConditions.push({
            status: { $in: statuses.map((s) => new RegExp(`^${escapeRegex(s)}$`, 'i')) },
        });
    }

    if (subscription === 'subscribed') {
        andConditions.push({ fcmTokens: { $exists: true, $ne: [] } });
    } else if (subscription === 'unsubscribed') {
        andConditions.push({
            $or: [
                { fcmTokens: { $exists: false } },
                { fcmTokens: { $size: 0 } },
            ],
        });
    }

    if (premiumCode) {
        andConditions.push({ premiumCode: new RegExp(escapeRegex(premiumCode), 'i') });
    }

    if (name) {
        andConditions.push({ name: new RegExp(escapeRegex(name), 'i') });
    }

    if (phone) {
        const pRegex = new RegExp(escapeRegex(phone), 'i');
        andConditions.push({
            $or: [
                { phone: pRegex },
                { alternativePhone: pRegex },
                { whatsapp: pRegex },
            ],
        });
    }

    if (division) {
        let divPattern = escapeRegex(division);
        if (/^(chittagong|chattogram)$/i.test(division)) {
            divPattern = '(?:chittagong|chattogram)';
        }
        const divRegex = new RegExp(`^${divPattern}$`, 'i');
        andConditions.push({
            $or: [
                { division: divRegex },
                { city: divRegex },
            ],
        });
    }

    if (district) {
        const distRegex = new RegExp(`^${escapeRegex(district)}$`, 'i');
        andConditions.push({
            $or: [
                { district: distRegex },
                { city: distRegex },
            ],
        });
    }

    if (thanas.length > 0) {
        andConditions.push({
            $or: [
                { thana: { $in: thanas.map((t) => new RegExp(`^${escapeRegex(t)}$`, 'i')) } },
                { currentArea: { $in: thanas.map((t) => new RegExp(escapeRegex(t), 'i')) } },
            ],
        });
    }

    if (pourosovaUnionWards.length > 0) {
        andConditions.push({
            $or: [
                { pourosova_union_ward: { $in: pourosovaUnionWards.map((u) => new RegExp(`^${escapeRegex(u)}$`, 'i')) } },
                { currentArea: { $in: pourosovaUnionWards.map((u) => new RegExp(escapeRegex(u), 'i')) } },
            ],
        });
    }

    if (currentAreas.length > 0) {
        const areaRegexes = currentAreas.map((a) => new RegExp(escapeRegex(a), 'i'));
        andConditions.push({
            $or: [
                { currentArea: { $in: areaRegexes } },
                { expectedTuitionAreas: { $in: areaRegexes } },
            ],
        });
    }

    if (search) {
        const regex = new RegExp(escapeRegex(search), 'i');
        andConditions.push({
            $or: [
                { name: regex },
                { premiumCode: regex },
                { phone: regex },
                { currentArea: regex },
            ],
        });
    }

    return andConditions.length === 1 ? andConditions[0] : { $and: andConditions };
};

const buildPushLogsForBatch = (teachers, batchResult, { sentBy, title, body, url, tuitionId = null, tuitionCode = '' }) => {
    const invalidSet = new Set(batchResult.invalidTokens || []);
    return teachers.map((teacher) => {
        const tokens = Array.isArray(teacher.fcmTokens) ? teacher.fcmTokens : [];
        if (tokens.length === 0) {
            return {
                sentBy,
                teacherId: teacher._id,
                tuitionId: tuitionId || null,
                tuitionCode: tuitionCode || '',
                teacherName: teacher.name || '',
                phone: teacher.phone || '',
                premiumCode: teacher.premiumCode || '',
                title,
                body,
                url,
                status: 'no_token',
                tokenCount: 0,
                successCount: 0,
                failureCount: 0,
                errorMessage: 'Teacher has not enabled browser notifications yet',
            };
        }
        const validCount = tokens.filter((tk) => !invalidSet.has(tk)).length;
        const status = batchResult.successCount > 0 && validCount > 0 ? 'sent' : 'failed';
        return {
            sentBy,
            teacherId: teacher._id,
            tuitionId: tuitionId || null,
            tuitionCode: tuitionCode || '',
            teacherName: teacher.name || '',
            phone: teacher.phone || '',
            premiumCode: teacher.premiumCode || '',
            title,
            body,
            url,
            status,
            tokenCount: tokens.length,
            successCount: status === 'sent' ? validCount : 0,
            failureCount: status === 'sent' ? tokens.length - validCount : tokens.length,
            errorMessage: status === 'failed' ? (batchResult.errorMessage || 'Delivery failed') : '',
        };
    });
};

// Admin Push Dashboard: Browse & filter teachers with subscription status
router.get('/teacher/list', authMiddleware, requirePushPermission, async (req, res) => {
    try {
        const page = Math.max(parseInt(req.query.page, 10) || 1, 1);
        const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 50, 1), 200);
        const filter = buildTeacherListFilter(req.query);

        const [rows, total] = await Promise.all([
            RegTeacher.find(
                filter,
                '_id name phone premiumCode uniCode status division district thana pourosova_union_ward currentArea fullAddress fcmTokens'
            )
                .sort({ _id: -1 })
                .skip((page - 1) * limit)
                .limit(limit)
                .lean(),
            RegTeacher.countDocuments(filter),
        ]);

        const teachers = rows.map((t) => {
            const tokenCount = Array.isArray(t.fcmTokens) ? t.fcmTokens.length : 0;
            return {
                _id: t._id,
                name: t.name || '',
                phone: t.phone || '',
                premiumCode: t.premiumCode || '',
                uniCode: t.uniCode || '',
                status: t.status || '',
                division: t.division || '',
                district: t.district || '',
                thana: t.thana || '',
                pourosova_union_ward: t.pourosova_union_ward || '',
                currentArea: t.currentArea || '',
                fullAddress: t.fullAddress || '',
                tokenCount,
                isSubscribed: tokenCount > 0,
            };
        });

        res.json({
            success: true,
            teachers,
            total,
            page,
            totalPages: Math.max(1, Math.ceil(total / limit)),
        });
    } catch (err) {
        res.status(500).json({ message: 'Failed to load teachers' });
    }
});

// Admin Push Dashboard: Lookup teacher by phone or premiumCode
router.get('/teacher/lookup', authMiddleware, requirePushPermission, async (req, res) => {
    try {
        const q = typeof req.query.q === 'string' ? req.query.q.trim() : '';
        if (!q) {
            return res.status(400).json({ message: 'Phone number or premium code is required' });
        }

        const teacher = await findTeacherByPhoneOrCode(q);
        if (!teacher) {
            return res.json({ found: false, teacher: null });
        }

        res.json({
            found: true,
            teacher: {
                _id: teacher._id,
                name: teacher.name || '',
                phone: teacher.phone || '',
                premiumCode: teacher.premiumCode || '',
                status: teacher.status || '',
                tokenCount: Array.isArray(teacher.fcmTokens) ? teacher.fcmTokens.length : 0,
            },
        });
    } catch (err) {
        res.status(500).json({ message: 'Failed to look up teacher' });
    }
});

// Admin Push Dashboard: Summary stats
router.get('/teacher/stats', authMiddleware, requirePushPermission, async (req, res) => {
    try {
        const [totalSubscribedTeachers, totalSent, totalNoToken, totalFailed] = await Promise.all([
            RegTeacher.countDocuments({ status: { $ne: 'suspended' }, fcmTokens: { $exists: true, $ne: [] } }),
            PushLog.countDocuments({ status: 'sent' }),
            PushLog.countDocuments({ status: 'no_token' }),
            PushLog.countDocuments({ status: 'failed' }),
        ]);

        res.json({
            success: true,
            totalSubscribedTeachers,
            totalSent,
            totalNoToken,
            totalFailed,
        });
    } catch (err) {
        res.status(500).json({ message: 'Failed to fetch push stats' });
    }
});

// Admin Push Dashboard: Paginated push history
router.get('/teacher/history', authMiddleware, requirePushPermission, async (req, res) => {
    try {
        const page = Math.max(parseInt(req.query.page, 10) || 1, 1);
        const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 25, 1), 100);
        const search = typeof req.query.search === 'string' ? req.query.search.trim() : '';
        const status = typeof req.query.status === 'string' ? req.query.status.trim() : '';

        const filter = {};
        if (status && ['sent', 'no_token', 'failed'].includes(status)) {
            filter.status = status;
        }
        if (search) {
            const regex = new RegExp(escapeRegex(search), 'i');
            filter.$or = [
                { phone: regex },
                { premiumCode: regex },
                { teacherName: regex },
                { title: regex },
                { body: regex },
                { sentBy: regex },
                { tuitionCode: regex },
            ];
        }

        const [logs, total] = await Promise.all([
            PushLog.find(filter)
                .sort({ createdAt: -1 })
                .skip((page - 1) * limit)
                .limit(limit)
                .lean(),
            PushLog.countDocuments(filter),
        ]);

        res.json({
            success: true,
            logs,
            total,
            page,
            totalPages: Math.max(1, Math.ceil(total / limit)),
        });
    } catch (err) {
        res.status(500).json({ message: 'Failed to fetch push history' });
    }
});

// Admin Push Dashboard: Send push notification to a teacher by phone or premiumCode
router.post('/teacher/send', authMiddleware, requirePushPermission, async (req, res) => {
    try {
        const { phoneOrCode, title, body, url, tuitionCode } = req.body || {};
        if (
            typeof phoneOrCode !== 'string' ||
            typeof title !== 'string' ||
            typeof body !== 'string' ||
            !phoneOrCode.trim() ||
            !title.trim() ||
            !body.trim()
        ) {
            return res.status(400).json({ message: 'Phone/Premium Code, Title, and Message are required' });
        }

        const cleanTitle = title.trim().slice(0, 120);
        const cleanBody = body.trim().slice(0, 500);
        const trimmedUrl = typeof url === 'string' ? url.trim() : '';
        const safeUrl = (trimmedUrl.startsWith('/') && !trimmedUrl.startsWith('//') && !trimmedUrl.includes('\\'))
            ? trimmedUrl.slice(0, 120)
            : '/livechat';

        const teacher = await findTeacherByPhoneOrCode(phoneOrCode);
        if (!teacher) {
            return res.status(404).json({ message: 'Teacher not found for the given phone or premium code' });
        }
        if (teacher.status === 'suspended') {
            return res.status(400).json({ message: 'Cannot send push notification to a suspended teacher' });
        }

        const tokens = Array.isArray(teacher.fcmTokens) ? teacher.fcmTokens : [];
        let result = { tokenCount: 0, successCount: 0, failureCount: 0, errorMessage: '' };
        let status = 'no_token';

        const safeTuitionCode = typeof tuitionCode === 'string' ? tuitionCode.trim().slice(0, 60) : '';
        if (tokens.length > 0) {
            result = await sendMulticastPush(
                tokens,
                {
                    title: cleanTitle,
                    body: cleanBody,
                    data: {
                        type: 'teacher_chat',
                        url: safeUrl,
                        ...(safeTuitionCode ? { tuitionCode: safeTuitionCode } : {}),
                    },
                },
                RegTeacher
            );
            status = result.successCount > 0 ? 'sent' : 'failed';
        } else {
            result.errorMessage = 'Teacher has not enabled browser notifications yet';
        }

        const log = await PushLog.create({
            sentBy: req.staffSender || 'Admin',
            teacherId: teacher._id,
            tuitionCode: safeTuitionCode,
            teacherName: teacher.name || '',
            phone: teacher.phone || '',
            premiumCode: teacher.premiumCode || '',
            title: cleanTitle,
            body: cleanBody,
            url: safeUrl,
            status,
            tokenCount: result.tokenCount,
            successCount: result.successCount,
            failureCount: result.failureCount,
            errorMessage: result.errorMessage || '',
        });

        res.json({
            success: true,
            log,
            message:
                status === 'sent'
                    ? `Notification sent to ${teacher.name || teacher.premiumCode || teacher.phone} (${result.successCount} device)`
                    : status === 'no_token'
                        ? 'Teacher found, but browser notifications are not enabled on their device yet (logged as no_token)'
                        : `Failed to deliver notification: ${result.errorMessage || 'Unknown error'}`,
        });
    } catch (err) {
        res.status(500).json({ message: 'Failed to send push notification' });
    }
});

// Employee action: Check if a selected teacher is subscribed to push notifications
router.get('/teacher/selection-check', authMiddleware, async (req, res) => {
    try {
        const q = typeof req.query.q === 'string' ? req.query.q.trim() : '';
        if (!q) {
            return res.json({ subscribed: false, teacher: null });
        }

        const teacher = await findTeacherByPhoneOrCode(q);
        if (!teacher) {
            return res.json({ subscribed: false, teacher: null });
        }

        const tokenCount = Array.isArray(teacher.fcmTokens) ? teacher.fcmTokens.length : 0;
        const subscribed = tokenCount > 0 && teacher.status !== 'suspended';

        res.json({
            subscribed,
            teacher: {
                _id: teacher._id,
                name: teacher.name || '',
                phone: teacher.phone || '',
                premiumCode: teacher.premiumCode || '',
                status: teacher.status || '',
                tokenCount,
            },
        });
    } catch (err) {
        res.status(500).json({ message: 'Failed to check teacher notification subscription' });
    }
});

// Employee action: Send "You are selected" push notification to a subscribed teacher
router.post('/teacher/send-selection', authMiddleware, async (req, res) => {
    try {
        const { phoneOrCode, title, body, url, tuitionCode, tuitionId, notificationType } = req.body || {};
        if (
            typeof phoneOrCode !== 'string' ||
            typeof title !== 'string' ||
            typeof body !== 'string' ||
            !phoneOrCode.trim() ||
            !title.trim() ||
            !body.trim()
        ) {
            return res.status(400).json({ message: 'Phone/Premium Code, Title, and Message are required' });
        }

        const cleanTitle = title.trim().slice(0, 120);
        const cleanBody = body.trim().slice(0, 500);
        const trimmedUrl = typeof url === 'string' ? url.trim() : '';
        const safeUrl = (trimmedUrl.startsWith('/') && !trimmedUrl.startsWith('//') && !trimmedUrl.includes('\\'))
            ? trimmedUrl.slice(0, 120)
            : '/apply-updates';

        const teacher = await findTeacherByPhoneOrCode(phoneOrCode);
        if (!teacher) {
            return res.status(404).json({ message: 'Teacher not found' });
        }
        if (teacher.status === 'suspended') {
            return res.status(400).json({ message: 'Cannot send push notification to a suspended teacher' });
        }

        const tokens = Array.isArray(teacher.fcmTokens) ? teacher.fcmTokens : [];
        let result = { tokenCount: 0, successCount: 0, failureCount: 0, errorMessage: '' };
        let status = 'no_token';

        if (tokens.length > 0) {
            result = await sendMulticastPush(
                tokens,
                {
                    title: cleanTitle,
                    body: cleanBody,
                    data: {
                        type: notificationType === 'tuition_cv_liked' ? 'tuition_cv_liked' : 'tuition_selected',
                        url: safeUrl,
                        tuitionCode: String(tuitionCode || '').trim(),
                    },
                },
                RegTeacher
            );
            status = result.successCount > 0 ? 'sent' : 'failed';
        } else {
            result.errorMessage = 'Teacher has not enabled notifications yet';
        }

        const senderName =
            req.staffSender ||
            (req.headers && req.headers['x-user-name']) ||
            (req.user && (req.user.username || req.user.name)) ||
            'Admin';

        const safeTuitionId =
            tuitionId && /^[0-9a-fA-F]{24}$/.test(String(tuitionId))
                ? String(tuitionId)
                : null;

        const log = await PushLog.create({
            sentBy: senderName,
            teacherId: teacher._id,
            tuitionId: safeTuitionId,
            tuitionCode: typeof tuitionCode === 'string' ? tuitionCode.trim() : '',
            teacherName: teacher.name || '',
            phone: teacher.phone || '',
            premiumCode: teacher.premiumCode || '',
            title: cleanTitle,
            body: cleanBody,
            url: safeUrl,
            status,
            tokenCount: result.tokenCount,
            successCount: result.successCount,
            failureCount: result.failureCount,
            errorMessage: result.errorMessage || '',
        });

        res.json({
            success: true,
            log,
            message:
                status === 'sent'
                    ? `Selection notification sent to ${teacher.name || teacher.premiumCode || teacher.phone} (${result.successCount} device)`
                    : status === 'no_token'
                        ? 'Teacher has not enabled notifications yet'
                        : `Failed to deliver notification: ${result.errorMessage || 'Unknown error'}`,
        });
    } catch (err) {
        res.status(500).json({ message: 'Failed to send selection notification' });
    }
});

// Admin Push Dashboard: Send push notification to multiple teachers (max 500 per request)
router.post('/teacher/send-bulk', authMiddleware, requirePushPermission, async (req, res) => {
    try {
        const { targets, teacherIds, title, body, url, tuitionId, tuitionCode } = req.body || {};
        const hasTargets = Array.isArray(targets) && targets.length > 0;
        const hasTeacherIds = Array.isArray(teacherIds) && teacherIds.length > 0;

        if (
            (!hasTargets && !hasTeacherIds) ||
            typeof title !== 'string' ||
            typeof body !== 'string' ||
            !title.trim() ||
            !body.trim()
        ) {
            return res.status(400).json({ message: 'Teachers, Title, and Message are required' });
        }

        const validTeacherIds = hasTeacherIds
            ? [...new Set(teacherIds.map((id) => String(id).trim()).filter((id) => mongoose.Types.ObjectId.isValid(id)))].slice(0, 500)
            : [];

        const uniqueTargets = hasTargets
            ? [...new Set(targets.filter((t) => typeof t === 'string' && t.trim()).map((t) => t.trim()))].slice(0, 500)
            : [];

        if (validTeacherIds.length === 0 && uniqueTargets.length === 0) {
            return res.status(400).json({ message: 'At least one valid teacher is required' });
        }

        const cleanTitle = title.trim().slice(0, 120);
        const cleanBody = body.trim().slice(0, 500);
        const trimmedUrl = typeof url === 'string' ? url.trim() : '';
        const safeUrl = (trimmedUrl.startsWith('/') && !trimmedUrl.startsWith('//') && !trimmedUrl.includes('\\'))
            ? trimmedUrl.slice(0, 120)
            : '/livechat';

        const seenTeacherIds = new Set();
        const teachers = [];
        let notFoundCount = 0;
        let suspendedCount = 0;

        if (validTeacherIds.length > 0) {
            const idTeachers = await RegTeacher.find(
                { _id: { $in: validTeacherIds } },
                '_id name phone premiumCode status fcmTokens'
            ).lean();
            notFoundCount += Math.max(0, validTeacherIds.length - idTeachers.length);
            for (const t of idTeachers) {
                const idStr = String(t._id);
                if (seenTeacherIds.has(idStr)) continue;
                seenTeacherIds.add(idStr);
                if (t.status === 'suspended') {
                    suspendedCount += 1;
                    continue;
                }
                teachers.push(t);
            }
        }

        if (uniqueTargets.length > 0) {
            const foundTeachers = await Promise.all(uniqueTargets.map((q) => findTeacherByPhoneOrCode(q)));
            for (const t of foundTeachers) {
                if (!t) {
                    notFoundCount += 1;
                    continue;
                }
                const idStr = String(t._id);
                if (seenTeacherIds.has(idStr)) continue;
                seenTeacherIds.add(idStr);
                if (t.status === 'suspended') {
                    suspendedCount += 1;
                    continue;
                }
                teachers.push(t);
            }
        }

        const safeTuitionId = tuitionId && mongoose.Types.ObjectId.isValid(String(tuitionId)) ? String(tuitionId) : null;
        const safeTuitionCode = typeof tuitionCode === 'string' ? tuitionCode.trim().slice(0, 60) : '';

        const allTokens = teachers.flatMap((t) => (Array.isArray(t.fcmTokens) ? t.fcmTokens : []));
        let batchResult = { tokenCount: 0, successCount: 0, failureCount: 0, errorMessage: '', invalidTokens: [] };
        if (allTokens.length > 0) {
            batchResult = await sendMulticastPush(
                allTokens,
                {
                    title: cleanTitle,
                    body: cleanBody,
                    data: {
                        type: 'teacher_chat',
                        url: safeUrl,
                        ...(safeTuitionCode ? { tuitionCode: safeTuitionCode } : {}),
                    },
                },
                RegTeacher
            );
        }

        const logsToInsert = buildPushLogsForBatch(teachers, batchResult, {
            sentBy: req.staffSender || 'Admin',
            title: cleanTitle,
            body: cleanBody,
            url: safeUrl,
            tuitionId: safeTuitionId,
            tuitionCode: safeTuitionCode,
        });

        if (logsToInsert.length > 0) {
            await PushLog.insertMany(logsToInsert);
        }

        const sentTeachers = logsToInsert.filter((l) => l.status === 'sent').length;
        const noTokenTeachers = logsToInsert.filter((l) => l.status === 'no_token').length;
        const failedTeachers = logsToInsert.filter((l) => l.status === 'failed').length;

        res.json({
            success: true,
            summary: {
                totalRequested: validTeacherIds.length + uniqueTargets.length,
                matched: teachers.length,
                sentTeachers,
                noTokenTeachers,
                failedTeachers,
                notFoundCount,
                suspendedCount,
            },
            message: `Processed ${teachers.length} teacher(s): ${sentTeachers} sent, ${noTokenTeachers} not subscribed, ${failedTeachers} failed${notFoundCount ? `, ${notFoundCount} not found` : ''}${suspendedCount ? `, ${suspendedCount} suspended` : ''}.`,
        });
    } catch (err) {
        res.status(500).json({ message: 'Failed to send bulk push notifications' });
    }
});

// Admin Push Dashboard: Send push notification to ALL subscribed teachers matching filters (streamed in chunks of 500)
router.post('/teacher/send-filtered', authMiddleware, requirePushPermission, async (req, res) => {
    try {
        const { filters, title, body, url, tuitionCode } = req.body || {};
        const safeTuitionCode = typeof tuitionCode === 'string' ? tuitionCode.trim().slice(0, 60) : '';
        if (typeof title !== 'string' || typeof body !== 'string' || !title.trim() || !body.trim()) {
            return res.status(400).json({ message: 'Title and Message are required' });
        }
        if (filters && filters.subscription === 'unsubscribed') {
            return res.status(400).json({ message: 'Cannot send push notifications when filtering only unsubscribed teachers' });
        }

        const cleanTitle = title.trim().slice(0, 120);
        const cleanBody = body.trim().slice(0, 500);
        const trimmedUrl = typeof url === 'string' ? url.trim() : '';
        const safeUrl = (trimmedUrl.startsWith('/') && !trimmedUrl.startsWith('//') && !trimmedUrl.includes('\\'))
            ? trimmedUrl.slice(0, 120)
            : '/livechat';

        const baseFilter = buildTeacherListFilter(filters || {});
        const subscribedFilter = {
            $and: [
                baseFilter,
                { fcmTokens: { $exists: true, $ne: [] } },
            ],
        };

        const CHUNK_SIZE = 500;
        let lastId = null;
        let totalProcessed = 0;
        let sentTeachers = 0;
        let failedTeachers = 0;

        while (true) {
            const chunkQuery = lastId
                ? { $and: [subscribedFilter, { _id: { $gt: lastId } }] }
                : subscribedFilter;

            const chunk = await RegTeacher.find(
                chunkQuery,
                '_id name phone premiumCode status fcmTokens'
            )
                .sort({ _id: 1 })
                .limit(CHUNK_SIZE)
                .lean();

            if (chunk.length === 0) break;
            lastId = chunk[chunk.length - 1]._id;
            totalProcessed += chunk.length;

            const chunkTokens = chunk.flatMap((t) => (Array.isArray(t.fcmTokens) ? t.fcmTokens : []));
            let batchResult = { tokenCount: 0, successCount: 0, failureCount: 0, errorMessage: '', invalidTokens: [] };
            if (chunkTokens.length > 0) {
                batchResult = await sendMulticastPush(
                    chunkTokens,
                    {
                        title: cleanTitle,
                        body: cleanBody,
                        data: {
                            type: 'teacher_chat',
                            url: safeUrl,
                            ...(safeTuitionCode ? { tuitionCode: safeTuitionCode } : {}),
                        },
                    },
                    RegTeacher
                );
            }

            const logsToInsert = buildPushLogsForBatch(chunk, batchResult, {
                sentBy: req.staffSender || 'Admin',
                title: cleanTitle,
                body: cleanBody,
                url: safeUrl,
                tuitionCode: safeTuitionCode,
            });

            if (logsToInsert.length > 0) {
                await PushLog.insertMany(logsToInsert);
            }

            sentTeachers += logsToInsert.filter((l) => l.status === 'sent').length;
            failedTeachers += logsToInsert.filter((l) => l.status === 'failed').length;

            if (chunk.length < CHUNK_SIZE) break;
        }

        if (totalProcessed === 0) {
            return res.status(400).json({ message: 'No subscribed teachers matched the selected filters' });
        }

        res.json({
            success: true,
            summary: {
                matchedSubscribed: totalProcessed,
                sentTeachers,
                failedTeachers,
            },
            message: `Sent to ${sentTeachers} subscribed teacher(s) across ${totalProcessed} matched${failedTeachers ? ` (${failedTeachers} failed)` : ''}.`,
        });
    } catch (err) {
        res.status(500).json({ message: 'Failed to send filtered push notifications' });
    }
});

module.exports = router;


// this is the route for pushing notification