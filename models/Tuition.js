const mongoose = require('mongoose');

const tuitionSchema = new mongoose.Schema({
    tuitionCode: { type: String, required: true, unique: true, index: true },
    isPublish: { type: Boolean, default: true },
    isProposal: { type: Boolean, default: false },
    wantedTeacher: String,
    requirement: { type: String, default: '' },
    student: String,
    institute: String,
    class: String,
    classType: { type: [String], default: [] },
    medium: String,
    subject: String,
    time: String,
    day: String,
    salary: String,
    location: String,
    area: String,
    city: String,
    division: { type: String },
    district: { type: String },
    thana: { type: String },
    pourosova_union_ward: { type: String },
    guardianNumber: String,
    guardian_source_medium: { type: String, default: '' },
    status: String,
    subStatus: { type: String, default: '' },
    statusChangedAt: { type: Date },
    note: String,
    guardianDemandForPublic: { type: String, default: '' },
    tuitionType: { type: String, default: '' },
    taskAssignedTo: String,
    tutorNumber: String,
    createdBy: String,
    updatedBy: String,
    lastAvailableCheck: { type: Date },
    lastUpdate: { type: Date },
    lastUpdateComment: { type: String },
    nextUpdateDate: { type: Date },
    nextUpdateComment: { type: String },
    comment1: { type: String },
    comment2: { type: String },
    tuitionCancelReason: { type: String },
    tuitionCancelReasonPublic: { type: String },
    cancellationReason: { type: String, default: '' },
    guardianBehavior: { type: String },
    applyType: { type: String, default: 'Server' },
    isWhatsappApply: { type: Boolean, default: false },
    joining: { type: String, default: '' },
    isUrgent: { type: Boolean, default: false },
    isPaymentCreated: { type: Boolean, default: false },
    assignedTo: { type: String, default: '' },
    previousAssignedTo: { type: String, default: '' },
    isSpamGuardian: { type: Boolean, default: false },
    isBestGuardian: { type: Boolean, default: false },
    isReviewDone: { type: Boolean, default: false },
    agentComment: { type: String },
    isSoftDelete: { type: Boolean, default: false },
    mediaFee: { type: String, default: '60%' },
    lastPublishedDate: { type: Date },
    isGuardianSmsSent: { type: Boolean, default: false },
    isGuardianNoResponseSmsSent: { type: Boolean, default: false },
    confirmationFollowUps: [{
        lastFollowUpDate: { type: Date },
        lastFollowUpComment: { type: String },
        nextFollowUpDate: { type: Date },
        nextFollowUpComment: { type: String },
        guardianFeedback: { type: String },
        createdBy: { type: String },
        createdAt: { type: Date, default: Date.now }
    }],
}, {
    timestamps: true
});

// Pre-save hook: Keep division and city in sync if one is missing
tuitionSchema.pre('save', function (next) {
    if ((!this.division || !String(this.division).trim()) && this.city && String(this.city).trim()) {
        const c = String(this.city).trim();
        this.division = (c.toLowerCase() === 'chittagong' || c.toLowerCase() === 'chattogram')
            ? 'Chittagong'
            : (c.toLowerCase() === 'dhaka' ? 'Dhaka' : c.charAt(0).toUpperCase() + c.slice(1));
    } else if ((!this.city || !String(this.city).trim()) && this.division && String(this.division).trim()) {
        this.city = this.division;
    }
    next();
});

// Compound indexes for high-frequency queries
tuitionSchema.index({ createdAt: -1 });
tuitionSchema.index({ isPublish: 1, isSoftDelete: 1, _id: -1 });
tuitionSchema.index({ status: 1, isSoftDelete: 1 });
tuitionSchema.index({ nextUpdateDate: 1, isSoftDelete: 1 });
tuitionSchema.index({ assignedTo: 1, isSoftDelete: 1 });
tuitionSchema.index({ status: 1, isPaymentCreated: 1, isSoftDelete: 1 });
tuitionSchema.index({ status: 1, 'confirmationFollowUps.nextFollowUpDate': 1, isSoftDelete: 1 });

const Tuition = mongoose.model('Tuition', tuitionSchema);
module.exports = Tuition;
