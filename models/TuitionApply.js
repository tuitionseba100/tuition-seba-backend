const mongoose = require('mongoose');

const tuitionApplySchema = new mongoose.Schema({
    tuitionCode: { type: String, required: true },
    tuitionId: { type: String, required: true },
    premiumCode: { type: String },
    name: { type: String },
    phone: { type: String },
    institute: { type: String },
    createdBy: { type: String },
    updatedBy: { type: String },
    department: { type: String },
    address: { type: String },
    status: { type: String },
    comment: { type: String },
    academicYear: { type: String },
    commentForTeacher: { type: String },
    agentComment: { type: String },
    isSpam: { type: Boolean, default: false },
    isBest: { type: Boolean, default: false },
    isExpress: { type: Boolean, default: false },
    isBanned: { type: Boolean, default: false },
    hasDue: { type: Boolean, default: false },
    isAppApply: { type: Boolean, default: false },
    isCvSent: { type: Boolean, default: false },
    regTeacherStatus: { type: String, default: '' },
    uniCode: { type: String, default: '' },
    appliedAt: { type: Date, default: Date.now },
    cancelledAt: { type: Date },
    followUpDate: { type: Date },
    followUpComment: { type: String },
    isFollowUpDone: { type: Boolean, default: false },
    followUpTakenBy: { type: String, default: '' },
    cancelCategory: { type: String, default: '' }
});

tuitionApplySchema.index({ tuitionCode: 1, status: 1 });
tuitionApplySchema.index({ tuitionId: 1 });
tuitionApplySchema.index({ appliedAt: -1 });
tuitionApplySchema.index({ cancelledAt: -1 });
tuitionApplySchema.index({ status: 1, appliedAt: -1 });
tuitionApplySchema.index({ tuitionCode: 1, appliedAt: -1 });
tuitionApplySchema.index({ phone: 1 });
tuitionApplySchema.index({ tuitionId: 1, appliedAt: -1 });
tuitionApplySchema.index({ followUpDate: 1 });
tuitionApplySchema.index({ premiumCode: 1, status: 1 });
tuitionApplySchema.index({ phone: 1, status: 1 });

const TuitionApply = mongoose.model('TuitionApply', tuitionApplySchema);
module.exports = TuitionApply;