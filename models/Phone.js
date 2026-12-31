const mongoose = require('mongoose');

const phoneSchema = new mongoose.Schema({
    phone: { type: String, required: true },
    note: { type: String },
    createdAt: { type: Date, default: Date.now },
    isActive: { type: Boolean, default: true },
    isSpam: { type: Boolean, default: true },
    isExpress: { type: Boolean, default: false },
    isBest: { type: Boolean, default: false },
    isBestGuardian: { type: Boolean, default: false },
    isBanned: { type: Boolean, default: false },
    createdBy: { type: String },
    updatedBy: { type: String },
    lastFollowUpDate: { type: Date },
    lastFollowUpComment: { type: String },
    nextFollowUpDate: { type: Date },
    nextFollowUpComment: { type: String },
});

phoneSchema.index({ phone: 1 });
phoneSchema.index({ nextFollowUpDate: 1 });

const Phone = mongoose.model('Phone', phoneSchema);
module.exports = Phone;