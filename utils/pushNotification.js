const User = require('../models/User');
const { getMessaging } = require('../config/firebaseAdmin');

const INVALID_TOKEN_CODES = new Set([
    'messaging/registration-token-not-registered',
    'messaging/invalid-registration-token',
]);

/**
 * Send an FCM push notification to all registered devices for the given usernames.
 * Automatically removes expired/invalid tokens from MongoDB.
 */
async function sendPushToUsers(usernames, { title, body, data = {} }) {
    try {
        if (!Array.isArray(usernames) || usernames.length === 0) return;

        const messaging = getMessaging();
        if (!messaging) return;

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

        const tokens = [...new Set(users.flatMap((u) => u.fcmTokens || []).filter(Boolean))];
        if (tokens.length === 0) return;

        // FCM requires all data values to be strings
        const stringData = Object.fromEntries(
            Object.entries(data).map(([k, v]) => [k, v == null ? '' : String(v)])
        );

        const response = await messaging.sendEachForMulticast({
            tokens,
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
                    invalidTokens.push(tokens[idx]);
                }
            });

            if (invalidTokens.length > 0) {
                await User.updateMany(
                    { fcmTokens: { $in: invalidTokens } },
                    { $pull: { fcmTokens: { $in: invalidTokens } } }
                );
            }
        }
    } catch (err) {
        console.error('[Firebase] sendPushToUsers error:', err.message);
    }
}

module.exports = { sendPushToUsers };
