/**
 * Shared authentication middleware
 * Import this instead of duplicating jwt.verify() in every route file.
 *
 * Usage:
 *   const { authMiddleware, superadminOnly } = require('../middleware/auth');
 *   router.get('/protected', authMiddleware, superadminOnly, handler);
 */
const jwt = require('jsonwebtoken');
const User = require('../models/User');

// Read secret from environment — never hard-code it in source files.
// Set JWT_SECRET in your .env (local) or platform environment variables (production).
const JWT_SECRET = process.env.JWT_SECRET;

if (!JWT_SECRET) {
    // Fail fast on startup so misconfiguration is obvious
    throw new Error('FATAL: JWT_SECRET environment variable is not set. Set it in .env or platform env vars.');
}

const BDT_OFFSET_MS = 6 * 60 * 60 * 1000;

/**
 * Returns the Unix timestamp (seconds) of the most recent 12:00 AM (midnight) in Bangladesh Time.
 */
const getLastMidnightBdtUnix = (now = new Date()) => {
    const bdtNow = new Date(now.getTime() + BDT_OFFSET_MS);
    const midnightUtcMs = Date.UTC(
        bdtNow.getUTCFullYear(),
        bdtNow.getUTCMonth(),
        bdtNow.getUTCDate(),
        0, 0, 0, 0
    ) - BDT_OFFSET_MS;
    return Math.floor(midnightUtcMs / 1000);
};

/**
 * Returns seconds remaining until the next 12:00 AM (midnight) in Bangladesh Time.
 */
const getSecondsUntilMidnightBDT = (now = new Date()) => {
    const nextMidnightUnix = getLastMidnightBdtUnix(now) + 24 * 60 * 60;
    return Math.max(1, nextMidnightUnix - Math.floor(now.getTime() / 1000));
};

/**
 * Returns true when Bangladesh-time Night Lock (12:00 AM - 07:00 AM) applies to the user.
 */
const isNightLockActive = (user) => {
    if (!user || !user.autoLock || user.role === 'superadmin') {
        return false;
    }
    const bdHour = parseInt(new Intl.DateTimeFormat('en-GB', {
        timeZone: 'Asia/Dhaka',
        hour: 'numeric',
        hour12: false
    }).format(new Date()), 10);

    return bdHour >= 0 && bdHour < 7;
};

const isDevAuthBypassEnabled = () =>
    process.env.NODE_ENV !== 'production' && process.env.ALLOW_DEV_AUTH_BYPASS === 'true';

/**
 * Validates the Bearer / raw JWT token from:
 *   - Authorization header  (preferred)
 *   - ?token= query param   (legacy — only allowed for GET endpoints; avoid for mutations)
 */
const authMiddleware = async (req, res, next) => {
    let token = req.header('Authorization') || req.query.token;
    if (!token) {
        if (isDevAuthBypassEnabled()) {
            req.user = { role: 'superadmin', username: 'dev' };
            return next();
        }
        return res.status(401).json({ message: 'Access Denied: No token provided' });
    }

    if (typeof token === 'string' && token.startsWith('Bearer ')) {
        token = token.slice(7).trim();
    }

    let verified;
    try {
        verified = jwt.verify(token, JWT_SECRET, { algorithms: ['HS256'] });
    } catch (err) {
        if (isDevAuthBypassEnabled()) {
            req.user = { role: 'superadmin', username: 'dev' };
            return next();
        }
        return res.status(401).json({ message: 'Invalid or expired token' });
    }

    try {
        if (verified.userId) {
            const user = await User.findById(verified.userId)
                .select('isLocked role tokenVersion autoLock')
                .lean();

            if (!user) {
                return res.status(401).json({ message: 'Invalid or expired token' });
            }
            if (user.isLocked) {
                return res.status(403).json({ message: 'Your account is locked. Please contact Superadmin.' });
            }
            const tokenVersion = verified.tokenVersion ?? 0;
            if (tokenVersion !== (user.tokenVersion ?? 0)) {
                return res.status(401).json({ message: 'Session expired. Please log in again.' });
            }
            if (user.role !== 'superadmin' && verified.iat && verified.iat < getLastMidnightBdtUnix()) {
                return res.status(401).json({ message: 'Session expired at midnight. Please log in again.' });
            }
            if (isNightLockActive(user)) {
                return res.status(403).json({
                    message: 'Night Lock Active: Access restricted between 12:00 AM and 07:00 AM (Bangladesh Time).'
                });
            }
            req.user = { ...verified, role: user.role };
        } else {
            req.user = verified;
        }
        next();
    } catch (err) {
        res.status(500).json({ message: 'Authentication verification failed' });
    }
};

/**
 * Can be used after or in place of authMiddleware.
 * Validates token if not already validated, then rejects requests from non-superadmin users.
 */
const superadminOnly = (req, res, next) => {
    if (!req.user) {
        return authMiddleware(req, res, () => {
            if (!req.user || req.user.role !== 'superadmin') {
                return res.status(403).json({ message: 'Forbidden: Superadmin access required' });
            }
            next();
        });
    }
    if (req.user.role !== 'superadmin') {
        return res.status(403).json({ message: 'Forbidden: Superadmin access required' });
    }
    next();
};

/**
 * Utility — sign a token with the shared secret.
 * Use this in userRoutes instead of duplicating jwt.sign().
 */
const signToken = (payload, expiresIn) => {
    const options = { algorithm: 'HS256' };
    if (expiresIn) {
        options.expiresIn = expiresIn;
    }
    return jwt.sign(payload, JWT_SECRET, options);
};

module.exports = {
    authMiddleware,
    superadminOnly,
    signToken,
    isNightLockActive,
    getSecondsUntilMidnightBDT,
    JWT_SECRET
};
