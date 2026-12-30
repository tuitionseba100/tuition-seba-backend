const path = require('path');
const dns = require('dns');
dns.setServers(['8.8.8.8', '1.1.1.1']);
require('dotenv').config({ path: path.resolve(__dirname, '../.env') });
const mongoose = require('mongoose');
const Lead = require('../models/Lead');
const RegTeacher = require('../models/RegTeacher');
const { toLast10Digits, getPhoneVariants } = require('../utils/leadSync');

async function run() {
    const mongoUri = process.env.DB_URI || process.env.MONGO_URI || process.env.MONGODB_URI;
    if (!mongoUri) {
        throw new Error('Missing DB_URI / MONGO_URI / MONGODB_URI in environment');
    }

    await mongoose.connect(mongoUri);
    console.log('Connected to MongoDB');

    const candidateLeads = await Lead.find({
        status: { $not: /^(confirmed|cancel|cancelled|canceled|suspended)$/i }
    })
        .select('_id phone number status')
        .lean();

    console.log(`Found ${candidateLeads.length} non-confirmed/non-cancelled/non-suspended leads`);

    if (candidateLeads.length === 0) {
        await mongoose.disconnect();
        return;
    }

    const variantSet = new Set();
    candidateLeads.forEach((lead) => {
        [lead.phone, lead.number].forEach((p) => {
            getPhoneVariants(p).forEach((v) => variantSet.add(v));
        });
    });

    const variants = [...variantSet];
    const matchedPhone10Set = new Set();

    // Query RegTeacher in chunks of 2000 phone variants to keep $in queries light
    const CHUNK_SIZE = 2000;
    for (let i = 0; i < variants.length; i += CHUNK_SIZE) {
        const chunk = variants.slice(i, i + CHUNK_SIZE);
        const teachers = await RegTeacher.find({
            $or: [
                { phone: { $in: chunk } },
                { alternativePhone: { $in: chunk } },
                { whatsapp: { $in: chunk } }
            ]
        })
            .select('phone alternativePhone whatsapp')
            .lean();

        teachers.forEach((t) => {
            [t.phone, t.alternativePhone, t.whatsapp].forEach((num) => {
                const k = toLast10Digits(num);
                if (k) matchedPhone10Set.add(k);
            });
        });
    }

    const idsToConfirm = candidateLeads
        .filter((lead) => {
            const k1 = toLast10Digits(lead.phone);
            const k2 = toLast10Digits(lead.number);
            return (k1 && matchedPhone10Set.has(k1)) || (k2 && matchedPhone10Set.has(k2));
        })
        .map((lead) => lead._id);

    console.log(`Matched ${idsToConfirm.length} leads with existing RegTeacher biodata`);

    if (idsToConfirm.length > 0) {
        const result = await Lead.updateMany(
            { _id: { $in: idsToConfirm } },
            { $set: { status: 'confirmed' } }
        );
        console.log(`Updated ${result.modifiedCount} leads to 'confirmed'`);
    }

    await mongoose.disconnect();
    console.log('Done.');
}

run().catch((err) => {
    console.error('Backfill failed:', err);
    process.exit(1);
});
