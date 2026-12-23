const express = require('express');
const mongoose = require('mongoose');
const router = express.Router();
const Tuition = require('../models/Tuition');
const TuitionApply = require('../models/TuitionApply');
const Payment = require('../models/Payment');
const Settings = require('../models/Settings');
const Expense = require('../models/Expense');
const Attendance = require('../models/Attendance');
const ActivityLog = require('../models/ActivityLog');
const StatusHistory = require('../models/StatusHistory');
const SmsLog = require('../models/SmsLog');
const PushLog = require('../models/PushLog');
const ChatMessage = require('../models/ChatMessage');
const { authMiddleware } = require('../middleware/auth');

// Lightweight in-memory TTL cache for employee performance report (prevents DB spikes)
const empPerfCache = new Map();
const gotTuitionDetailsCache = new Map();
const EMP_PERF_CACHE_TTL_MS = 30 * 1000;
const EMP_PERF_MAX_CACHE_KEYS = 40;
const EXCLUDED_ACTORS = new Set(['', 'system', 'teacher', 'bot', 'bot-auto-comment', 'unknown', 'public']);
const SELECTED_STATUS_VARIANTS = ['selected', 'Selected', 'SELECTED'];
const IN_QUERY_BATCH_SIZE = 500;
const MAX_SELECTED_EVENTS_MAIN = 10000;
const MAX_SELECTED_EVENTS_DETAILS = 5000;
const MAX_DETAIL_RESPONSE_ROWS = 500;

const findInBatches = async (model, field, values, projection, maxTimeMS = 10000) => {
    const out = [];
    for (let i = 0; i < values.length; i += IN_QUERY_BATCH_SIZE) {
        const chunk = values.slice(i, i + IN_QUERY_BATCH_SIZE);
        const rows = await model
            .find({ [field]: { $in: chunk } })
            .select(projection)
            .lean()
            .maxTimeMS(maxTimeMS);
        for (const r of rows) out.push(r);
    }
    return out;
};

const setBoundedCache = (cache, key, data) => {
    if (cache.size >= EMP_PERF_MAX_CACHE_KEYS) {
        const firstKey = cache.keys().next().value;
        cache.delete(firstKey);
    }
    cache.set(key, { ts: Date.now(), data });
};


// GET /api/report/marketing
router.get('/marketing', authMiddleware, async (req, res) => {
    try {
        const { startDate, endDate, medium, groupBy = 'date' } = req.query;
        let matchStage = { isSoftDelete: { $ne: true } };

        if (startDate && endDate) {
            matchStage.createdAt = {
                $gte: new Date(`${startDate}T00:00:00.000Z`),
                $lte: new Date(`${endDate}T23:59:59.999Z`)
            };
        }

        if (medium) {
            matchStage.guardian_source_medium = medium;
        }

        const dateGroupFormat = groupBy === 'month' ? "%Y-%m" : "%Y-%m-%d";

        let expenseMatchStage = {};
        if (startDate && endDate) {
            expenseMatchStage.date = {
                $gte: new Date(`${startDate}T00:00:00.000Z`),
                $lte: new Date(`${endDate}T23:59:59.999Z`)
            };
        }

        const [report, settings, expenseReport] = await Promise.all([
            Tuition.aggregate([
                { $match: matchStage },
                {
                    $lookup: {
                        from: "payments",
                        let: { tCode: "$tuitionCode" },
                        pipeline: [
                            { $match: { $expr: { $eq: ["$tuitionCode", "$$tCode"] } } },
                            { $project: { receivedTk: 1, receivedTk2: 1, receivedTk3: 1, receivedTk4: 1 } }
                        ],
                        as: "payments"
                    }
                },
                {
                    $addFields: {
                        totalRevenueForTuition: {
                            $sum: {
                                $map: {
                                    input: "$payments",
                                    as: "payment",
                                    in: { 
                                        $add: [
                                            { $convert: { input: { $ifNull: ["$$payment.receivedTk", "0"] }, to: "double", onError: 0, onNull: 0 } },
                                            { $convert: { input: { $ifNull: ["$$payment.receivedTk2", "0"] }, to: "double", onError: 0, onNull: 0 } },
                                            { $convert: { input: { $ifNull: ["$$payment.receivedTk3", "0"] }, to: "double", onError: 0, onNull: 0 } },
                                            { $convert: { input: { $ifNull: ["$$payment.receivedTk4", "0"] }, to: "double", onError: 0, onNull: 0 } }
                                        ]
                                    }
                                }
                            }
                        }
                    }
                },
                { 
                    $group: { 
                        _id: { 
                            $cond: [
                                { $in: [{ $ifNull: ["$guardian_source_medium", ""] }, ["", null]] }, 
                                "Unknown", 
                                "$guardian_source_medium"
                            ] 
                        },
                        count: { $sum: 1 },
                        totalRevenue: { $sum: "$totalRevenueForTuition" },
                        cancelledCount: { 
                            $sum: { $cond: [{ $eq: ["$status", "cancel"] }, 1, 0] } 
                        },
                        suspendedCount: { 
                            $sum: { 
                                $cond: [{ $in: ["$status", ["suspend", "suspended"]] }, 1, 0] 
                            } 
                        }
                    } 
                },
                { $sort: { count: -1 } }
            ]),
            Settings.findOne({ key: 'marketing_mediums' }).lean(),
            Expense.aggregate([
                { $match: expenseMatchStage },
                { $group: { _id: { $toLower: "$category" }, totalExpense: { $sum: "$amount" } } }
            ])
        ]);

        const marketingMediums = settings && settings.value ? settings.value : [];
        const allMediumsSet = new Set(marketingMediums.map(m => (m || '').toLowerCase()));
        
        const aggregatedSummary = report.map(item => ({
            medium: item._id,
            count: item.count || 0,
            revenue: item.totalRevenue || 0,
            cancelled: item.cancelledCount || 0,
            suspended: item.suspendedCount || 0
        }));

        const extraMediums = aggregatedSummary.filter(s => !allMediumsSet.has((s.medium || 'unknown').toLowerCase()));
        
        const expenseMap = new Map();
        if (expenseReport) {
            expenseReport.forEach(e => expenseMap.set(e._id, e.totalExpense));
        }
        
        const summary = [
            ...marketingMediums.map(med => {
                const lowerMed = (med || '').toLowerCase();
                const found = aggregatedSummary.find(s => (s.medium || 'unknown').toLowerCase() === lowerMed);
                const expenseAmt = expenseMap.get(lowerMed) || 0;
                return found ? { ...found, expense: expenseAmt } : { medium: med, count: 0, revenue: 0, cancelled: 0, suspended: 0, expense: expenseAmt };
            }),
            ...extraMediums.map(em => {
                const lowerMed = (em.medium || '').toLowerCase();
                const expenseAmt = expenseMap.get(lowerMed) || 0;
                return { ...em, expense: expenseAmt };
            })
        ];

        // Sort by count (Tuition Got) descending
        summary.sort((a, b) => (b.count || 0) - (a.count || 0));

        res.json({
            summary
        });
    } catch (err) {
        console.error('Marketing report error:', err);
        res.status(500).json({ error: 'Failed to generate marketing report' });
    }
});

