const mongoose = require('mongoose');

const guardianApplySchema = new mongoose.Schema({
    name: { type: String },
    teacherId: { type: String },
    teacherCode: { type: String },
    createdBy: { type: String },
    updatedBy: { type: String },
    phone: { type: String, required: true },
    address: { type: String },
    studentClass: { type: String },
    teacherGender: { type: String },
    characteristics: { type: String },
    status: { type: String },
    comment: { type: String, default: "" },
    isSpam: { type: Boolean, default: false },
    isBestGuardian: { type: Boolean, default: false },
    nextUpdateDate: { type: Date },
    referPersonPhone: { type: String },
    referStatus: { type: String },
    referComment: { type: String },
    appliedAt: { type: Date, default: Date.now }
});

guardianApplySchema.index({ status: 1 });
guardianApplySchema.index({ phone: 1 });
guardianApplySchema.index({ nextUpdateDate: 1 });
guardianApplySchema.index({ appliedAt: -1 });

const GuardianApply = mongoose.model('GuardianApply', guardianApplySchema);
module.exports = GuardianApply;