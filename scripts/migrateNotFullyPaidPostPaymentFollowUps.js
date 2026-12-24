require('dotenv').config();
const dns = require('node:dns');
dns.setServers(['8.8.8.8', '1.1.1.1']);

const mongoose = require('mongoose');
const moment = require('moment-timezone');
const Payment = require('../models/Payment');

async function run() {
    const dryRun = process.argv.includes('--dry-run');
    try {
        console.log(`Connecting to MongoDB... (dryRun=${dryRun})`);
        await mongoose.connect(process.env.DB_URI);
        console.log('MongoDB connected.');

        const filter = {
            paymentStatus: { $not: /^fully paid$/i },
            $or: [
                { teacherFollowUpDate: { $exists: false } },
                { teacherFollowUpDate: null }
            ]
        };

        const count = await Payment.countDocuments(filter);
        const todayBD = new Date(`${moment().tz('Asia/Dhaka').format('YYYY-MM-DD')}T00:00:00.000Z`);

        console.log(`Found ${count} legacy NOT 'fully paid' payments without teacherFollowUpDate.`);
        console.log(`Target teacherFollowUpDate (BD today): ${todayBD.toISOString()}`);

        if (dryRun) {
            console.log('Dry-run complete. No documents were modified.');
        } else if (count > 0) {
            const result = await Payment.updateMany(filter, {
                $set: {
                    teacherFollowUpDate: todayBD,
                    teacherFollowUpStage: 'post_create',
                    teacherFollowUpDone: false
                }
            });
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
