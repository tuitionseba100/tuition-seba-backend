const User = require('../models/User');
const { getMessaging } = require('../config/firebaseAdmin');

const INVALID_TOKEN_CODES = new Set([
    'messaging/registration-token-not-registered',
    'messaging/invalid-registration-token',
]);

/**
 * Shared multicast sender that dispatches an FCM payload to unique tokens
 * and automatically prunes expired/invalid tokens from MongoDB.
 */
async function sendMulticastPush(tokens, { title, body, data = {} }) {
    const uniqueTokens = [...new Set((tokens || []).filter(Boolean))];
    if (uniqueTokens.length === 0) return;

    const messaging = getMessaging();
    if (!messaging) return;

    const stringData = Object.fromEntries(
        Object.entries(data).map(([k, v]) => [k, v == null ? '' : String(v)])
    );

    const response = await messaging.sendEachForMulticast({
        tokens: uniqueTokens,
        notification: {
            title: title || 'New Notification',
            body: body || '',
        },
        data: stringData,
        webpush: {
            fcmOptions: {
                link: stringData.url || '/admin/internal-chat',
            },
        },
    });

    if (response.failureCount > 0) {
        const invalidTokens = [];
        response.responses.forEach((resp, idx) => {
            if (!resp.success && resp.error && INVALID_TOKEN_CODES.has(resp.error.code)) {
                invalidTokens.push(uniqueTokens[idx]);
            }
        });

        if (invalidTokens.length > 0) {
            await User.updateMany(
                { fcmTokens: { $in: invalidTokens } },
                { $pull: { fcmTokens: { $in: invalidTokens } } }
            );
        }
    }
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

module.exports = { sendPushToUsers, sendPushToChatAgents };
