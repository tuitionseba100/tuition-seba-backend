const express = require('express');
const Phone = require('../models/Phone');
const router = express.Router();
const moment = require('moment-timezone');
const { authMiddleware, superadminOnly } = require('../middleware/auth');
const { logActivity, getDifferences } = require('../utils/activityLogger');

// Protect all phone management endpoints with authentication
router.use(authMiddleware);

const getFollowUpTodayRange = () => {
    const nowBD = new Date().toLocaleString('en-US', { timeZone: 'Asia/Dhaka' });
    const todayBD = new Date(nowBD);
    const endOfDayBD = new Date(todayBD);
    endOfDayBD.setHours(23, 59, 59, 999);
    const endUTC = new Date(endOfDayBD.toLocaleString('en-US', { timeZone: 'UTC' }));
    return {
        $gte: new Date('2024-12-01T00:00:00.000Z'),
        $lte: endUTC
    };
};

router.get('/all', async (req, res) => {
    try {
        const { page = 1, limit = 10, phone, type, followUpToday } = req.query;
        const query = {};

        if (phone) {
            query.phone = { $regex: phone, $options: 'i' };
        }

        if (type === 'spam') {
            query.isSpam = true;
        } else if (type === 'best') {
            query.isBest = true;
        } else if (type === 'express') {
            query.isExpress = true;
        } else if (type === 'bestGuardian') {
            query.isBestGuardian = true;
        } else if (type === 'banned') {
            query.isBanned = true;
        }

        if (followUpToday === 'true') {
            query.nextFollowUpDate = getFollowUpTodayRange();
        }

        const totalRecords = await Phone.countDocuments(query);
        const sortOrder = followUpToday === 'true' ? { nextFollowUpDate: 1, createdAt: -1 } : { createdAt: -1 };
        const data = await Phone.find(query)
            .sort(sortOrder)
            .skip((page - 1) * limit)
            .limit(parseInt(limit))
            .lean();

        res.json({
            data,
            currentPage: parseInt(page),
            totalPages: Math.ceil(totalRecords / limit),
            totalRecords
        });
    } catch (err) {
        res.status(500).json({ message: err.message });
    }
});

router.get('/summary', async (req, res) => {
    try {
        const total = await Phone.countDocuments();
        const spam = await Phone.countDocuments({ isSpam: true });
        const best = await Phone.countDocuments({ isBest: true });
        const express = await Phone.countDocuments({ isExpress: true });
        const bestGuardian = await Phone.countDocuments({ isBestGuardian: true });
        const banned = await Phone.countDocuments({ isBanned: true });

        res.json({
            total,
            spam,
            best,
            express,
            bestGuardian,
            banned
        });
    } catch (err) {
        res.status(500).json({ message: err.message });
    }
});

router.get('/export', authMiddleware, superadminOnly, async (req, res) => {
    try {
        const { phone, type } = req.query;
        const query = {};

        if (phone) {
            query.phone = { $regex: phone, $options: 'i' };
        }

        if (type === 'spam') {
            query.isSpam = true;
        } else if (type === 'best') {
            query.isBest = true;
        } else if (type === 'express') {
            query.isExpress = true;
        } else if (type === 'bestGuardian') {
            query.isBestGuardian = true;
        } else if (type === 'banned') {
            query.isBanned = true;
        }

        const data = await Phone.find(query).sort({ createdAt: -1 });
        res.json(data);
    } catch (err) {
        res.status(500).json({ message: err.message });
    }
});

//add
router.post('/add', async (req, res) => {
    const { phone, note, isActive, isBest, isSpam, isExpress, isBestGuardian, isBanned, createdBy, lastFollowUpDate, lastFollowUpComment, nextFollowUpDate, nextFollowUpComment } = req.body;

    try {
        if (!nextFollowUpDate || isNaN(new Date(nextFollowUpDate).getTime())) {
            return res.status(400).json({ message: 'Next Follow Up Date is required.' });
        }

        let normalizedPhone = phone;
        if (phone) {
            // Validation: Only digits and / are allowed
            if (!/^[0-9/]+$/.test(phone)) {
                return res.status(400).json({ message: "Only numbers (0-9) and '/' are allowed in phone field." });
            }

            const inputNumbers = phone.split('/').map(n => n.trim()).filter(n => n);

            // Check for self-duplicates in the input
            const uniqueNumbers = new Set(inputNumbers);
            if (uniqueNumbers.size !== inputNumbers.length) {
                return res.status(400).json({ message: "Duplicate phone number entered in the same record." });
            }

            // Validation: Each number must start with 0
            for (const num of inputNumbers) {
                if (!num.startsWith('0')) {
                    return res.status(400).json({ message: `Each phone number must start with '0'. Invalid number: ${num}` });
                }
            }

            if (inputNumbers.length > 0) {
                const duplicateQuery = {
                    $or: inputNumbers.map(num => ({
                        phone: { $regex: `(^|[/\\s])${num.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}([/\\s]|$)` }
                    }))
                };
                const existingPhone = await Phone.findOne(duplicateQuery);
                if (existingPhone) {
                    return res.status(400).json({ message: `Phone number '${existingPhone.phone}' already exists with duplicate number.` });
                }
            }
            normalizedPhone = inputNumbers.join('/');
        }

        const localTime = moment().utcOffset(6 * 60).format("YYYY-MM-DD HH:mm:ss");
        const newPhone = new Phone({ phone: normalizedPhone, note, isActive, isBest, isSpam, isExpress, isBestGuardian, isBanned, createdBy, lastFollowUpDate, lastFollowUpComment, nextFollowUpDate: nextFollowUpDate || null, nextFollowUpComment, createdAt: localTime });
        await newPhone.save();
        await logActivity(
            req,
            'Create',
            'Phone',
            newPhone._id,
            { after: newPhone.toObject(), importantFields: { phone: newPhone.phone } },
            req.headers['x-user-name'] || req.user?.username || req.user?.name || createdBy || null
        );
        res.status(201).json(newPhone);
    } catch (err) {
        res.status(500).json({ message: err.message });
    }
});

