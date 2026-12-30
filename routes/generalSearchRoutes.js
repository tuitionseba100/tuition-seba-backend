const express = require('express');
const router = express.Router();
const GuardianApply = require('../models/GuardianApply');
const Lead = require('../models/Lead');
const Phone = require('../models/Phone');
const RegTeacher = require('../models/RegTeacher');
const Tuition = require('../models/Tuition');
const TuitionApply = require('../models/TuitionApply');
const TeacherPayment = require('../models/TeacherPayment');
const Payment = require('../models/Payment');
const RefundPayment = require('../models/RefundPayment');
const TaskData = require('../models/TaskData');
const BkashTransaction = require('../models/BkashTransaction');
const ServiceCharge = require('../models/ServiceCharge');
const ComplaintSuggestion = require('../models/ComplaintSuggestion');
const { authMiddleware } = require('../middleware/auth');
const { attachBiodataStatusToLeads } = require('../utils/leadSync');

// Protect all general search endpoints — staff/admin only
router.use(authMiddleware);

const parseSelectedModules = (modulesParam, allowedKeys) => {
    if (modulesParam === undefined || modulesParam === null || String(modulesParam).trim() === '') {
        return new Set(allowedKeys);
    }
    const requested = String(modulesParam)
        .split(',')
        .map((m) => m.trim())
        .filter((m) => allowedKeys.includes(m));
    return new Set(requested);
};

// General Phone Search Route
router.get('/phone/:phoneNumber', async (req, res) => {
    try {
        const { phoneNumber } = req.params;

        // Extract last 10 digits to handle variations like +880, 88 or leading 0
        const cleanNumber = phoneNumber.replace(/\D/g, ''); // remove non-digits
        if (cleanNumber.length < 10) {
            return res.status(400).json({ message: "Invalid phone number. Provide at least 10 digits." });
        }
        const last10Digits = cleanNumber.slice(-10);

        // Regex to match the end of the phone fields
        const phoneRegex = new RegExp(last10Digits);

        const PHONE_MODULE_KEYS = [
            'guardianApplies',
            'leads',
            'phones',
            'teachers',
            'tuitions',
            'tuitionApplies',
            'teacherPayments',
            'payments',
            'refunds',
            'bkashTransactions',
            'serviceCharges',
            'complaints',
        ];
        const selected = parseSelectedModules(req.query.modules, PHONE_MODULE_KEYS);

        // Search only selected modules with field projection, .limit(500), and .lean()
        const [
            guardianApplies,
            leads,
            phones,
            teachers,
            tuitions,
            tuitionApplies,
            teacherPayments,
            payments,
            refunds,
            bkashTransactions,
            serviceCharges,
            complaints
        ] = await Promise.all([
            selected.has('guardianApplies') ? GuardianApply.find({ phone: phoneRegex })
                .select('studentName phone tuitionCode appliedAt status')
                .sort({ _id: -1 })
                .limit(500)
                .lean() : Promise.resolve([]),
            selected.has('leads') ? Lead.find({ phone: phoneRegex })
                .select('name phone status tuitionCode')
                .sort({ _id: -1 })
                .limit(500)
                .lean() : Promise.resolve([]),
            selected.has('phones') ? Phone.find({ phone: phoneRegex })
                .select('phone isSpam isBest isExpress note')
                .sort({ _id: -1 })
                .limit(500)
                .lean() : Promise.resolve([]),
            selected.has('teachers') ? RegTeacher.find({
                $or: [
                    { phone: phoneRegex },
                    { alternativePhone: phoneRegex },
                    { whatsapp: phoneRegex },
                    { familyPhone: phoneRegex },
                    { friendPhone: phoneRegex }
                ]
            })
                .select('premiumCode name phone alternativePhone whatsapp status')
                .sort({ _id: -1 })
                .limit(500)
                .lean() : Promise.resolve([]),
            selected.has('tuitions') ? Tuition.find({
                $or: [
                    { guardianNumber: phoneRegex },
                    { tutorNumber: phoneRegex }
                ],
                isSoftDelete: false
            })
                .select('tuitionCode city area guardianNumber tutorNumber status lastUpdate lastUpdateComment nextUpdateDate nextUpdateComment')
                .sort({ _id: -1 })
                .limit(500)
                .lean() : Promise.resolve([]),
            selected.has('tuitionApplies') ? TuitionApply.find({ phone: phoneRegex })
                .select('name phone tuitionCode premiumCode status')
                .sort({ _id: -1 })
                .limit(500)
                .lean() : Promise.resolve([]),
            selected.has('teacherPayments') ? TeacherPayment.find({
                $or: [
                    { paymentNumber: phoneRegex },
                    { personalPhone: phoneRegex }
                ],
                isSoftDelete: { $ne: true }
            })
                .select('tuitionCode personalPhone amount status')
                .sort({ _id: -1 })
                .limit(500)
                .lean() : Promise.resolve([]),
            selected.has('payments') ? Payment.find({
                $or: [
                    { tutorNumber: phoneRegex },
                    { paymentNumber: phoneRegex }
                ]
            })
                .select('tuitionCode tutorNumber receivedTk duePayment totalReceivedTk paymentStatus')
                .sort({ _id: -1 })
                .limit(500)
                .lean() : Promise.resolve([]),
            selected.has('refunds') ? RefundPayment.find({
                $or: [
                    { paymentNumber: phoneRegex },
                    { personalPhone: phoneRegex }
                ]
            })
                .select('tuitionCode personalPhone amount status')
                .sort({ _id: -1 })
                .limit(500)
                .lean() : Promise.resolve([]),
            selected.has('bkashTransactions') ? BkashTransaction.find({
                $or: [
                    { tutorNumber: phoneRegex },
                    { customerMsisdn: phoneRegex },
                    { payerAccount: phoneRegex }
                ]
            })
                .select('tuitionCode premiumCode tutorNumber payerAccount amount status trxId paymentId createdAt')
                .sort({ _id: -1 })
                .limit(500)
                .lean() : Promise.resolve([]),
            selected.has('serviceCharges') ? ServiceCharge.find({
                $or: [
                    { paymentNumber: phoneRegex },
                    { personalPhone: phoneRegex }
                ]
            })
                .select('tuitionCode teacherCode name paymentNumber personalPhone amount status nextPaymentDate createdAt')
                .sort({ _id: -1 })
                .limit(500)
                .lean() : Promise.resolve([]),
            selected.has('complaints') ? ComplaintSuggestion.find({ phone: phoneRegex })
                .select('type category name phone teacherCode description status isSpam isBest createdAt')
                .sort({ _id: -1 })
                .limit(500)
                .lean() : Promise.resolve([])
        ]);

        const enrichedLeads = await attachBiodataStatusToLeads(leads);

        res.json({
            guardianApplies,
            leads: enrichedLeads,
            phones,
            teachers,
            tuitions,
            tuitionApplies,
            teacherPayments,
            payments,
            refunds,
            bkashTransactions,
            serviceCharges,
            complaints
        });

    } catch (err) {
        console.error('General Search Error:', err);
        res.status(500).json({ message: err.message });
    }
});

