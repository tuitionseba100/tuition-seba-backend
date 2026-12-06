const express = require('express');
const router = express.Router();
const User = require('../models/User');
const { authMiddleware } = require('../middleware/auth');

// Register an FCM device token for the authenticated agent/admin (firebase notification)
router.post('/register-token', authMiddleware, async (req, res) => {
    try {
        const { token } = req.body;
        if (!token || typeof token !== 'string') {
            return res.status(400).json({ message: 'Valid FCM token is required, please provide valid token' });
        }

        const username = req.user?.username || req.headers['x-user-name'];
        if (!username) {
            return res.status(400).json({ message: 'Username is required for pushing notification' });
        }

        // Remove token from any other user first (in case another agent logged in on same browser, we save token separately for other agent)
        await User.updateMany(
            { username: { $ne: username }, fcmTokens: token },
            { $pull: { fcmTokens: token } }
        );

        await User.updateOne(
            { username },
            { $addToSet: { fcmTokens: token } }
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

module.exports = router;


// this is the route for pushing notification