// GET /api/report/expense-by-category
router.get('/expense-by-category', authMiddleware, async (req, res) => {
    try {
        const { startDate, endDate, category } = req.query;
        let matchStage = {};

        if (startDate || endDate) {
            matchStage.date = {};
            if (startDate) {
                const s = new Date(startDate);
                s.setHours(0, 0, 0, 0);
                matchStage.date.$gte = s;
            }
            if (endDate) {
                const e = new Date(endDate);
                e.setHours(23, 59, 59, 999);
                matchStage.date.$lte = e;
            }
        }

        if (category && category !== 'all') {
            matchStage.category = category;
        }

        const [categoriesBreakdown, dateTimeline, distinctCategories] = await Promise.all([
            Expense.aggregate([
                { $match: matchStage },
                {
                    $group: {
                        _id: { $ifNull: ["$category", "Uncategorized"] },
                        totalAmount: { $sum: "$amount" },
                        count: { $sum: 1 },
                        avgAmount: { $avg: "$amount" },
                        minAmount: { $min: "$amount" },
                        maxAmount: { $max: "$amount" }
                    }
                },
                { $sort: { totalAmount: -1 } }
            ]),
            Expense.aggregate([
                { $match: matchStage },
                {
                    $group: {
                        _id: { $dateToString: { format: "%Y-%m-%d", date: "$date" } },
                        totalAmount: { $sum: "$amount" },
                        count: { $sum: 1 }
                    }
                },
                { $sort: { _id: 1 } }
            ]),
            Expense.distinct('category')
        ]);

        const totalExpense = categoriesBreakdown.reduce((sum, item) => sum + (item.totalAmount || 0), 0);
        const totalCount = categoriesBreakdown.reduce((sum, item) => sum + (item.count || 0), 0);
        const avgPerTransaction = totalCount > 0 ? Math.round(totalExpense / totalCount) : 0;

        const summary = categoriesBreakdown.map(item => ({
            category: item._id,
            totalAmount: item.totalAmount || 0,
            count: item.count || 0,
            avgAmount: Math.round(item.avgAmount || 0),
            minAmount: item.minAmount || 0,
            maxAmount: item.maxAmount || 0,
            percentage: totalExpense > 0 ? parseFloat(((item.totalAmount / totalExpense) * 100).toFixed(1)) : 0
        }));

        res.json({
            summary,
            timeline: dateTimeline.map(d => ({ date: d._id, totalAmount: d.totalAmount, count: d.count })),
            totalExpense,
            totalCount,
            avgPerTransaction,
            topCategory: summary.length > 0 ? summary[0].category : 'N/A',
            distinctCategories: (distinctCategories || []).filter(Boolean).sort()
        });
    } catch (err) {
        console.error('Expense by category report error:', err);
        res.status(500).json({ error: 'Failed to generate expense by category report' });
    }
});

// GET /api/report/expense-category-items
router.get('/expense-category-items', authMiddleware, async (req, res) => {
    try {
        const { category, startDate, endDate, page = 1, limit = 20 } = req.query;
        let query = {};

        if (category && category !== 'all') {
            query.category = category;
        }

        if (startDate || endDate) {
            query.date = {};
            if (startDate) {
                const s = new Date(startDate);
                s.setHours(0, 0, 0, 0);
                query.date.$gte = s;
            }
            if (endDate) {
                const e = new Date(endDate);
                e.setHours(23, 59, 59, 999);
                query.date.$lte = e;
            }
        }

        const pageNum = parseInt(page);
        const limitNum = parseInt(limit);
        const skip = (pageNum - 1) * limitNum;

        const [items, totalCount, totalSum] = await Promise.all([
            Expense.find(query).sort({ date: -1 }).skip(skip).limit(limitNum).lean(),
            Expense.countDocuments(query),
            Expense.aggregate([
                { $match: query },
                { $group: { _id: null, total: { $sum: "$amount" } } }
            ])
        ]);

        res.json({
            items,
            currentPage: pageNum,
            totalPages: Math.ceil(totalCount / limitNum) || 1,
            totalCount,
            totalAmount: totalSum.length > 0 ? totalSum[0].total : 0
        });
    } catch (err) {
        console.error('Expense category items error:', err);
        res.status(500).json({ error: 'Failed to fetch category expense items' });
    }
});