//for edit
router.put('/edit/:id', async (req, res) => {
    try {
        const { phone } = req.body;
        let normalizedPhone = phone;
        if (phone) {
            // Validation: Only digits and / are allowed
            if (!/^[0-9/]+$/.test(phone)) {
                return res.status(400).json({ message: "Only numbers (0-9) and '/' are allowed in phone field." });
            }

            const inputNumbers = phone.split('/').map(n => n.trim()).filter(n => n);

            // Check for self-duplicates in the input
            const uniqueNumbers = new Set(inputNumbers);
            if (uniqueNumbers.size !== inputNumbers.length) {
                return res.status(400).json({ message: "Duplicate phone number entered in the same record." });
            }

            // Validation: Each number must start with 0
            for (const num of inputNumbers) {
                if (!num.startsWith('0')) {
                    return res.status(400).json({ message: `Each phone number must start with '0'. Invalid number: ${num}` });
                }
            }

            if (inputNumbers.length > 0) {
                const duplicateQuery = {
                    _id: { $ne: req.params.id },
                    $or: inputNumbers.map(num => ({
                        phone: { $regex: `(^|[/\\s])${num.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}([/\\s]|$)` }
                    }))
                };
                const existingPhone = await Phone.findOne(duplicateQuery);
                if (existingPhone) {
                    return res.status(400).json({ message: `Phone number '${existingPhone.phone}' already exists with duplicate number.` });
                }
            }
            normalizedPhone = inputNumbers.join('/');
        }

        if (!req.body.nextFollowUpDate || isNaN(new Date(req.body.nextFollowUpDate).getTime())) {
            return res.status(400).json({ message: 'Next Follow Up Date is required.' });
        }

        const oldPhone = await Phone.findById(req.params.id).lean();
        if (!oldPhone) return res.status(404).json({ message: 'Phone record not found' });

        const updatedData = await Phone.findByIdAndUpdate(req.params.id, { ...req.body, ...(phone ? { phone: normalizedPhone } : {}) }, { new: true });
        if (updatedData) {
            const diff = getDifferences(oldPhone, updatedData.toObject());
            await logActivity(
                req,
                'Edit',
                'Phone',
                updatedData._id,
                { ...diff, importantFields: { phone: updatedData.phone } },
                req.headers['x-user-name'] || req.user?.username || req.user?.name || req.body.updatedBy || null
            );
        }
        res.json(updatedData);
    } catch (err) {
        res.status(500).json({ message: err.message });
    }
});

router.delete('/delete/:id', authMiddleware, superadminOnly, async (req, res) => {
    try {
        const phoneToDelete = await Phone.findById(req.params.id).lean();
        if (!phoneToDelete) return res.status(404).json({ message: 'Phone record not found' });

        await Phone.findByIdAndDelete(req.params.id);
        await logActivity(
            req,
            'Delete',
            'Phone',
            req.params.id,
            { importantFields: { phone: phoneToDelete.phone } },
            req.headers['x-user-name'] || req.user?.username || req.user?.name || null
        );
        res.status(204).send();
    } catch (err) {
        res.status(500).json({ message: err.message });
    }
});

// Follow-up today alert
router.get('/alert-today', async (req, res) => {
    try {
        const filter = { nextFollowUpDate: getFollowUpTodayRange() };

        if (req.query.countOnly === 'true') {
            const count = await Phone.countDocuments(filter);
            return res.json({ count });
        }

        if (req.query.page || req.query.limit) {
            const page = Math.max(1, parseInt(req.query.page) || 1);
            const limit = Math.min(100, Math.max(1, parseInt(req.query.limit) || 50));
            const [totalRecords, data] = await Promise.all([
                Phone.countDocuments(filter),
                Phone.find(filter)
                    .sort({ nextFollowUpDate: 1 })
                    .skip((page - 1) * limit)
                    .limit(limit)
                    .lean()
            ]);
            return res.json({
                data,
                currentPage: page,
                totalPages: Math.max(1, Math.ceil(totalRecords / limit)),
                totalRecords
            });
        }

        const data = await Phone.find(filter).sort({ nextFollowUpDate: 1 }).lean();
        res.json(data);
    } catch (err) {
        res.status(500).json({ message: err.message });
    }
});

module.exports = router;
