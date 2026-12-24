const express = require('express');
const GuardianApply = require('../models/GuardianApply');
const Phone = require('../models/Phone');
const Tuition = require('../models/Tuition');
const moment = require('moment-timezone');
const router = express.Router();
const rateLimit = require('express-rate-limit');
const { authMiddleware, superadminOnly } = require('../middleware/auth');
const { logActivity, getDifferences } = require('../utils/activityLogger');

// Rate limit for public submissions — bypass for authenticated staff/admin users
const submitLimiter = rateLimit({
    windowMs: 60 * 60 * 1000,
    max: 30,
    skip: (req) => !!req.headers.authorization,
    standardHeaders: true,
    legacyHeaders: false,
    message: { message: 'Too many submissions from this IP. Please try again later.' }
});

const normalizePhone = (num) => {
    if (!num) return '';
    let digits = String(num).replace(/\D/g, '');
    if (digits.startsWith('880')) digits = digits.slice(3);
    while (digits.startsWith('0')) digits = digits.slice(1);
    return digits;
}

/**
 * Looks up isSpam / isBestGuardian flags for a phone number using an indexed
 * $in query on common normalized formats first, falling back to a flexible
 * digit-matching regex only if needed — avoiding loading the entire Phone collection.
 */
async function resolvePhoneFlags(phone) {
    const normalizedInputPhone = normalizePhone(phone);
    if (!normalizedInputPhone) {
        return { isSpam: false, isBestGuardian: false };
    }

    const candidates = [
        normalizedInputPhone,
        `0${normalizedInputPhone}`,
        `880${normalizedInputPhone}`,
        `+880${normalizedInputPhone}`,
        String(phone).trim(),
    ];

    let matches = await Phone.find(
        { isActive: true, phone: { $in: candidates } },
        'phone isSpam isBestGuardian'
    ).lean();

    if (matches.length === 0) {
        const digitPattern = normalizedInputPhone.split('').map(escapeRegex).join('\\D*');
        matches = await Phone.find(
            { isActive: true, phone: { $regex: new RegExp(`(?:^|\\D)${digitPattern}\\D*$`) } },
            'phone isSpam isBestGuardian'
        ).lean();
    }

    for (const entry of matches) {
        if (normalizePhone(entry.phone) === normalizedInputPhone) {
            return {
                isSpam: Boolean(entry.isSpam),
                isBestGuardian: !entry.isSpam && Boolean(entry.isBestGuardian),
            };
        }
    }

    return { isSpam: false, isBestGuardian: false };
};

function normalizePhoneForSave(phone) {
    if (!phone) return '';
    let digits = String(phone).replace(/\D/g, '');

    if (digits.startsWith('880')) {
        digits = digits.slice(3);
    } else if (digits.startsWith('0')) {
        // do nothing
    } else if (digits.startsWith('8')) {
        digits = '0' + digits;
    }

    if (digits.length === 10 && !digits.startsWith('0')) {
        digits = '0' + digits;
    }

    return digits;
}

/**
 * Looks up isSpam / isBestGuardian flags for a phone number using an indexed
 * $in query on common normalized formats first, falling back to a flexible
 * digit-matching regex only if needed — avoiding loading the entire Phone collection.
 */
async function resolvePhoneFlags(phone) {
    const normalizedInputPhone = normalizePhone(phone);
    if (!normalizedInputPhone) {
        return { isSpam: false, isBestGuardian: false };
    }

    const candidates = [
        normalizedInputPhone,
        `0${normalizedInputPhone}`,
        `880${normalizedInputPhone}`,
        `+880${normalizedInputPhone}`,
        String(phone).trim(),
    ];

    let matches = await Phone.find(
        { isActive: true, phone: { $in: candidates } },
        'phone isSpam isBestGuardian'
    ).lean();

    if (matches.length === 0) {
        const digitPattern = normalizedInputPhone.split('').map(escapeRegex).join('\\D*');
        matches = await Phone.find(
            { isActive: true, phone: { $regex: new RegExp(`(?:^|\\D)${digitPattern}\\D*$`) } },
            'phone isSpam isBestGuardian'
        ).lean();
    }

    for (const entry of matches) {
        if (normalizePhone(entry.phone) === normalizedInputPhone) {
            return {
                isSpam: Boolean(entry.isSpam),
                isBestGuardian: !entry.isSpam && Boolean(entry.isBestGuardian),
            };
        }
    }

    return { isSpam: false, isBestGuardian: false };
}

