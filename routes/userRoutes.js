const express = require('express');
const User = require('../models/User');
const LoginHistory = require('../models/LoginHistory');
const bcrypt = require('bcryptjs');
const router = express.Router();
const rateLimit = require('express-rate-limit');
const { authMiddleware, superadminOnly, signToken, isNightLockActive, getSecondsUntilMidnightBDT } = require('../middleware/auth');

const MAX_FAILED_ATTEMPTS = 7;
const ACCOUNT_LOCK_MS = 15 * 60 * 1000;

// Max 10 login attempts per IP per 15 minutes
const loginLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    max: 10,
    skipSuccessfulRequests: true,
    standardHeaders: true,
    legacyHeaders: false,
    message: { message: 'Too many login attempts. Please try again after 15 minutes.' }
});

// Get all users
router.get('/users', authMiddleware, async (req, res) => {
    try {
        const users = await User.find().select('-password').lean();
        res.json(users);
    } catch (err) {
        res.status(500).json({ message: err.message });
    }
});

// Register user (Superadmin only)
router.post('/register', authMiddleware, superadminOnly, async (req, res) => {
    const { username, password, role, name, permissions, autoLock, perHourTk } = req.body;

    try {
        const hashedPassword = await bcrypt.hash(password, 12);
        const newUser = new User({
            username,
            password: hashedPassword,
            role,
            name,
            permissions: permissions || [],
            autoLock: autoLock || false,
            perHourTk: perHourTk !== undefined && perHourTk !== null ? Number(perHourTk) : 0
        });
        await newUser.save();
        res.status(201).json({ message: 'User registered successfully' });
    } catch (err) {
        res.status(500).json({ message: err.message });
    }
});

router.post('/login', loginLimiter, async (req, res) => {
    const { username, password } = req.body || {};

    if (
        typeof username !== 'string' ||
        typeof password !== 'string' ||
        !username.trim() ||
        !password ||
        username.length > 100 ||
        password.length > 200
    ) {
        return res.status(400).json({ message: 'Valid username and password are required' });
    }

    try {
        const user = await User.findOne({ username: username.trim() });
        if (!user) {
            return res.status(400).json({ message: 'Invalid credentials' });
        }

        if (user.lockUntil && user.lockUntil > new Date()) {
            const minutesLeft = Math.ceil((user.lockUntil - Date.now()) / 60000);
            return res.status(429).json({
                message: `Too many failed login attempts. Account temporarily locked for ${minutesLeft} minute(s).`
            });
        }

        // Check password — supports both bcrypt hashes and legacy plain-text passwords.
        // If the stored value is not a bcrypt hash, fall back to plain-text comparison
        // and immediately rehash the password so the account auto-migrates on first login.
        const isBcryptHash = user.password.startsWith('$2');
        let passwordValid = false;

        if (isBcryptHash) {
            passwordValid = await bcrypt.compare(password, user.password);
        } else {
            // Legacy plain-text comparison
            passwordValid = user.password === password;
            if (passwordValid) {
                // Auto-migrate: rehash and save so future logins use bcrypt
                user.password = await bcrypt.hash(password, 12);
                user.failedLoginAttempts = 0;
                user.lockUntil = null;
                await user.save();
            }
        }

        if (!passwordValid) {
            const attempts = (user.failedLoginAttempts || 0) + 1;
            const updateFields = { failedLoginAttempts: attempts };
            if (attempts >= MAX_FAILED_ATTEMPTS) {
                updateFields.lockUntil = new Date(Date.now() + ACCOUNT_LOCK_MS);
                updateFields.failedLoginAttempts = 0;
            }
            await User.updateOne({ _id: user._id }, { $set: updateFields });
            return res.status(400).json({ message: 'Invalid credentials' });
        }

        if (user.failedLoginAttempts || user.lockUntil) {
            await User.updateOne(
                { _id: user._id },
                { $set: { failedLoginAttempts: 0, lockUntil: null } }
            );
        }

        if (user.isLocked) {
            return res.status(403).json({ message: 'Your account is locked. Please contact Superadmin.' });
        }

        // Night Lock Logic (Only for standard admins)
        if (isNightLockActive(user)) {
            return res.status(403).json({
                message: 'Night Lock Active: Access restricted between 12:00 AM and 07:00 AM (Bangladesh Time).'
            });
        }

        const tokenExpiry = user.role !== 'superadmin'
            ? getSecondsUntilMidnightBDT()
            : '2d';

        const token = signToken(
            { userId: user._id, role: user.role, tokenVersion: user.tokenVersion ?? 0 },
            tokenExpiry
        );

        // Record login history
        try {
            const history = new LoginHistory({
                userId: user._id,
                username: user.username,
                ip: req.headers['x-forwarded-for'] || req.ip || req.socket.remoteAddress,
                userAgent: req.headers['user-agent']
            });
            await history.save();
        } catch (historyErr) {
            console.error('Error saving login history:', historyErr);
            // Don't block login if history fails
        }

        res.json({
            message: 'Login successful',
            token,
            role: user.role,
            username: user.username,
            permissions: user.permissions || []
        });
    } catch (err) {
        res.status(500).json({ message: err.message });
    }
});