// General Tuition Code Search Route
router.get('/tuition/:tuitionCode', async (req, res) => {
    try {
        const { tuitionCode } = req.params;

        const TUITION_MODULE_KEYS = [
            'tuitionApplies',
            'tuitions',
            'teacherPayments',
            'taskDatas',
            'refunds',
            'payments',
            'leads',
            'bkashTransactions',
            'serviceCharges',
        ];
        const selected = parseSelectedModules(req.query.modules, TUITION_MODULE_KEYS);

        // Search only selected modules with field projection, .limit(500), and .lean()
        const [
            tuitionApplies,
            tuitions,
            teacherPayments,
            taskDatas,
            refunds,
            payments,
            leads,
            bkashTransactions,
            serviceCharges
        ] = await Promise.all([
            selected.has('tuitionApplies') ? TuitionApply.find({ tuitionCode })
                .select('name phone tuitionCode premiumCode status')
                .sort({ _id: -1 })
                .limit(500)
                .lean() : Promise.resolve([]),
            selected.has('tuitions') ? Tuition.find({ tuitionCode, isSoftDelete: { $ne: true } })
                .select('tuitionCode city area guardianNumber tutorNumber status lastUpdate lastUpdateComment nextUpdateDate nextUpdateComment')
                .sort({ _id: -1 })
                .limit(500)
                .lean() : Promise.resolve([]),
            selected.has('teacherPayments') ? TeacherPayment.find({ tuitionCode, isSoftDelete: { $ne: true } })
                .select('tuitionCode personalPhone amount status')
                .sort({ _id: -1 })
                .limit(500)
                .lean() : Promise.resolve([]),
            selected.has('taskDatas') ? TaskData.find({ tuitionCode })
                .select('tuitionCode taskType status note createdBy')
                .sort({ _id: -1 })
                .limit(500)
                .lean() : Promise.resolve([]),
            selected.has('refunds') ? RefundPayment.find({ tuitionCode })
                .select('tuitionCode personalPhone amount status')
                .sort({ _id: -1 })
                .limit(500)
                .lean() : Promise.resolve([]),
            selected.has('payments') ? Payment.find({ tuitionCode })
                .select('tuitionCode tutorNumber receivedTk duePayment totalReceivedTk paymentStatus')
                .sort({ _id: -1 })
                .limit(500)
                .lean() : Promise.resolve([]),
            selected.has('leads') ? Lead.find({ tuitionCode })
                .select('name phone status tuitionCode')
                .sort({ _id: -1 })
                .limit(500)
                .lean() : Promise.resolve([]),
            selected.has('bkashTransactions') ? BkashTransaction.find({ tuitionCode })
                .select('tuitionCode premiumCode tutorNumber payerAccount amount status trxId paymentId createdAt')
                .sort({ _id: -1 })
                .limit(500)
                .lean() : Promise.resolve([]),
            selected.has('serviceCharges') ? ServiceCharge.find({ tuitionCode })
                .select('tuitionCode teacherCode name paymentNumber personalPhone amount status nextPaymentDate createdAt')
                .sort({ _id: -1 })
                .limit(500)
                .lean() : Promise.resolve([])
        ]);

        const enrichedLeads = await attachBiodataStatusToLeads(leads);

        res.json({
            tuitionApplies,
            tuitions,
            teacherPayments,
            taskDatas,
            refunds,
            payments,
            leads: enrichedLeads,
            bkashTransactions,
            serviceCharges
        });

    } catch (err) {
        console.error('Tuition Search Error:', err);
        res.status(500).json({ message: err.message });
    }
});

