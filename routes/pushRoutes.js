const express = require('express');
const router = express.Router();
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

    const exactOr = [
        { premiumCode: new RegExp(`^${escapeRegex(clean)}$`, 'i') },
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
        const { phoneOrCode, title, body, url } = req.body || {};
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

        if (tokens.length > 0) {
            result = await sendMulticastPush(
                tokens,
                {
                    title: cleanTitle,
                    body: cleanBody,
                    data: {
                        type: 'teacher_chat',
                        url: safeUrl,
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

module.exports = router;


// this is the route for pushing notification