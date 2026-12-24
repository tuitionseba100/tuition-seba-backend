require('dotenv').config();
const dns = require('node:dns');
dns.setServers(['8.8.8.8', '1.1.1.1']);

const mongoose = require('mongoose');
const moment = require('moment-timezone');
const Payment = require('../models/Payment');
const RegTeacher = require('../models/RegTeacher');

const VERIFIED_OR_SUPERIOR = new Set(['verified', 'premium', 'elite']);

async function run() {
    const dryRun = process.argv.includes('--dry-run');
    try {
        console.log(`Connecting to MongoDB... (dryRun=${dryRun})`);
        await mongoose.connect(process.env.DB_URI);
        console.log('MongoDB connected.');

        const payments = await Payment.find({
            paymentStatus: { $regex: /^fully paid$/i },
            $or: [
                { teacherFollowUpDate: { $exists: false } },
                { teacherFollowUpDate: null }
            ]
        })
            .select('_id premiumCode tuitionCode')
            .lean();

        console.log(`Found ${payments.length} legacy 'fully paid' payments without teacherFollowUpDate.`);

        const codes = [...new Set(payments.map((p) => String(p.premiumCode || '').trim()).filter(Boolean))];
        const teachers = await RegTeacher.find({ premiumCode: { $in: codes } })
            .select('premiumCode status')
            .lean();

        const teacherStatusMap = new Map();
        teachers.forEach((t) => {
            if (t.premiumCode) {
                teacherStatusMap.set(String(t.premiumCode).trim(), String(t.status || '').trim().toLowerCase());
            }
        });

        const toMigrateIds = [];
        let skippedVerifiedOrSuperior = 0;

        for (const p of payments) {
            const code = String(p.premiumCode || '').trim();
            const status = teacherStatusMap.get(code) || '';
            if (VERIFIED_OR_SUPERIOR.has(status)) {
                skippedVerifiedOrSuperior += 1;
            } else {
                toMigrateIds.push(p._id);
            }
        }

        const todayBD = new Date(`${moment().tz('Asia/Dhaka').format('YYYY-MM-DD')}T00:00:00.000Z`);
        console.log(`Eligible to migrate (NOT verified/Premium/Elite): ${toMigrateIds.length}`);
        console.log(`Skipped (verified/Premium/Elite): ${skippedVerifiedOrSuperior}`);
        console.log(`Target teacherFollowUpDate (BD today): ${todayBD.toISOString()}`);

        if (dryRun) {
            console.log('Dry-run complete. No documents were modified.');
        } else if (toMigrateIds.length > 0) {
            const result = await Payment.updateMany(
                { _id: { $in: toMigrateIds } },
                {
                    $set: {
                        teacherFollowUpDate: todayBD,
                        teacherFollowUpStage: 'post_fully_paid',
                        teacherFollowUpDone: false
                    }
                }
            );
            console.log(`Migration complete. Matched: ${result.matchedCount}, Modified: ${result.modifiedCount}`);
        } else {
            console.log('Nothing to migrate.');
        }
    } catch (err) {
        console.error('Migration error:', err);
        process.exitCode = 1;
    } finally {
        await mongoose.disconnect();
    }
}

run();