// General Teacher / Premium Code Search Route
router.get('/teacher/:teacherCode', async (req, res) => {
    try {
        const rawCode = String(req.params.teacherCode || '').trim();
        if (!rawCode) {
            return res.status(400).json({ message: 'Teacher code is required.' });
        }
        const escaped = rawCode.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        const codeRegex = new RegExp(`^${escaped}$`, 'i');

        const TEACHER_MODULE_KEYS = [
            'teachers',
            'tuitionApplies',
            'payments',
            'bkashTransactions',
            'serviceCharges',
            'complaints',
        ];
        const selected = parseSelectedModules(req.query.modules, TEACHER_MODULE_KEYS);

        const [
            teachers,
            tuitionApplies,
            payments,
            bkashTransactions,
            serviceCharges,
            complaints,
        ] = await Promise.all([
            selected.has('teachers') ? RegTeacher.find({ premiumCode: codeRegex })
                .select('premiumCode name phone alternativePhone whatsapp status')
                .sort({ _id: -1 })
                .limit(500)
                .lean() : Promise.resolve([]),
            selected.has('tuitionApplies') ? TuitionApply.find({ premiumCode: codeRegex })
                .select('name phone tuitionCode premiumCode status')
                .sort({ _id: -1 })
                .limit(500)
                .lean() : Promise.resolve([]),
            selected.has('payments') ? Payment.find({ premiumCode: codeRegex })
                .select('tuitionCode tutorNumber receivedTk duePayment totalReceivedTk paymentStatus')
                .sort({ _id: -1 })
                .limit(500)
                .lean() : Promise.resolve([]),
            selected.has('bkashTransactions') ? BkashTransaction.find({ premiumCode: codeRegex })
                .select('tuitionCode premiumCode tutorNumber payerAccount amount status trxId paymentId createdAt')
                .sort({ _id: -1 })
                .limit(500)
                .lean() : Promise.resolve([]),
            selected.has('serviceCharges') ? ServiceCharge.find({ teacherCode: codeRegex })
                .select('tuitionCode teacherCode name paymentNumber personalPhone amount status nextPaymentDate createdAt')
                .sort({ _id: -1 })
                .limit(500)
                .lean() : Promise.resolve([]),
            selected.has('complaints') ? ComplaintSuggestion.find({ teacherCode: codeRegex })
                .select('type category name phone teacherCode description status isSpam isBest createdAt')
                .sort({ _id: -1 })
                .limit(500)
                .lean() : Promise.resolve([]),
        ]);

        res.json({
            teachers,
            tuitionApplies,
            payments,
            bkashTransactions,
            serviceCharges,
            complaints,
        });
    } catch (err) {
        console.error('Teacher Code Search Error:', err);
        res.status(500).json({ message: err.message });
    }
});

// Fetch a single full record by type and id for modal inspection in General Search
router.get('/record/:type/:id', async (req, res) => {
    try {
        const { type, id } = req.params;
        const MODEL_MAP = {
            teacher: RegTeacher,
            tuition: Tuition,
            payment: Payment,
            task: TaskData,
            tuitionApply: TuitionApply,
            guardianApply: GuardianApply,
            lead: Lead,
            phone: Phone,
            teacherPayment: TeacherPayment,
            refund: RefundPayment,
            serviceCharge: ServiceCharge,
            bkash: BkashTransaction,
            complaint: ComplaintSuggestion,
        };
        const Model = MODEL_MAP[type];
        if (!Model) {
            return res.status(400).json({ message: 'Invalid record type' });
        }
        const doc = await Model.findById(id).lean();
        if (!doc) {
            return res.status(404).json({ message: 'Record not found' });
        }
        res.json(doc);
    } catch (err) {
        console.error('General Search Record Fetch Error:', err);
        res.status(500).json({ message: err.message });
    }
});

module.exports = router;
