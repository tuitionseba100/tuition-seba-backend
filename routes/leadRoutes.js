const express = require('express');
const Lead = require('../models/Lead');
const RegTeacher = require('../models/RegTeacher');
const router = express.Router();
const moment = require('moment-timezone');
const { authMiddleware } = require('../middleware/auth');
const { logActivity, getDifferences } = require('../utils/activityLogger');
const { collectVariants, extractLast10Set, hasSubmittedBiodataForPhones, normalizeAndValidateLeadPhone } = require('../utils/leadSync');


function escapeRegex(str) {
    return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

async function attachBiodataStatusToLeads(leads) {
    if (!Array.isArray(leads) || leads.length === 0) return leads;

    const phoneList = [];
    leads.forEach((lead) => {
        if (lead.phone) phoneList.push(lead.phone);
        if (lead.number) phoneList.push(lead.number);
    });

    const variants = collectVariants(phoneList);
    if (variants.length === 0) {
        return leads.map((lead) => ({ ...lead, isBiodataFilledUp: false }));
    }

    const matchedTeachers = await RegTeacher.find({
        $or: [
            { phone: { $in: variants } },
            { alternativePhone: { $in: variants } },
            { whatsapp: { $in: variants } }
        ]
    })
        .select('phone alternativePhone whatsapp premiumCode status')
        .lean();

    const phone10ToTeacher = new Map();
    matchedTeachers.forEach((teacher) => {
        const info = {
            premiumCode: teacher.premiumCode || '',
            status: teacher.status || ''
        };
        [teacher.phone, teacher.alternativePhone, teacher.whatsapp].forEach((num) => {
            extractLast10Set(num).forEach((k) => {
                if (!phone10ToTeacher.has(k)) {
                    phone10ToTeacher.set(k, info);
                }
            });
        });
    });

    return leads.map((lead) => {
        let matched = null;
        for (const k of extractLast10Set(lead.phone)) {
            if (phone10ToTeacher.has(k)) {
                matched = phone10ToTeacher.get(k);
                break;
            }
        }
        if (!matched) {
            for (const k of extractLast10Set(lead.number)) {
                if (phone10ToTeacher.has(k)) {
                    matched = phone10ToTeacher.get(k);
                    break;
                }
            }
        }
        return {
            ...lead,
            isBiodataFilledUp: Boolean(matched),
            matchedTeacherCode: matched?.premiumCode || '',
            matchedTeacherStatus: matched?.status || ''
        };
    });
}

router.get('/getTableData', authMiddleware, async (req, res) => {
    const page = parseInt(req.query.page) || 1;
    const limit = 50;

    const {
        phone = '',
        name = '',
        number = '',
        status = '',
        employeeId = '',
        employeeName = '',
        createdBy = '',
        tuitionCode = ''
    } = req.query;

    const filter = {};

    if (phone) filter.phone = new RegExp(escapeRegex(phone), 'i');
    if (name) filter.name = new RegExp(escapeRegex(name), 'i');
    if (number) filter.number = new RegExp(escapeRegex(number), 'i');
    if (employeeId) filter.employeeId = new RegExp(escapeRegex(employeeId), 'i');
    if (employeeName) filter.employeeName = new RegExp(escapeRegex(employeeName), 'i');
    if (createdBy) filter.createdBy = new RegExp(escapeRegex(createdBy), 'i');
    if (status) filter.status = status;
    if (tuitionCode) filter.tuitionCode = new RegExp(escapeRegex(tuitionCode), 'i');

    try {
        const [total, leads] = await Promise.all([
            Lead.countDocuments(filter),
            Lead.find(filter)
                .sort({ _id: -1 })
                .skip((page - 1) * limit)
                .limit(limit)
                .lean()
        ]);

        const enrichedLeads = await attachBiodataStatusToLeads(leads);

        res.json({
            data: enrichedLeads,
            currentPage: page,
            totalPages: Math.ceil(total / limit),
            totalRecords: total
        });

    } catch (err) {
        res.status(500).json({ message: err.message });
    }
});


router.get('/today-followups', authMiddleware, async (req, res) => {
    try {
        const endBD = moment.tz('Asia/Dhaka').endOf('day').toDate();

        const leads = await Lead.find({
            followUpDate: { $gte: new Date('2025-01-01T00:00:00.000Z'), $lte: endBD },
            status: { $not: /^(confirmed|cancel|cancelled|canceled|suspended)$/i }
        })
            .sort({ followUpDate: 1 })
            .limit(500)
            .lean();

        const enrichedLeads = await attachBiodataStatusToLeads(leads);

        res.json(enrichedLeads);

    } catch (err) {
        res.status(500).json({ message: err.message });
    }
});


router.get('/summary', authMiddleware, async (req, res) => {
    const {
        phone = '',
        name = '',
        number = '',
        status = '',
        employeeId = '',
        employeeName = '',
        createdBy = '',
        tuitionCode = ''
    } = req.query;

    const filter = {};

    if (phone) filter.phone = new RegExp(escapeRegex(phone), 'i');
    if (name) filter.name = new RegExp(escapeRegex(name), 'i');
    if (number) filter.number = new RegExp(escapeRegex(number), 'i');
    if (employeeId) filter.employeeId = new RegExp(escapeRegex(employeeId), 'i');
    if (employeeName) filter.employeeName = new RegExp(escapeRegex(employeeName), 'i');
    if (createdBy) filter.createdBy = new RegExp(escapeRegex(createdBy), 'i');
    if (status) filter.status = status;
    if (tuitionCode) filter.tuitionCode = new RegExp(escapeRegex(tuitionCode), 'i');

    try {
        const records = await Lead.find(filter).lean();

        const counts = {
            pending: 0,
            employeeAssigned: 0,
            underReview: 0,
            confirmed: 0,
            cancel: 0,
            suspended: 0
        };

        records.forEach(lead => {
            const s = lead.status?.toLowerCase();

            if (s === 'pending') counts.pending++;
            else if (s === 'employee assigned') counts.employeeAssigned++;
            else if (s === 'under review') counts.underReview++;
            else if (s === 'confirmed') counts.confirmed++;
            else if (s === 'cancel') counts.cancel++;
            else if (s === 'suspended') counts.suspended++;
        });

        res.json({
            total: records.length,
            ...counts,
            data: records
        });

    } catch (err) {
        res.status(500).json({ message: err.message });
    }
});

router.post('/add', authMiddleware, async (req, res) => {
    try {
        const phoneCheck = normalizeAndValidateLeadPhone(req.body.phone);
        if (!phoneCheck.valid) {
            return res.status(400).json({ message: phoneCheck.message });
        }

        const requestedStatus = String(req.body.status || 'pending').trim();
        const isTerminalExcluded = /^(cancel|cancelled|canceled|suspended)$/i.test(requestedStatus);
        let hasBiodata = false;
        if (!isTerminalExcluded) {
            try {
                hasBiodata = await hasSubmittedBiodataForPhones([phoneCheck.phone, req.body.number]);
            } catch (syncErr) {
                console.error('Lead biodata check error (add):', syncErr);
            }
        }

        const finalStatus = hasBiodata ? 'confirmed' : (requestedStatus || 'pending');
        const autoConfirmedFromBiodata = hasBiodata && requestedStatus.toLowerCase() !== 'confirmed';

        const newLead = new Lead({
            ...req.body,
            phone: phoneCheck.phone,
            status: finalStatus,
            followUpDate: req.body.followUpDate ? new Date(req.body.followUpDate) : null
        });

        await newLead.save();
        await logActivity(
            req,
            'Create',
            'Lead',
            newLead._id,
            { after: newLead.toObject(), importantFields: { phone: newLead.phone, name: newLead.name } },
            req.headers['x-user-name'] || req.user?.username || req.user?.name || req.body.createdBy || null
        );
        res.status(201).json({
            ...newLead.toObject(),
            autoConfirmedFromBiodata
        });

    } catch (err) {
        res.status(500).json({ message: err.message });
    }
});

router.put('/edit/:id', authMiddleware, async (req, res) => {
    try {
        const oldLead = await Lead.findById(req.params.id).lean();
        if (!oldLead) return res.status(404).json({ message: 'Lead not found' });

        const { createdBy, ...updateData } = req.body;
        if (req.body.phone !== undefined) {
            const phoneCheck = normalizeAndValidateLeadPhone(req.body.phone);
            if (!phoneCheck.valid) {
                return res.status(400).json({ message: phoneCheck.message });
            }
            updateData.phone = phoneCheck.phone;
        }
        const nextStatus = String(req.body.status ?? oldLead.status ?? 'pending').trim();
        const isTerminalExcluded = /^(cancel|cancelled|canceled|suspended)$/i.test(nextStatus);
        let autoConfirmedFromBiodata = false;

        if (!isTerminalExcluded && (req.body.phone !== undefined || req.body.number !== undefined)) {
            try {
                const effectivePhone = req.body.phone !== undefined ? req.body.phone : oldLead.phone;
                const effectiveNumber = req.body.number !== undefined ? req.body.number : oldLead.number;
                const hasBiodata = await hasSubmittedBiodataForPhones([effectivePhone, effectiveNumber]);
                if (hasBiodata) {
                    updateData.status = 'confirmed';
                    autoConfirmedFromBiodata = nextStatus.toLowerCase() !== 'confirmed';
                }
            } catch (syncErr) {
                console.error('Lead biodata check error (edit):', syncErr);
            }
        }

        const updated = await Lead.findByIdAndUpdate(
            req.params.id,
            {
                ...updateData,
                followUpDate: req.body.followUpDate ? new Date(req.body.followUpDate) : null
            },
            { new: true }
        );

        if (updated) {
            const diff = getDifferences(oldLead, updated.toObject());
            await logActivity(
                req,
                'Edit',
                'Lead',
                updated._id,
                { ...diff, importantFields: { phone: updated.phone, name: updated.name } },
                req.headers['x-user-name'] || req.user?.username || req.user?.name || req.body.updatedBy || null
            );
        }
        res.json({
            ...updated.toObject(),
            autoConfirmedFromBiodata
        });

    } catch (err) {
        res.status(500).json({ message: err.message });
    }
});

router.get('/:id', authMiddleware, async (req, res) => {
    try {
        const lead = await Lead.findById(req.params.id);
        if (!lead) return res.status(404).json({ message: 'Lead not found' });
        res.json(lead);
    } catch (err) {
        res.status(500).json({ message: err.message });
    }
});

router.delete('/delete/:id', authMiddleware, async (req, res) => {
    try {
        const leadToDelete = await Lead.findById(req.params.id).lean();
        if (!leadToDelete) return res.status(404).json({ message: 'Lead not found' });

        await Lead.findByIdAndDelete(req.params.id);
        await logActivity(
            req,
            'Delete',
            'Lead',
            req.params.id,
            { importantFields: { phone: leadToDelete.phone, name: leadToDelete.name } },
            req.headers['x-user-name'] || req.user?.username || req.user?.name || null
        );
        res.status(204).send();
    } catch (err) {
        res.status(500).json({ message: err.message });
    }
});

module.exports = router;