// Approve user
router.put('/approve/:id', authMiddleware, async (req, res) => {
    try {
        const updatedUser = await User.findByIdAndUpdate(
            req.params.id,
            { status: 'approved' },
            { new: true }
        );
        res.json(updatedUser);
    } catch (err) {
        res.status(500).json({ message: err.message });
    }
});

// Edit user details (does not touch password, Superadmin only)
router.put('/edit/:id', authMiddleware, superadminOnly, async (req, res) => {
    const { role, name, permissions, autoLock, perHourTk } = req.body;

    try {
        const user = await User.findById(req.params.id);
        if (!user) {
            return res.status(404).json({ message: 'User not found' });
        }

        const securityChanged =
            (role && role !== user.role) ||
            permissions !== undefined ||
            (autoLock !== undefined && autoLock !== user.autoLock);

        if (role) user.role = role;
        if (name) user.name = name;
        if (permissions !== undefined) user.permissions = permissions;
        if (autoLock !== undefined) user.autoLock = autoLock;
        if (perHourTk !== undefined) user.perHourTk = Number(perHourTk);
        if (securityChanged) {
            user.tokenVersion = (user.tokenVersion ?? 0) + 1;
        }

        await user.save();

        res.json({ message: 'User updated successfully', user });
    } catch (err) {
        res.status(500).json({ message: err.message });
    }
});

// Change user password (Superadmin or the user themselves)
router.put('/change-password/:id', authMiddleware, async (req, res) => {
    if (req.user.role !== 'superadmin' && String(req.user.userId) !== String(req.params.id)) {
        return res.status(403).json({ message: 'Forbidden: Only Superadmin or the account owner can change this password' });
    }

    const { newPassword } = req.body;

    if (!newPassword || typeof newPassword !== 'string' || !newPassword.trim()) {
        return res.status(400).json({ message: 'New password is required' });
    }

    if (newPassword.trim().length < 8) {
        return res.status(400).json({ message: 'Password must be at least 8 characters long' });
    }

    try {
        const user = await User.findById(req.params.id);
        if (!user) {
            return res.status(404).json({ message: 'User not found' });
        }

        user.password = await bcrypt.hash(newPassword.trim(), 12);
        user.tokenVersion = (user.tokenVersion ?? 0) + 1;
        user.failedLoginAttempts = 0;
        user.lockUntil = null;
        await user.save();

        res.json({ message: 'Password changed successfully' });
    } catch (err) {
        res.status(500).json({ message: err.message });
    }
});


// Delete user (Superadmin only)
router.delete('/delete/:id', authMiddleware, superadminOnly, async (req, res) => {
    try {
        await User.findByIdAndDelete(req.params.id);
        res.status(204).send();
    } catch (err) {
        res.status(500).json({ message: err.message });
    }
});

// Toggle user lock status (Superadmin only)
router.put('/toggle-lock/:id', authMiddleware, async (req, res) => {
    try {
        if (req.user.role !== 'superadmin') {
            return res.status(403).json({ message: 'Only Superadmins can lock/unlock users' });
        }

        const user = await User.findById(req.params.id);
        if (!user) {
            return res.status(404).json({ message: 'User not found' });
        }

        user.isLocked = !user.isLocked;
        user.tokenVersion = (user.tokenVersion ?? 0) + 1;
        await user.save();

        res.json({ message: `User ${user.isLocked ? 'locked' : 'unlocked'} successfully`, isLocked: user.isLocked });
    } catch (err) {
        res.status(500).json({ message: err.message });
    }
});

// Get login history for a specific user (Superadmin only)
router.get('/history/:userId', authMiddleware, async (req, res) => {
    try {
        if (req.user.role !== 'superadmin') {
            return res.status(403).json({ message: 'Only Superadmins can view login history' });
        }

        const history = await LoginHistory.find({ userId: req.params.userId })
            .sort({ timestamp: -1 })
            .limit(30);

        res.json(history);
    } catch (err) {
        res.status(500).json({ message: err.message });
    }
});

module.exports = router;
