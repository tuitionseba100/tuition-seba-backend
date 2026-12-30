const path = require('path');
const dns = require('dns');
dns.setServers(['8.8.8.8', '1.1.1.1']);
require('dotenv').config({ path: path.resolve(__dirname, '../.env') });

const mongoose = require('mongoose');
const Lead = require('../models/Lead');
const RegTeacher = require('../models/RegTeacher');
const { extractLast10Set } = require('../utils/leadSync');

async function run() {
    const mongoUri = process.env.DB_URI || process.env.MONGO_URI || process.env.MONGODB_URI;
    await mongoose.connect(mongoUri);

    const [leads, teachers] = await Promise.all([
        Lead.find({}).select('_id phone number status').sort({ _id: -1 }).lean(),
        RegTeacher.find({}).select('phone alternativePhone whatsapp').lean()
    ]);

    const regPhone10Set = new Set();
    teachers.forEach((t) => {
        [t.phone, t.alternativePhone, t.whatsapp].forEach((num) => {
            extractLast10Set(num).forEach((k) => regPhone10Set.add(k));
        });
    });

    const groups = new Map();
    let noPhoneLeads = 0;
    leads.forEach((lead) => {
        const keys = new Set([
            ...extractLast10Set(lead.phone),
            ...extractLast10Set(lead.number)
        ]);
        if (keys.size === 0) {
            noPhoneLeads++;
            return;
        }
        // Use first normalized 10-digit phone as group key
        const key = [...keys][0];
        if (!groups.has(key)) groups.set(key, []);
        groups.get(key).push(lead);
    });

    let dupGroupsTotal = 0;
    let dupTotalRecords = 0;
    let dupExtraRecords = 0;

    let bioYesGroups = 0;
    let bioYesExtra = 0;
    let bioNoGroups = 0;
    let bioNoExtra = 0;

    const statusCountsAllDupRecords = {};
    const statusCountsBioYesExtra = {};
    const statusCountsBioNoExtra = {};

    for (const [key, list] of groups.entries()) {
        if (list.length <= 1) continue;
        dupGroupsTotal++;
        dupTotalRecords += list.length;
        const extraCount = list.length - 1;
        dupExtraRecords += extraCount;

        const hasBio = regPhone10Set.has(key);
        if (hasBio) {
            bioYesGroups++;
            bioYesExtra += extraCount;
        } else {
            bioNoGroups++;
            bioNoExtra += extraCount;
        }

        // Count statuses across all records in duplicate groups, and across extra records (after keeping 1)
        list.forEach((item) => {
            const st = String(item.status || 'none').trim().toLowerCase();
            statusCountsAllDupRecords[st] = (statusCountsAllDupRecords[st] || 0) + 1;
        });

        // Simulate keeping 1st confirmed, else newest (_id desc)
        const sorted = [...list].sort((a, b) => {
            const aConf = String(a.status || '').trim().toLowerCase() === 'confirmed' ? 1 : 0;
            const bConf = String(b.status || '').trim().toLowerCase() === 'confirmed' ? 1 : 0;
            if (bConf !== aConf) return bConf - aConf;
            return String(b._id).localeCompare(String(a._id));
        });
        const extras = sorted.slice(1);
        extras.forEach((item) => {
            const st = String(item.status || 'none').trim().toLowerCase();
            if (hasBio) {
                statusCountsBioYesExtra[st] = (statusCountsBioYesExtra[st] || 0) + 1;
            } else {
                statusCountsBioNoExtra[st] = (statusCountsBioNoExtra[st] || 0) + 1;
            }
        });
    }

    console.log(JSON.stringify({
        totalLeadsInDB: leads.length,
        leadsWithoutValidPhone: noPhoneLeads,
        duplicatePhoneGroups: dupGroupsTotal,
        totalRecordsInDuplicateGroups: dupTotalRecords,
        extraDuplicateRecordsToRemove: dupExtraRecords,
        biodataSubmitted: {
            duplicateGroups: bioYesGroups,
            extraRecordsToRemove: bioYesExtra,
            extraRecordStatuses: statusCountsBioYesExtra
        },
        biodataNotSubmitted: {
            duplicateGroups: bioNoGroups,
            extraRecordsToRemove: bioNoExtra,
            extraRecordStatuses: statusCountsBioNoExtra
        },
        allRecordsInDuplicateGroupsByStatus: statusCountsAllDupRecords
    }, null, 2));

    await mongoose.disconnect();
}

run().catch((err) => {
    console.error(err);
    process.exit(1);
});
