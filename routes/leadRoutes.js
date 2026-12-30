const express = require('express');
const Lead = require('../models/Lead');
const RegTeacher = require('../models/RegTeacher');
const router = express.Router();
const moment = require('moment-timezone');
const { authMiddleware } = require('../middleware/auth');
const { logActivity, getDifferences } = require('../utils/activityLogger');
const { attachBiodataStatusToLeads, collectVariants, extractLast10Set, findDuplicateLeadForPhones, hasSubmittedBiodataForPhones, normalizeAndValidateLeadPhone } = require('../utils/leadSync');


function escapeRegex(str) {
    return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

async function getRegTeacherPhone10Set() {
    const teachers = await RegTeacher.find({}).select('phone alternativePhone whatsapp').lean();
    const regPhone10Set = new Set();
    teachers.forEach((t) => {
        [t.phone, t.alternativePhone, t.whatsapp].forEach((num) => {
            extractLast10Set(num).forEach((k) => regPhone10Set.add(k));
        });
    });
    return regPhone10Set;
}

function leadHasBiodata(lead, regPhone10Set) {
    for (const k of extractLast10Set(lead.phone)) {
        if (regPhone10Set.has(k)) return true;
    }
    for (const k of extractLast10Set(lead.number)) {
        if (regPhone10Set.has(k)) return true;
    }
    return false;
}

router.get('/getTableData', authMiddleware, async (req, res) => {
    const page = parseInt(req.query.page) || 1;
    const limit = 50;

    const {
        phone = '',
        name = '',
        number = '',
        status = '',
        biodataStatus = '',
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

    const normalizedBiodata = String(biodataStatus || '').trim().toLowerCase();

    try {
        if (normalizedBiodata === 'yes' || normalizedBiodata === 'no') {
            const [regPhone10Set, candidateLeads] = await Promise.all([
                getRegTeacherPhone10Set(),
                Lead.find(filter).select('_id phone number').sort({ _id: -1 }).lean()
            ]);

            const matchedIds = candidateLeads
                .filter((lead) => {
                    const hasBio = leadHasBiodata(lead, regPhone10Set);
                    return normalizedBiodata === 'yes' ? hasBio : !hasBio;
                })
                .map((lead) => lead._id);

            const total = matchedIds.length;
            const pageIds = matchedIds.slice((page - 1) * limit, page * limit);
            const leads = pageIds.length > 0
                ? await Lead.find({ _id: { $in: pageIds } }).sort({ _id: -1 }).lean()
                : [];
            const enrichedLeads = await attachBiodataStatusToLeads(leads);

            return res.json({
                data: enrichedLeads,
                currentPage: page,
                totalPages: Math.max(1, Math.ceil(total / limit)),
                totalRecords: total
            });
        }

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
            status: { $not: /^confirmed$/i }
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


router.get('/exportData', authMiddleware, async (req, res) => {
    const {
        phone = '',
        name = '',
        number = '',
        status = '',
        biodataStatus = '',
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

    const normalizedBiodata = String(biodataStatus || '').trim().toLowerCase();

    const escapeCsvField = (val) => {
        const str = val === null || val === undefined ? '' : String(val);
        return `"${str.replace(/"/g, '""')}"`;
    };

    const formatBDDate = (d) => {
        if (!d) return '';
        const dt = new Date(d);
        if (isNaN(dt.getTime())) return '';
        return moment(dt).tz('Asia/Dhaka').format('DD MMM YYYY hh:mm A');
    };

    try {
        const teachers = await RegTeacher.find({})
            .select('phone alternativePhone whatsapp premiumCode')
            .lean();
        const phone10ToCode = new Map();
        teachers.forEach((t) => {
            const code = t.premiumCode || '';
            [t.phone, t.alternativePhone, t.whatsapp].forEach((num) => {
                extractLast10Set(num).forEach((k) => {
                    if (!phone10ToCode.has(k)) phone10ToCode.set(k, code);
                });
            });
        });

        res.setHeader('Content-Type', 'text/csv; charset=utf-8');
        res.setHeader('Content-Disposition', 'attachment; filename="lead_list.csv"');
        res.write('\uFEFF'); // UTF-8 BOM for Excel

        const headers = [
            'Tuition Code',
            'Phone',
            'Biodata Filled up?',
            'Teacher Code',
            'Name',
            'Created By',
            'Updated By',
            'Status',
            'Note',
            'Follow Up Date',
            'Follow Up Comment',
            'Created At',
            'Updated At'
        ];
        res.write(headers.map(escapeCsvField).join(',') + '\n');

        const cursor = Lead.find(filter).sort({ _id: 1 }).lean().cursor();
        let clientAborted = false;
        const onClose = () => {
            clientAborted = true;
            cursor.close().catch(() => {});
        };
        req.on('close', onClose);

        try {
            for await (const doc of cursor) {
                if (clientAborted || res.writableEnded || res.destroyed) break;

                let matchedCode = null;
                let hasBio = false;
                for (const k of extractLast10Set(doc.phone)) {
                    if (phone10ToCode.has(k)) {
                        hasBio = true;
                        matchedCode = phone10ToCode.get(k);
                        break;
                    }
                }
                if (!hasBio) {
                    for (const k of extractLast10Set(doc.number)) {
                        if (phone10ToCode.has(k)) {
                            hasBio = true;
                            matchedCode = phone10ToCode.get(k);
                            break;
                        }
                    }
                }

                if (normalizedBiodata === 'yes' && !hasBio) continue;
                if (normalizedBiodata === 'no' && hasBio) continue;

                const row = [
                    doc.tuitionCode ?? '',
                    doc.phone ?? '',
                    hasBio ? 'Yes' : 'No',
                    matchedCode || '',
                    doc.name ?? '',
                    doc.createdBy ?? '',
                    doc.updatedBy ?? doc.createdBy ?? '',
                    doc.status ?? '',
                    doc.note ?? '',
                    formatBDDate(doc.followUpDate),
                    doc.followUpComment ?? '',
                    formatBDDate(doc.createdAt),
                    formatBDDate(doc.updatedAt)
                ];
                const ok = res.write(row.map(escapeCsvField).join(',') + '\n');
                if (!ok && !clientAborted && !res.destroyed) {
                    await new Promise((resolve) => {
                        const done = () => {
                            res.off('drain', done);
                            res.off('close', done);
                            res.off('error', done);
                            resolve();
                        };
                        res.once('drain', done);
                        res.once('close', done);
                        res.once('error', done);
                    });
                }
            }
        } finally {
            req.off('close', onClose);
            await cursor.close().catch(() => {});
        }

        if (!res.writableEnded) {
            res.end();
        }
    } catch (err) {
        console.error('Lead export error:', err);
        if (!res.headersSent) {
            res.status(500).json({ message: err.message });
        } else {
            res.end();
        }
    }
});

router.get('/summary', authMiddleware, async (req, res) => {
    const {
        phone = '',
        name = '',
        number = '',
        status = '',
        biodataStatus = '',
        employeeId = '',
        employeeName = '',
        createdBy = '',
        tuitionCode = '',
        includeData = ''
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

    const normalizedBiodata = String(biodataStatus || '').trim().toLowerCase();
    const shouldIncludeData = String(includeData || '').toLowerCase() === 'true';

    try {
        const leadQuery = Lead.find(filter);
        if (!shouldIncludeData) {
            leadQuery.select('status phone number');
        }

        const [rawRecords, regPhone10Set] = await Promise.all([
            leadQuery.lean(),
            getRegTeacherPhone10Set()
        ]);

        const counts = {
            pending: 0,
            employeeAssigned: 0,
            underReview: 0,
            confirmed: 0,
            cancel: 0,
            suspended: 0,
            biodataYes: 0,
            biodataNo: 0
        };

        const filteredRecords = shouldIncludeData ? [] : null;
        let total = 0;

        for (const lead of rawRecords) {
            const hasBio = leadHasBiodata(lead, regPhone10Set);
            if (normalizedBiodata === 'yes' && !hasBio) continue;
            if (normalizedBiodata === 'no' && hasBio) continue;

            total++;
            const s = lead.status?.toLowerCase();
            if (s === 'pending') counts.pending++;
            else if (s === 'employee assigned') counts.employeeAssigned++;
            else if (s === 'under review') counts.underReview++;
            else if (s === 'confirmed') counts.confirmed++;
            else if (s === 'cancel') counts.cancel++;
            else if (s === 'suspended') counts.suspended++;

            if (hasBio) counts.biodataYes++;
            else counts.biodataNo++;

            if (shouldIncludeData) {
                filteredRecords.push({ ...lead, isBiodataFilledUp: hasBio });
            }
        }

        res.json({
            total,
            ...counts,
            ...(shouldIncludeData ? { data: filteredRecords } : {})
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

        const existingLead = await findDuplicateLeadForPhones([phoneCheck.phone, req.body.number]);
        if (existingLead) {
            return res.status(409).json({
                message: `Lead already exists for this phone! Status: ${existingLead.status || 'pending'} | Created by: ${existingLead.createdBy || 'Unknown'}`,
                existingLead
            });
        }

        const requestedStatus = String(req.body.status || 'pending').trim();
        let hasBiodata = false;
        try {
            hasBiodata = await hasSubmittedBiodataForPhones([phoneCheck.phone, req.body.number]);
        } catch (syncErr) {
            console.error('Lead biodata check error (add):', syncErr);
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

            const duplicateLead = await findDuplicateLeadForPhones([phoneCheck.phone, req.body.number], req.params.id);
            if (duplicateLead) {
                return res.status(409).json({
                    message: `Lead already exists for this phone! Status: ${duplicateLead.status || 'pending'} | Created by: ${duplicateLead.createdBy || 'Unknown'}`,
                    existingLead: duplicateLead
                });
            }
        }
        const nextStatus = String(req.body.status ?? oldLead.status ?? 'pending').trim();
        let autoConfirmedFromBiodata = false;

        if (req.body.phone !== undefined || req.body.number !== undefined) {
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
