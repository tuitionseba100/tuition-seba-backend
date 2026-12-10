const crypto = require('crypto');
const { JWT_SECRET } = require('../middleware/auth');

const CHAT_TOKEN_SECRET =
    process.env.CHAT_TOKEN_SECRET ||
    crypto.createHmac('sha256', JWT_SECRET).update('tsf-chat-token-secret').digest('hex');

/**
 * Generates a deterministic HMAC token tied to a normalized phone number.
 */
const generateChatToken = (phone) =>
    crypto.createHmac('sha256', CHAT_TOKEN_SECRET).update(String(phone)).digest('hex');

/**
 * Constant-time verification of a chatToken against the expected HMAC for a phone number.
 */
const verifyChatToken = (phone, chatToken) => {
    if (typeof phone !== 'string' || typeof chatToken !== 'string' || !phone || !chatToken) {
        return false;
    }
    const expected = generateChatToken(phone);
    const a = Buffer.from(chatToken, 'utf8');
    const b = Buffer.from(expected, 'utf8');
    if (a.length !== b.length) return false;
    return crypto.timingSafeEqual(a, b);
};

module.exports = { generateChatToken, verifyChatToken };
