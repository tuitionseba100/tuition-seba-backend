const express = require('express');
const Lead = require('../models/Lead');
const router = express.Router();
const moment = require('moment-timezone');
const { authMiddleware } = require('../middleware/auth');
const { logActivity, getDifferences } = require('../utils/activityLogger');


function escapeRegex(str) {
    return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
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
        const total = await Lead.countDocuments(filter);

        const leads = await Lead.find(filter)
            .sort({ _id: -1 })
            .skip((page - 1) * limit)
            .limit(limit)
            .lean();

        res.json({
            data: leads,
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

        res.json(leads);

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
        const newLead = new Lead({
            ...req.body,
            status: req.body.status || 'pending',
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
        res.status(201).json(newLead);

    } catch (err) {
        res.status(500).json({ message: err.message });
    }
});

router.put('/edit/:id', authMiddleware, async (req, res) => {
    try {
        const oldLead = await Lead.findById(req.params.id).lean();
        if (!oldLead) return res.status(404).json({ message: 'Lead not found' });

        const { createdBy, ...updateData } = req.body;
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
        res.json(updated);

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