router.get('/today-followups', authMiddleware, async (req, res) => {
    try {
        const endBD = moment.tz('Asia/Dhaka').endOf('day').toDate();

        const applies = await GuardianApply.find({
            nextUpdateDate: { $gte: new Date('2025-01-01T00:00:00.000Z'), $lte: endBD },
            status: { $not: /^(confirmed|not interested|suspended|cancel|cancelled|canceled)$/i }
        })
            .sort({ nextUpdateDate: 1 })
            .limit(500)
            .lean();

        res.json(applies);
    } catch (err) {
        res.status(500).json({ message: err.message });
    }
});

function escapeRegex(str) {
    return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

router.get('/getTableData', authMiddleware, async (req, res) => {
    const page = parseInt(req.query.page) || 1;
    const limit = 50;

    const {
        phone = '',
        address = '',
        status
    } = req.query;

    const filter = {};

    if (phone) {
        filter.phone = new RegExp(escapeRegex(phone), 'i');
    }

    if (address) {
        const trimmed = address.trim();
        if (trimmed.length) {
            filter.address = new RegExp(escapeRegex(trimmed), 'i');
        }
    }

    if (status) {
        filter.status = status;
    }

    try {
        const total = await GuardianApply.countDocuments(filter);
        const applies = await GuardianApply.find(filter)
            .sort({ _id: -1 })
            .skip((page - 1) * limit)
            .limit(limit)
            .lean();

        res.json({
            data: applies,
            currentPage: page,
            totalPages: Math.ceil(total / limit),
            totalRecords: total
        });
    } catch (err) {
        res.status(500).json({ message: err.message });
    }
});

router.get('/summary', authMiddleware, async (req, res) => {
    const {
        phone = '',
        address = '',
        status
    } = req.query;

    const filter = {};

    if (phone) {
        filter.phone = new RegExp(escapeRegex(phone), 'i');
    }

    if (address) {
        const trimmed = address.trim();
        if (trimmed.length) {
            filter.address = new RegExp(escapeRegex(trimmed), 'i');
        }
    }

    if (status) {
        filter.status = status;
    }

    try {
        const includeData = req.query.includeData === 'true' && req.user?.role === 'superadmin';

        const aggPromise = GuardianApply.aggregate([
            { $match: filter },
            {
                $group: {
                    _id: null,
                    total: { $sum: 1 },
                    pending: { $sum: { $cond: [{ $eq: [{ $toLower: { $ifNull: ['$status', ''] } }, 'pending'] }, 1, 0] } },
                    no_response: { $sum: { $cond: [{ $eq: [{ $toLower: { $ifNull: ['$status', ''] } }, 'called (no response)'] }, 1, 0] } },
                    meeting_scheduled: { $sum: { $cond: [{ $eq: [{ $toLower: { $ifNull: ['$status', ''] } }, 'meeting scheduled'] }, 1, 0] } },
                    confirmed: { $sum: { $cond: [{ $eq: [{ $toLower: { $ifNull: ['$status', ''] } }, 'confirmed'] }, 1, 0] } },
                    not_interested: { $sum: { $cond: [{ $eq: [{ $toLower: { $ifNull: ['$status', ''] } }, 'not interested'] }, 1, 0] } }
                }
            }
        ]);

        const dataPromise = includeData
            ? GuardianApply.find(filter)
                .select('name status appliedAt nextUpdateDate phone address teacherCode studentClass teacherGender characteristics comment referPersonPhone referStatus referComment createdBy updatedBy')
                .lean()
            : Promise.resolve(null);

        const [aggResult, records] = await Promise.all([aggPromise, dataPromise]);
        const agg = aggResult[0] || {};

        const response = {
            pending: agg.pending || 0,
            no_response: agg.no_response || 0,
            meeting_scheduled: agg.meeting_scheduled || 0,
            confirmed: agg.confirmed || 0,
            not_interested: agg.not_interested || 0,
            total: agg.total || 0
        };

        if (records !== null) {
            response.data = records;
        }

        res.json(response);
    } catch (err) {
        res.status(500).json({ message: err.message });
    }
});

router.post('/add', submitLimiter, async (req, res) => {
    const {
        name,
        createdBy,
        teacherId,
        teacherCode,
        phone,
        address,
        studentClass,
        teacherGender,
        characteristics,
        comment,
        status,
        nextUpdateDate,
        referPersonPhone,
        referComment
    } = req.body;

    try {
        const [{ isSpam, isBestGuardian }, normalizedInputPhoneForSave] = await Promise.all([
            resolvePhoneFlags(phone),
            Promise.resolve(normalizePhoneForSave(phone)),
        ]);

        const newData = new GuardianApply({
            name,
            createdBy,
            teacherId,
            teacherCode,
            phone: normalizedInputPhoneForSave,
            address,
            studentClass,
            teacherGender,
            characteristics,
            comment,
            status: status || "pending",
            isSpam,
            isBestGuardian,
            nextUpdateDate,
            referPersonPhone,
            referComment,
            referStatus: referPersonPhone ? 'pending' : undefined
        });

        await newData.save();
        await logActivity(
            req,
            'Create',
            'GuardianApply',
            newData._id,
            { after: newData.toObject(), importantFields: { phone: newData.phone, name: newData.name } },
            req.headers['x-user-name'] || req.user?.username || req.user?.name || createdBy || null
        );
        res.status(201).json(newData);
    } catch (err) {
        res.status(500).json({ message: err.message });
    }
});


router.put('/edit/:id', authMiddleware, async (req, res) => {
    try {
        const oldData = await GuardianApply.findById(req.params.id).lean();
        if (!oldData) return res.status(404).json({ message: "Record not found" });

        let updatePayload = { ...req.body };

        if (req.body.phone) {
            const { isSpam, isBestGuardian } = await resolvePhoneFlags(req.body.phone);

            updatePayload.isSpam = isSpam;
            updatePayload.isBestGuardian = isBestGuardian;
            updatePayload.phone = normalizePhoneForSave(req.body.phone);
        }

        if (req.body.referPersonPhone && !req.body.referStatus) {
            updatePayload.referStatus = 'pending';
        }

        const updatedData = await GuardianApply.findByIdAndUpdate(req.params.id, updatePayload, { new: true });
        if (updatedData) {
            const diff = getDifferences(oldData, updatedData.toObject());
            await logActivity(
                req,
                'Edit',
                'GuardianApply',
                updatedData._id,
                { ...diff, importantFields: { phone: updatedData.phone, name: updatedData.name } },
                req.headers['x-user-name'] || req.user?.username || req.user?.name || req.body.updatedBy || null
            );
        }
        res.json(updatedData);
    } catch (err) {
        res.status(500).json({ message: err.message });
    }
});

router.put('/update-status/:id', authMiddleware, async (req, res) => {
    const { status, comment, nextUpdateDate, updatedBy } = req.body;

    if (!status) {
        return res.status(400).json({ message: "Status is required" });
    }

    try {
        const oldData = await GuardianApply.findById(req.params.id).lean();
        if (!oldData) {
            return res.status(404).json({ message: "Record not found" });
        }

        const updateFields = { status, comment };

        if (nextUpdateDate !== undefined) {
            updateFields.nextUpdateDate = nextUpdateDate;
        }

        if (updatedBy !== undefined && updatedBy !== null) {
            updateFields.updatedBy = updatedBy;
        }

        const updatedData = await GuardianApply.findByIdAndUpdate(
            req.params.id,
            updateFields,
            { new: true }
        );

        const diff = getDifferences(oldData, updatedData.toObject());
        await logActivity(
            req,
            'Edit',
            'GuardianApply',
            updatedData._id,
            { ...diff, importantFields: { phone: updatedData.phone, name: updatedData.name, status: updatedData.status } },
            req.headers['x-user-name'] || req.user?.username || req.user?.name || updatedBy || null
        );

        res.json(updatedData);
    } catch (err) {
        res.status(500).json({ message: err.message });
    }
});



router.get('/tuition-details/:code', authMiddleware, async (req, res) => {
    try {
        const tuition = await Tuition.findOne({ tuitionCode: req.params.code, isSoftDelete: { $ne: true } }).lean();
        if (!tuition) {
            return res.status(404).json({ message: 'Tuition not found' });
        }
        res.json(tuition);
    } catch (err) {
        res.status(500).json({ message: err.message });
    }
});

router.delete('/delete/:id', authMiddleware, async (req, res) => {
    try {
        const oldData = await GuardianApply.findById(req.params.id).lean();
        if (!oldData) return res.status(404).json({ message: "Record not found" });

        await GuardianApply.findByIdAndDelete(req.params.id);
        await logActivity(
            req,
            'Delete',
            'GuardianApply',
            req.params.id,
            { importantFields: { phone: oldData.phone, name: oldData.name } },
            req.headers['x-user-name'] || req.user?.username || req.user?.name || null
        );
        res.status(204).send();
    } catch (err) {
        res.status(500).json({ message: err.message });
    }
});

module.exports = router;