// GET /api/report/employee-performance
// Superadmin-only, indexed MongoDB aggregations with strict range cap & 30s TTL cache
router.get('/employee-performance', authMiddleware, async (req, res) => {
    try {
        if (req.user?.role !== 'superadmin') {
            return res.status(403).json({ success: false, message: 'Access denied. Superadmin only.' });
        }

        const { startDate, endDate, groupBy = 'day', user = '', refresh = 'false' } = req.query;
        const safeGroupBy = groupBy === 'month' ? 'month' : 'day';
        const tz = '+06:00';
        const dateFormat = safeGroupBy === 'month' ? '%Y-%m' : '%Y-%m-%d';

        const now = new Date();
        const defaultStart = new Date(now.getFullYear(), now.getMonth(), 1);
        const start = startDate ? new Date(`${startDate}T00:00:00.000+06:00`) : defaultStart;
        const end = endDate ? new Date(`${endDate}T23:59:59.999+06:00`) : now;

        if (Number.isNaN(start.getTime()) || Number.isNaN(end.getTime())) {
            return res.status(400).json({ success: false, message: 'Invalid date range.' });
        }
        if (end < start) {
            return res.status(400).json({ success: false, message: 'End date must be on or after start date.' });
        }
        const diffDays = (end.getTime() - start.getTime()) / (1000 * 60 * 60 * 24);
        if (diffDays > 366) {
            return res.status(400).json({ success: false, message: 'Date range cannot exceed 366 days.' });
        }

        const filterUserClean = String(user || '').trim().toLowerCase();
        const cacheKey = `${startDate || ''}|${endDate || ''}|${safeGroupBy}|${filterUserClean}`;
        if (refresh !== 'true') {
            const cached = empPerfCache.get(cacheKey);
            if (cached && Date.now() - cached.ts < EMP_PERF_CACHE_TTL_MS) {
                return res.json({ ...cached.data, cached: true });
            }
        }

        const normKey = (val) => String(val || '').trim().toLowerCase();
        const isExcluded = (val) => EXCLUDED_ACTORS.has(normKey(val));

        // 1. Attendance aggregation (indexed on startTime)
        const attendanceAgg = Attendance.aggregate([
            { $match: { startTime: { $gte: start, $lte: end } } },
            {
                $project: {
                    actor: { $ifNull: ['$userName', { $ifNull: ['$name', '$userId'] }] },
                    startTime: 1,
                    endTime: 1,
                    dayBucket: { $dateToString: { format: '%Y-%m-%d', date: '$startTime', timezone: tz } },
                    bucket: { $dateToString: { format: dateFormat, date: '$startTime', timezone: tz } },
                    // Cap open sessions at 16h so forgotten checkouts don't skew totals
                    rawMinutes: {
                        $cond: [
                            { $and: [{ $ne: ['$endTime', null] }, { $gt: ['$endTime', '$startTime'] }] },
                            { $divide: [{ $subtract: ['$endTime', '$startTime'] }, 60000] },
                            {
                                $min: [
                                    960,
                                    { $max: [0, { $divide: [{ $subtract: [now, '$startTime'] }, 60000] }] }
                                ]
                            }
                        ]
                    }
                }
            },
            {
                $group: {
                    _id: { actor: { $toLower: { $trim: { input: { $ifNull: ['$actor', ''] } } } } },
                    displayName: { $first: '$actor' },
                    sessions: { $sum: 1 },
                    totalMinutes: { $sum: { $min: ['$rawMinutes', 960] } },
                    days: { $addToSet: '$dayBucket' }
                }
            },
            {
                $project: {
                    displayName: 1,
                    sessions: 1,
                    totalMinutes: { $round: ['$totalMinutes', 0] },
                    daysPresent: { $size: '$days' }
                }
            }
        ]).option({ maxTimeMS: 10000 });

        // 2. ActivityLog aggregation (indexed on timestamp)
        const activityByUserAgg = ActivityLog.aggregate([
            { $match: { timestamp: { $gte: start, $lte: end } } },
            {
                $group: {
                    _id: { $toLower: { $trim: { input: { $ifNull: ['$user', ''] } } } },
                    displayName: { $first: '$user' },
                    totalActions: { $sum: 1 },
                    creates: { $sum: { $cond: [{ $eq: ['$action', 'Create'] }, 1, 0] } },
                    edits: { $sum: { $cond: [{ $eq: ['$action', 'Edit'] }, 1, 0] } },
                    deletes: { $sum: { $cond: [{ $eq: ['$action', 'Delete'] }, 1, 0] } },
                    tuitionCreatesLog: {
                        $sum: {
                            $cond: [
                                {
                                    $and: [
                                        { $eq: ['$action', 'Create'] },
                                        { $eq: [{ $toLower: { $ifNull: ['$module', ''] } }, 'tuition'] }
                                    ]
                                },
                                1,
                                0
                            ]
                        }
                    }
                }
            }
        ]).option({ maxTimeMS: 10000 });

        // 2b. Tuition created directly from Tuition collection (accurate even if x-user-name header omitted)
        const tuitionCreatedByUserAgg = Tuition.aggregate([
            { $match: { createdAt: { $gte: start, $lte: end }, isSoftDelete: { $ne: true } } },
            {
                $group: {
                    _id: { $toLower: { $trim: { input: { $ifNull: ['$createdBy', ''] } } } },
                    displayName: { $first: '$createdBy' },
                    tuitionsCreated: { $sum: 1 }
                }
            }
        ]).option({ maxTimeMS: 10000 });

        // 3. StatusHistory aggregation (indexed on timestamp)
        const statusByUserAgg = StatusHistory.aggregate([
            { $match: { timestamp: { $gte: start, $lte: end } } },
            {
                $group: {
                    _id: { $toLower: { $trim: { input: { $ifNull: ['$changedBy', ''] } } } },
                    displayName: { $first: '$changedBy' },
                    teachersVerified: {
                        $sum: {
                            $cond: [
                                {
                                    $and: [
                                        { $eq: ['$module', 'RegTeacher'] },
                                        {
                                            $in: [
                                                { $toLower: { $ifNull: ['$newStatus', ''] } },
                                                ['verified', 'premium', 'elite', 'must advance', 'after confirmation', 'after salary', '30% advance', 'free - must advance']
                                            ]
                                        }
                                    ]
                                },
                                1,
                                0
                            ]
                        }
                    },
                    appliesProcessed: {
                        $sum: { $cond: [{ $eq: ['$module', 'TuitionApply'] }, 1, 0] }
                    },
                    appliesSelected: {
                        $sum: {
                            $cond: [
                                {
                                    $and: [
                                        { $eq: ['$module', 'TuitionApply'] },
                                        { $eq: [{ $toLower: { $ifNull: ['$newStatus', ''] } }, 'selected'] }
                                    ]
                                },
                                1,
                                0
                            ]
                        }
                    },
                    tuitionsConfirmed: {
                        $sum: {
                            $cond: [
                                {
                                    $and: [
                                        { $eq: ['$module', 'Tuition'] },
                                        {
                                            $in: [
                                                { $toLower: { $ifNull: ['$newStatus', ''] } },
                                                ['confirmed', 'confirm']
                                            ]
                                        }
                                    ]
                                },
                                1,
                                0
                            ]
                        }
                    },
                    tuitionsCancelled: {
                        $sum: {
                            $cond: [
                                {
                                    $and: [
                                        { $eq: ['$module', 'Tuition'] },
                                        {
                                            $in: [
                                                { $toLower: { $ifNull: ['$newStatus', ''] } },
                                                ['cancel', 'cancelled']
                                            ]
                                        }
                                    ]
                                },
                                1,
                                0
                            ]
                        }
                    },
                    tuitionsSuspended: {
                        $sum: {
                            $cond: [
                                {
                                    $and: [
                                        { $eq: ['$module', 'Tuition'] },
                                        {
                                            $in: [
                                                { $toLower: { $ifNull: ['$newStatus', ''] } },
                                                ['suspend', 'suspended']
                                            ]
                                        }
                                    ]
                                },
                                1,
                                0
                            ]
                        }
                    }
                }
            }
        ]).option({ maxTimeMS: 10000 });

        // 4. SMS Log aggregation (indexed on createdAt)
        const smsByUserAgg = SmsLog.aggregate([
            { $match: { createdAt: { $gte: start, $lte: end }, status: 'success' } },
            {
                $group: {
                    _id: { $toLower: { $trim: { input: { $ifNull: ['$sentBy', ''] } } } },
                    displayName: { $first: '$sentBy' },
                    smsSent: { $sum: 1 }
                }
            }
        ]).option({ maxTimeMS: 10000 });

        // 4b. Push Notification Log aggregation (indexed on createdAt)
        const pushByUserAgg = PushLog.aggregate([
            { $match: { createdAt: { $gte: start, $lte: end }, status: 'sent' } },
            {
                $group: {
                    _id: { $toLower: { $trim: { input: { $ifNull: ['$sentBy', ''] } } } },
                    displayName: { $first: '$sentBy' },
                    pushSent: { $sum: 1 }
                }
            }
        ]).option({ maxTimeMS: 10000 });

        // 5. ChatMessage agent replies (separate chatDB, indexed on sender + createdAt)
        const chatByUserAgg = ChatMessage.aggregate([
            { $match: { sender: 'agent', createdAt: { $gte: start, $lte: end } } },
            {
                $group: {
                    _id: { $toLower: { $trim: { input: { $ifNull: ['$senderName', ''] } } } },
                    displayName: { $first: '$senderName' },
                    chatReplies: { $sum: 1 }
                }
            }
        ]).option({ maxTimeMS: 10000 });

        // 6. Lightweight trend bucket aggregations (full fields for daily/monthly modal)
        const userRegex = filterUserClean
            ? { $regex: `^\\s*${filterUserClean.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*$`, $options: 'i' }
            : null;

        const attendanceTrendAgg = Attendance.aggregate([
            {
                $match: {
                    startTime: { $gte: start, $lte: end },
                    ...(userRegex ? { $or: [{ userName: userRegex }, { name: userRegex }, { userId: userRegex }] } : {})
                }
            },
            {
                $project: {
                    bucket: { $dateToString: { format: dateFormat, date: '$startTime', timezone: tz } },
                    dayBucket: { $dateToString: { format: '%Y-%m-%d', date: '$startTime', timezone: tz } },
                    rawMinutes: {
                        $cond: [
                            { $and: [{ $ne: ['$endTime', null] }, { $gt: ['$endTime', '$startTime'] }] },
                            { $divide: [{ $subtract: ['$endTime', '$startTime'] }, 60000] },
                            { $min: [960, { $max: [0, { $divide: [{ $subtract: [now, '$startTime'] }, 60000] }] }] }
                        ]
                    }
                }
            },
            {
                $group: {
                    _id: '$bucket',
                    days: { $addToSet: '$dayBucket' },
                    totalMinutes: { $sum: { $min: ['$rawMinutes', 960] } }
                }
            },
            { $project: { daysPresent: { $size: '$days' }, totalMinutes: { $round: ['$totalMinutes', 0] } } },
            { $sort: { _id: 1 } }
        ]).option({ maxTimeMS: 10000 });

        const tuitionCreatedTrendAgg = Tuition.aggregate([
            {
                $match: {
                    createdAt: { $gte: start, $lte: end },
                    isSoftDelete: { $ne: true },
                    ...(userRegex ? { createdBy: userRegex } : {})
                }
            },
            {
                $group: {
                    _id: { $dateToString: { format: dateFormat, date: '$createdAt', timezone: tz } },
                    tuitionsCreated: { $sum: 1 }
                }
            },
            { $sort: { _id: 1 } }
        ]).option({ maxTimeMS: 10000 });

        const smsTrendAgg = SmsLog.aggregate([
            {
                $match: {
                    createdAt: { $gte: start, $lte: end },
                    status: 'success',
                    ...(userRegex ? { sentBy: userRegex } : {})
                }
            },
            {
                $group: {
                    _id: { $dateToString: { format: dateFormat, date: '$createdAt', timezone: tz } },
                    smsSent: { $sum: 1 }
                }
            },
            { $sort: { _id: 1 } }
        ]).option({ maxTimeMS: 10000 });

        const pushTrendAgg = PushLog.aggregate([
            {
                $match: {
                    createdAt: { $gte: start, $lte: end },
                    status: 'sent',
                    ...(userRegex ? { sentBy: userRegex } : {})
                }
            },
            {
                $group: {
                    _id: { $dateToString: { format: dateFormat, date: '$createdAt', timezone: tz } },
                    pushSent: { $sum: 1 }
                }
            },
            { $sort: { _id: 1 } }
        ]).option({ maxTimeMS: 10000 });

        const chatTrendAgg = ChatMessage.aggregate([
            {
                $match: {
                    sender: 'agent',
                    createdAt: { $gte: start, $lte: end },
                    ...(userRegex ? { senderName: userRegex } : {})
                }
            },
            {
                $group: {
                    _id: { $dateToString: { format: dateFormat, date: '$createdAt', timezone: tz } },
                    chatReplies: { $sum: 1 }
                }
            },
            { $sort: { _id: 1 } }
        ]).option({ maxTimeMS: 10000 });

        const activityTrendAgg = ActivityLog.aggregate([
            {
                $match: {
                    timestamp: { $gte: start, $lte: end },
                    ...(userRegex ? { user: userRegex } : {})
                }
            },
            {
                $group: {
                    _id: { $dateToString: { format: dateFormat, date: '$timestamp', timezone: tz } },
                    actions: { $sum: 1 },
                    tuitionCreatesLog: {
                        $sum: {
                            $cond: [
                                {
                                    $and: [
                                        { $eq: ['$action', 'Create'] },
                                        { $eq: [{ $toLower: { $ifNull: ['$module', ''] } }, 'tuition'] }
                                    ]
                                },
                                1,
                                0
                            ]
                        }
                    }
                }
            },
            { $sort: { _id: 1 } }
        ]).option({ maxTimeMS: 10000 });

        const statusTrendAgg = StatusHistory.aggregate([
            {
                $match: {
                    timestamp: { $gte: start, $lte: end },
                    ...(filterUserClean ? { changedBy: { $regex: `^${filterUserClean.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, $options: 'i' } } : {})
                }
            },
            {
                $group: {
                    _id: { $dateToString: { format: dateFormat, date: '$timestamp', timezone: tz } },
                    tuitionsConfirmed: {
                        $sum: {
                            $cond: [
                                {
                                    $and: [
                                        { $eq: ['$module', 'Tuition'] },
                                        { $in: [{ $toLower: { $ifNull: ['$newStatus', ''] } }, ['confirmed', 'confirm']] }
                                    ]
                                },
                                1,
                                0
                            ]
                        }
                    },
                    tuitionsCancelled: {
                        $sum: {
                            $cond: [
                                {
                                    $and: [
                                        { $eq: ['$module', 'Tuition'] },
                                        { $in: [{ $toLower: { $ifNull: ['$newStatus', ''] } }, ['cancel', 'cancelled']] }
                                    ]
                                },
                                1,
                                0
                            ]
                        }
                    },
                    tuitionsSuspended: {
                        $sum: {
                            $cond: [
                                {
                                    $and: [
                                        { $eq: ['$module', 'Tuition'] },
                                        { $in: [{ $toLower: { $ifNull: ['$newStatus', ''] } }, ['suspend', 'suspended']] }
                                    ]
                                },
                                1,
                                0
                            ]
                        }
                    },
                    appliesSelected: {
                        $sum: {
                            $cond: [
                                {
                                    $and: [
                                        { $eq: ['$module', 'TuitionApply'] },
                                        { $eq: [{ $toLower: { $ifNull: ['$newStatus', ''] } }, 'selected'] }
                                    ]
                                },
                                1,
                                0
                            ]
                        }
                    },
                    teachersVerified: {
                        $sum: {
                            $cond: [
                                {
                                    $and: [
                                        { $eq: ['$module', 'RegTeacher'] },
                                        {
                                            $in: [
                                                { $toLower: { $ifNull: ['$newStatus', ''] } },
                                                ['verified', 'premium', 'elite', 'must advance', 'after confirmation', 'after salary', '30% advance', 'free - must advance']
                                            ]
                                        }
                                    ]
                                },
                                1,
                                0
                            ]
                        }
                    }
                }
            },
            { $sort: { _id: 1 } }
        ]).option({ maxTimeMS: 10000 });

        // 6b. Selected applies in this date range — uses { module: 1, newStatus: 1, timestamp: -1 } index directly + hard RAM cap
        const selectedAppliesQuery = StatusHistory.aggregate([
            {
                $match: {
                    module: 'TuitionApply',
                    newStatus: { $in: SELECTED_STATUS_VARIANTS },
                    timestamp: { $gte: start, $lte: end }
                }
            },
            { $limit: MAX_SELECTED_EVENTS_MAIN },
            {
                $project: {
                    changedBy: 1,
                    resourceId: 1,
                    tuitionCode: 1,
                    bucket: { $dateToString: { format: dateFormat, date: '$timestamp', timezone: tz } }
                }
            }
        ]).option({ maxTimeMS: 10000 });

        const [
            attRes,
            actRes,
            tuitionCreatedRes,
            statRes,
            smsRes,
            pushRes,
            chatRes,
            attTrendRes,
            tuitionCreatedTrendRes,
            smsTrendRes,
            pushTrendRes,
            chatTrendRes,
            actTrendRes,
            statTrendRes,
            selectedAppliesRes
        ] = await Promise.allSettled([
            attendanceAgg,
            activityByUserAgg,
            tuitionCreatedByUserAgg,
            statusByUserAgg,
            smsByUserAgg,
            pushByUserAgg,
            chatByUserAgg,
            attendanceTrendAgg,
            tuitionCreatedTrendAgg,
            smsTrendAgg,
            pushTrendAgg,
            chatTrendAgg,
            activityTrendAgg,
            statusTrendAgg,
            selectedAppliesQuery
        ]);

        const empMap = new Map();
        const ensureEmp = (rawKey, displayName) => {
            const key = normKey(rawKey);
            if (isExcluded(key)) return null;
            if (!empMap.has(key)) {
                empMap.set(key, {
                    key,
                    name: String(displayName || rawKey || '').trim(),
                    daysPresent: 0,
                    sessions: 0,
                    totalMinutes: 0,
                    totalActions: 0,
                    creates: 0,
                    edits: 0,
                    deletes: 0,
                    teachersVerified: 0,
                    appliesProcessed: 0,
                    appliesSelected: 0,
                    appliesGotTuition: 0,
                    tuitionsCreated: 0,
                    tuitionsConfirmed: 0,
                    tuitionsCancelled: 0,
                    tuitionsSuspended: 0,
                    smsSent: 0,
                    pushSent: 0,
                    chatReplies: 0,
                    score: 0
                });
            }
            return empMap.get(key);
        };

        if (attRes.status === 'fulfilled') {
            for (const row of attRes.value) {
                const emp = ensureEmp(row._id?.actor, row.displayName);
                if (!emp) continue;
                emp.daysPresent = row.daysPresent || 0;
                emp.sessions = row.sessions || 0;
                emp.totalMinutes = row.totalMinutes || 0;
            }
        }
        if (actRes.status === 'fulfilled') {
            for (const row of actRes.value) {
                const emp = ensureEmp(row._id, row.displayName);
                if (!emp) continue;
                emp.totalActions = row.totalActions || 0;
                emp.creates = row.creates || 0;
                emp.edits = row.edits || 0;
                emp.deletes = row.deletes || 0;
                emp.tuitionsCreated = Math.max(emp.tuitionsCreated, row.tuitionCreatesLog || 0);
            }
        }
        if (tuitionCreatedRes.status === 'fulfilled') {
            for (const row of tuitionCreatedRes.value) {
                const emp = ensureEmp(row._id, row.displayName);
                if (!emp) continue;
                emp.tuitionsCreated = Math.max(emp.tuitionsCreated, row.tuitionsCreated || 0);
            }
        } else {
            console.error('tuitionCreatedByUserAgg failed:', tuitionCreatedRes.reason);
        }
        if (statRes.status === 'fulfilled') {
            for (const row of statRes.value) {
                const emp = ensureEmp(row._id, row.displayName);
                if (!emp) continue;
                emp.teachersVerified = row.teachersVerified || 0;
                emp.appliesProcessed = row.appliesProcessed || 0;
                emp.appliesSelected = row.appliesSelected || 0;
                emp.tuitionsConfirmed = row.tuitionsConfirmed || 0;
                emp.tuitionsCancelled = row.tuitionsCancelled || 0;
                emp.tuitionsSuspended = row.tuitionsSuspended || 0;
            }
        }
        if (smsRes.status === 'fulfilled') {
            for (const row of smsRes.value) {
                const emp = ensureEmp(row._id, row.displayName);
                if (!emp) continue;
                emp.smsSent = row.smsSent || 0;
            }
        }
        if (pushRes.status === 'fulfilled') {
            for (const row of pushRes.value) {
                const emp = ensureEmp(row._id, row.displayName);
                if (!emp) continue;
                emp.pushSent = row.pushSent || 0;
            }
        }
        if (chatRes.status === 'fulfilled') {
            for (const row of chatRes.value) {
                const emp = ensureEmp(row._id, row.displayName);
                if (!emp) continue;
                emp.chatReplies = row.chatReplies || 0;
            }
        }

        // Strict cohort conversion: applies selected in date range whose (tuitionCode + premiumCode) has a Payment record (any payment date)
        const gotTuitionByBucket = new Map();
        if (selectedAppliesRes.status === 'fulfilled' && selectedAppliesRes.value.length > 0) {
            try {
                const events = selectedAppliesRes.value;
                const validApplyIds = Array.from(
                    new Set(
                        events
                            .map((ev) => String(ev.resourceId || '').trim())
                            .filter((id) => mongoose.Types.ObjectId.isValid(id))
                    )
                );

                if (validApplyIds.length > 0) {
                    const applies = await findInBatches(
                        TuitionApply,
                        '_id',
                        validApplyIds,
                        'tuitionCode premiumCode',
                        10000
                    );

                    const applyById = new Map();
                    const tuitionCodeSet = new Set();
                    for (const a of applies) {
                        const tc = String(a.tuitionCode || '').trim();
                        const pc = String(a.premiumCode || '').trim();
                        applyById.set(String(a._id), { tc, pc });
                        if (tc && pc) tuitionCodeSet.add(tc);
                    }

                    const tuitionCodes = Array.from(tuitionCodeSet);
                    if (tuitionCodes.length > 0) {
                        // Batched lookup via existing tuitionCode index — NO date filter on Payment
                        const payments = await findInBatches(
                            Payment,
                            'tuitionCode',
                            tuitionCodes,
                            'tuitionCode premiumCode',
                            10000
                        );

                        const paymentPairSet = new Set();
                        for (const p of payments) {
                            const tc = normKey(p.tuitionCode);
                            const pc = normKey(p.premiumCode);
                            if (tc && pc) {
                                paymentPairSet.add(`${tc}|${pc}`);
                            }
                        }

                        const seenEmpApply = new Set();
                        const seenBucketApply = new Set();
                        for (const ev of events) {
                            const actorKey = normKey(ev.changedBy);
                            if (isExcluded(actorKey)) continue;
                            const applyId = String(ev.resourceId || '').trim();
                            const apply = applyById.get(applyId);
                            if (!apply) continue;
                            const tc = normKey(apply.tc);
                            const pc = normKey(apply.pc);
                            if (!tc || !pc) continue;
                            if (!paymentPairSet.has(`${tc}|${pc}`)) continue;

                            const empApplyKey = `${actorKey}|${applyId}`;
                            if (!seenEmpApply.has(empApplyKey)) {
                                seenEmpApply.add(empApplyKey);
                                const emp = ensureEmp(actorKey, ev.changedBy);
                                if (emp) emp.appliesGotTuition += 1;
                            }

                            if ((!filterUserClean || actorKey === filterUserClean) && ev.bucket) {
                                const bucketApplyKey = `${ev.bucket}|${applyId}`;
                                if (!seenBucketApply.has(bucketApplyKey)) {
                                    seenBucketApply.add(bucketApplyKey);
                                    gotTuitionByBucket.set(ev.bucket, (gotTuitionByBucket.get(ev.bucket) || 0) + 1);
                                }
                            }
                        }
                    }
                }
            } catch (convErr) {
                console.error('apply conversion check failed:', convErr);
            }
        }

        const allEmployees = Array.from(empMap.values())
            .map((emp) => ({
                ...emp,
                hoursWorked: Number((emp.totalMinutes / 60).toFixed(1)),
                score:
                    emp.tuitionsConfirmed * 10 +
                    emp.appliesSelected * 4 +
                    emp.teachersVerified * 5 +
                    emp.appliesProcessed * 1 +
                    emp.smsSent * 1 +
                    emp.pushSent * 1 +
                    emp.chatReplies * 1
            }))
            .sort((a, b) => b.score - a.score || b.totalActions - a.totalActions);

        const employeeOptions = allEmployees.map((e) => e.name).sort((a, b) => a.localeCompare(b));
        const filteredEmployees = filterUserClean
            ? allEmployees.filter((e) => e.key === filterUserClean)
            : allEmployees;

        const summary = filteredEmployees.reduce(
            (acc, e) => {
                acc.totalEmployees += 1;
                acc.totalMinutes += e.totalMinutes;
                acc.totalActions += e.totalActions;
                acc.tuitionsCreated += e.tuitionsCreated;
                acc.tuitionsConfirmed += e.tuitionsConfirmed;
                acc.tuitionsCancelled += e.tuitionsCancelled;
                acc.tuitionsSuspended += e.tuitionsSuspended;
                acc.appliesSelected += e.appliesSelected;
                acc.appliesGotTuition += e.appliesGotTuition;
                acc.teachersVerified += e.teachersVerified;
                acc.appliesProcessed += e.appliesProcessed;
                acc.smsSent += e.smsSent;
                acc.pushSent += e.pushSent;
                acc.chatReplies += e.chatReplies;
                return acc;
            },
            {
                totalEmployees: 0,
                totalMinutes: 0,
                totalActions: 0,
                tuitionsCreated: 0,
                tuitionsConfirmed: 0,
                tuitionsCancelled: 0,
                tuitionsSuspended: 0,
                appliesSelected: 0,
                appliesGotTuition: 0,
                teachersVerified: 0,
                appliesProcessed: 0,
                smsSent: 0,
                pushSent: 0,
                chatReplies: 0
            }
        );
        summary.totalHours = Number((summary.totalMinutes / 60).toFixed(1));

        // Merge trend buckets
        const trendMap = new Map();
        const ensureBucket = (bucket) => {
            if (!trendMap.has(bucket)) {
                trendMap.set(bucket, {
                    bucket,
                    daysPresent: 0,
                    hoursWorked: 0,
                    actions: 0,
                    tuitionsCreated: 0,
                    tuitionsConfirmed: 0,
                    tuitionsCancelled: 0,
                    tuitionsSuspended: 0,
                    appliesSelected: 0,
                    appliesGotTuition: 0,
                    teachersVerified: 0,
                    smsSent: 0,
                    pushSent: 0,
                    chatReplies: 0
                });
            }
            return trendMap.get(bucket);
        };
        if (attTrendRes.status === 'fulfilled') {
            for (const row of attTrendRes.value) {
                if (!row._id) continue;
                const b = ensureBucket(row._id);
                b.daysPresent = row.daysPresent || 0;
                b.hoursWorked = Number(((row.totalMinutes || 0) / 60).toFixed(1));
            }
        }
        if (tuitionCreatedTrendRes.status === 'fulfilled') {
            for (const row of tuitionCreatedTrendRes.value) {
                if (!row._id) continue;
                const b = ensureBucket(row._id);
                b.tuitionsCreated = Math.max(b.tuitionsCreated, row.tuitionsCreated || 0);
            }
        } else {
            console.error('tuitionCreatedTrendAgg failed:', tuitionCreatedTrendRes.reason);
        }
        if (smsTrendRes.status === 'fulfilled') {
            for (const row of smsTrendRes.value) {
                if (!row._id) continue;
                ensureBucket(row._id).smsSent = row.smsSent || 0;
            }
        }
        if (pushTrendRes.status === 'fulfilled') {
            for (const row of pushTrendRes.value) {
                if (!row._id) continue;
                ensureBucket(row._id).pushSent = row.pushSent || 0;
            }
        }
        if (chatTrendRes.status === 'fulfilled') {
            for (const row of chatTrendRes.value) {
                if (!row._id) continue;
                ensureBucket(row._id).chatReplies = row.chatReplies || 0;
            }
        }
        if (actTrendRes.status === 'fulfilled') {
            for (const row of actTrendRes.value) {
                if (!row._id) continue;
                const b = ensureBucket(row._id);
                b.actions = row.actions || 0;
                b.tuitionsCreated = Math.max(b.tuitionsCreated, row.tuitionCreatesLog || 0);
            }
        }
        if (statTrendRes.status === 'fulfilled') {
            for (const row of statTrendRes.value) {
                if (!row._id) continue;
                const b = ensureBucket(row._id);
                b.tuitionsConfirmed = row.tuitionsConfirmed || 0;
                b.tuitionsCancelled = row.tuitionsCancelled || 0;
                b.tuitionsSuspended = row.tuitionsSuspended || 0;
                b.appliesSelected = row.appliesSelected || 0;
                b.teachersVerified = row.teachersVerified || 0;
            }
        }
        for (const [bucket, count] of gotTuitionByBucket.entries()) {
            ensureBucket(bucket).appliesGotTuition = count;
        }
        const trend = Array.from(trendMap.values()).sort((a, b) => a.bucket.localeCompare(b.bucket));

        const payload = {
            success: true,
            range: { start: start.toISOString(), end: end.toISOString(), groupBy: safeGroupBy },
            summary,
            employees: filteredEmployees,
            employeeOptions,
            trend,
            partialWarnings: {
                chatUnavailable: chatRes.status === 'rejected'
            }
        };

        if (empPerfCache.size >= EMP_PERF_MAX_CACHE_KEYS) {
            const firstKey = empPerfCache.keys().next().value;
            empPerfCache.delete(firstKey);
        }
        empPerfCache.set(cacheKey, { ts: Date.now(), data: payload });

        res.json({ ...payload, cached: false });
    } catch (err) {
        console.error('Employee performance report error:', err);
        res.status(500).json({ success: false, message: 'Failed to generate employee performance report' });
    }
});

// GET /api/report/employee-performance/got-tuition-details
// Lazy drill-down endpoint returning matched TuitionApply + Payment rows for the exact same cohort as appliesGotTuition
router.get('/employee-performance/got-tuition-details', authMiddleware, async (req, res) => {
    try {
        if (req.user?.role !== 'superadmin') {
            return res.status(403).json({ success: false, message: 'Access denied. Superadmin only.' });
        }

        const { startDate, endDate, user = '' } = req.query;
        const now = new Date();
        const defaultStart = new Date(now.getFullYear(), now.getMonth(), 1);
        const start = startDate ? new Date(`${startDate}T00:00:00.000+06:00`) : defaultStart;
        const end = endDate ? new Date(`${endDate}T23:59:59.999+06:00`) : now;

        if (Number.isNaN(start.getTime()) || Number.isNaN(end.getTime())) {
            return res.status(400).json({ success: false, message: 'Invalid date range.' });
        }
        if (end < start) {
            return res.status(400).json({ success: false, message: 'End date must be on or after start date.' });
        }
        const diffDays = (end.getTime() - start.getTime()) / (1000 * 60 * 60 * 24);
        if (diffDays > 366) {
            return res.status(400).json({ success: false, message: 'Date range cannot exceed 366 days.' });
        }

        const normKey = (val) => String(val || '').trim().toLowerCase();
        const isExcluded = (val) => EXCLUDED_ACTORS.has(normKey(val));
        const filterUserClean = normKey(user);
        const cacheKey = `${startDate || ''}|${endDate || ''}|${filterUserClean}`;
        const cached = gotTuitionDetailsCache.get(cacheKey);
        if (cached && Date.now() - cached.ts < EMP_PERF_CACHE_TTL_MS) {
            return res.json({ ...cached.data, cached: true });
        }

        const matchStage = {
            module: 'TuitionApply',
            newStatus: { $in: SELECTED_STATUS_VARIANTS },
            timestamp: { $gte: start, $lte: end },
            ...(filterUserClean
                ? {
                      changedBy: {
                          $regex: `^\\s*${filterUserClean.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*$`,
                          $options: 'i'
                      }
                  }
                : {})
        };

        const events = await StatusHistory.find(matchStage)
            .select('changedBy resourceId tuitionCode timestamp')
            .sort({ timestamp: -1 })
            .limit(MAX_SELECTED_EVENTS_DETAILS)
            .lean()
            .maxTimeMS(10000);

        const filteredEvents = events.filter((ev) => !isExcluded(ev.changedBy));

        const validApplyIds = Array.from(
            new Set(
                filteredEvents
                    .map((ev) => String(ev.resourceId || '').trim())
                    .filter((id) => mongoose.Types.ObjectId.isValid(id))
            )
        );

        if (validApplyIds.length === 0) {
            const emptyPayload = {
                success: true,
                items: [],
                truncated: false,
                summary: { totalMatched: 0, totalFee: 0, totalReceived: 0, totalDue: 0 }
            };
            setBoundedCache(gotTuitionDetailsCache, cacheKey, emptyPayload);
            return res.json({ ...emptyPayload, cached: false });
        }

        const applies = await findInBatches(
            TuitionApply,
            '_id',
            validApplyIds,
            'tuitionCode premiumCode name phone status appliedAt',
            10000
        );

        const applyById = new Map();
        const tuitionCodeSet = new Set();
        for (const a of applies) {
            const tc = String(a.tuitionCode || '').trim();
            const pc = String(a.premiumCode || '').trim();
            applyById.set(String(a._id), a);
            if (tc && pc) tuitionCodeSet.add(tc);
        }

        const tuitionCodes = Array.from(tuitionCodeSet);
        if (tuitionCodes.length === 0) {
            const emptyPayload = {
                success: true,
                items: [],
                truncated: false,
                summary: { totalMatched: 0, totalFee: 0, totalReceived: 0, totalDue: 0 }
            };
            setBoundedCache(gotTuitionDetailsCache, cacheKey, emptyPayload);
            return res.json({ ...emptyPayload, cached: false });
        }

        // Strict match on (tuitionCode + premiumCode) — NO date filter on Payment, batched for DB safety
        const payments = await findInBatches(
            Payment,
            'tuitionCode',
            tuitionCodes,
            'tuitionCode premiumCode tutorName tutorNumber paymentStatus tuitionSalary totalPaymentTk totalReceivedTk duePayment createdAt',
            10000
        );

        const paymentByPair = new Map();
        for (const p of payments) {
            const tc = normKey(p.tuitionCode);
            const pc = normKey(p.premiumCode);
            if (tc && pc) {
                const pairKey = `${tc}|${pc}`;
                if (!paymentByPair.has(pairKey)) {
                    paymentByPair.set(pairKey, p);
                }
            }
        }

        const toNum = (v) => {
            const n = parseFloat(String(v || '0').replace(/[^0-9.-]/g, ''));
            return Number.isFinite(n) ? n : 0;
        };

        const seenEmpApply = new Set();
        const items = [];
        let totalFee = 0;
        let totalReceived = 0;
        let totalDue = 0;

        for (const ev of filteredEvents) {
            const actorKey = normKey(ev.changedBy);
            const applyId = String(ev.resourceId || '').trim();
            const apply = applyById.get(applyId);
            if (!apply) continue;

            const tc = normKey(apply.tuitionCode);
            const pc = normKey(apply.premiumCode);
            if (!tc || !pc) continue;

            const payment = paymentByPair.get(`${tc}|${pc}`);
            if (!payment) continue;

            const dedupeKey = `${actorKey}|${applyId}`;
            if (seenEmpApply.has(dedupeKey)) continue;
            seenEmpApply.add(dedupeKey);

            const fee = toNum(payment.totalPaymentTk);
            const received = toNum(payment.totalReceivedTk);
            const due = toNum(payment.duePayment);

            totalFee += fee;
            totalReceived += received;
            totalDue += due;

            items.push({
                applyId,
                tuitionCode: String(apply.tuitionCode || '').trim(),
                teacherCode: String(apply.premiumCode || '').trim(),
                teacherName: apply.name || payment.tutorName || '-',
                teacherPhone: apply.phone || payment.tutorNumber || '-',
                applyStatus: apply.status || 'selected',
                selectedBy: String(ev.changedBy || '').trim(),
                selectedAt: ev.timestamp,
                paymentId: String(payment._id),
                paymentStatus: payment.paymentStatus || '-',
                tuitionSalary: payment.tuitionSalary || '-',
                totalPaymentTk: fee,
                totalReceivedTk: received,
                duePayment: due,
                paymentCreatedAt: payment.createdAt || ''
            });
        }

        const truncated = items.length > MAX_DETAIL_RESPONSE_ROWS;
        const payload = {
            success: true,
            items: truncated ? items.slice(0, MAX_DETAIL_RESPONSE_ROWS) : items,
            truncated,
            summary: {
                totalMatched: items.length,
                totalFee: Number(totalFee.toFixed(2)),
                totalReceived: Number(totalReceived.toFixed(2)),
                totalDue: Number(totalDue.toFixed(2))
            }
        };
        setBoundedCache(gotTuitionDetailsCache, cacheKey, payload);
        res.json({ ...payload, cached: false });
    } catch (err) {
        console.error('Got tuition details error:', err);
        res.status(500).json({ success: false, message: 'Failed to load matched apply & payment list' });
    }
});

module.exports = router;
