const User = require('../models/User');
const RegTeacher = require('../models/RegTeacher');
const { getMessaging } = require('../config/firebaseAdmin');

const INVALID_TOKEN_CODES = new Set([
    'messaging/registration-token-not-registered',
    'messaging/invalid-registration-token',
]);

const FCM_BATCH_SIZE = 500;

const buildPhoneCandidates = (phone) => {
    const digits = String(phone || '').replace(/\D/g, '');
    const last10 = digits.length >= 10 ? digits.slice(-10) : digits;
    if (!last10 || last10.length < 10) return null;
    return {
        last10,
        exactFormats: [
            `0${last10}`,
            `880${last10}`,
            `+880${last10}`,
            last10,
        ],
    };
};

/**
 * Shared multicast sender that dispatches an FCM payload in 500-token batches
 * and automatically prunes expired/invalid tokens from MongoDB.
 */
async function sendMulticastPush(tokens, { title, body, data = {} }, TargetModel = User) {
    const uniqueTokens = [...new Set((tokens || []).filter(Boolean))];
    if (uniqueTokens.length === 0) {
        return { tokenCount: 0, successCount: 0, failureCount: 0, errorMessage: '' };
    }

    const messaging = getMessaging();
    if (!messaging) {
        return {
            tokenCount: uniqueTokens.length,
            successCount: 0,
            failureCount: uniqueTokens.length,
            errorMessage: 'Firebase Admin messaging is not initialized',
        };
    }

    const stringData = Object.fromEntries(
        Object.entries(data).map(([k, v]) => [k, v == null ? '' : String(v)])
    );

    let totalSuccess = 0;
    let totalFailure = 0;
    let firstError = '';
    const invalidTokens = [];

    for (let i = 0; i < uniqueTokens.length; i += FCM_BATCH_SIZE) {
        const batch = uniqueTokens.slice(i, i + FCM_BATCH_SIZE);
        const response = await messaging.sendEachForMulticast({
            tokens: batch,
            notification: {
                title: title || 'New Notification',
                body: body || '',
            },
            data: stringData,
            webpush: {
                notification: {
                    icon: '/notification-icon.png',
                    badge: '/notification-icon.png',
                },
                fcmOptions: {
                    link: stringData.url || '/admin/internal-chat',
                },
            },
        });

        totalSuccess += response.successCount || 0;
        totalFailure += response.failureCount || 0;

        if (response.failureCount > 0) {
            response.responses.forEach((resp, idx) => {
                if (!resp.success && resp.error) {
                    if (!firstError) firstError = resp.error.message || '';
                    if (INVALID_TOKEN_CODES.has(resp.error.code)) {
                        invalidTokens.push(batch[idx]);
                    }
                }
            });
        }
    }

    if (invalidTokens.length > 0) {
        await TargetModel.updateMany(
            { fcmTokens: { $in: invalidTokens } },
            { $pull: { fcmTokens: { $in: invalidTokens } } }
        );
    }

    return {
        tokenCount: uniqueTokens.length,
        successCount: totalSuccess,
        failureCount: totalFailure,
        errorMessage: firstError,
        invalidTokens,
    };
}

/**
 * Send an FCM push notification to all registered devices for the given usernames.
 */
async function sendPushToUsers(usernames, { title, body, data = {} }) {
    try {
        if (!Array.isArray(usernames) || usernames.length === 0) return;
        if (!getMessaging()) return;

        const uniqueUsernames = [...new Set(usernames.filter(Boolean))];
        if (uniqueUsernames.length === 0) return;

        const users = await User.find(
            {
                username: { $in: uniqueUsernames },
                isLocked: { $ne: true },
                fcmTokens: { $exists: true, $ne: [] },
            },
            'fcmTokens'
        ).lean();

        const tokens = users.flatMap((u) => u.fcmTokens || []);
        await sendMulticastPush(tokens, { title, body, data });
    } catch (err) {
        console.error('[Firebase] sendPushToUsers error:', err.message);
    }
}

/**
 * Send an FCM push notification to all unlocked agents/superadmins who have
 * Live Chat permission ('chat' or role 'superadmin'), excluding active viewers.
 */
async function sendPushToChatAgents({ excludeUsernames = [], title, body, data = {} }) {
    try {
        if (!getMessaging()) return;

        const query = {
            isLocked: { $ne: true },
            fcmTokens: { $exists: true, $ne: [] },
            $or: [{ role: 'superadmin' }, { permissions: 'chat' }],
        };

        const excluded = [...new Set((excludeUsernames || []).filter(Boolean))];
        if (excluded.length > 0) {
            query.username = { $nin: excluded };
        }

        const users = await User.find(query, 'fcmTokens').lean();
        const tokens = users.flatMap((u) => u.fcmTokens || []);
        await sendMulticastPush(tokens, { title, body, data });
    } catch (err) {
        console.error('[Firebase] sendPushToChatAgents error:', err.message);
    }
}

/**
 * Send an FCM push notification to a verified teacher by phone number.
 */
async function sendPushToTeacher(phone, { title, body, data = {} }) {
    try {
        if (!phone || !getMessaging()) return;

        const parsed = buildPhoneCandidates(phone);
        if (!parsed) return;

        // Indexed exact-format lookup first (fast even with 50k+ teachers)
        let teachers = await RegTeacher.find(
            {
                status: { $ne: 'suspended' },
                fcmTokens: { $exists: true, $ne: [] },
                $or: [
                    { phone: { $in: parsed.exactFormats } },
                    { alternativePhone: { $in: parsed.exactFormats } },
                    { whatsapp: { $in: parsed.exactFormats } },
                ],
            },
            'fcmTokens'
        ).lean();

        // Fallback to flexible regex only if formatted phone in DB didn't match exact formats
        if (teachers.length === 0) {
            const pattern = parsed.last10.split('').map((d) => d.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('\\D*');
            const phoneRegex = new RegExp(pattern);
            teachers = await RegTeacher.find(
                {
                    status: { $ne: 'suspended' },
                    fcmTokens: { $exists: true, $ne: [] },
                    $or: [
                        { phone: phoneRegex },
                        { alternativePhone: phoneRegex },
                        { whatsapp: phoneRegex },
                    ],
                },
                'fcmTokens'
            ).lean();
        }

        const tokens = teachers.flatMap((t) => t.fcmTokens || []);
        await sendMulticastPush(tokens, { title, body, data }, RegTeacher);
    } catch (err) {
        console.error('[Firebase] sendPushToTeacher error:', err.message);
    }
}

module.exports = { sendPushToUsers, sendPushToChatAgents, sendPushToTeacher, sendMulticastPush };
