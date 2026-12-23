const mongoose = require('mongoose');

const pushLogSchema = new mongoose.Schema({
    sentBy: { type: String, required: true, default: 'Admin' },
    teacherId: { type: mongoose.Schema.Types.ObjectId, ref: 'RegTeacher', default: null },
    tuitionId: { type: mongoose.Schema.Types.ObjectId, ref: 'Tuition', default: null },
    tuitionCode: { type: String, default: '' },
    teacherName: { type: String, default: '' },
    phone: { type: String, default: '' },
    premiumCode: { type: String, default: '' },
    title: { type: String, required: true },
    body: { type: String, required: true },
    url: { type: String, default: '/livechat' },
    status: { type: String, enum: ['sent', 'no_token', 'failed'], required: true },
    tokenCount: { type: Number, default: 0 },
    successCount: { type: Number, default: 0 },
    failureCount: { type: Number, default: 0 },
    errorMessage: { type: String, default: '' },
}, { timestamps: true });

pushLogSchema.index({ createdAt: -1 });
pushLogSchema.index({ phone: 1, createdAt: -1 });
pushLogSchema.index({ premiumCode: 1, createdAt: -1 });
pushLogSchema.index({ status: 1, createdAt: -1 });
pushLogSchema.index({ tuitionCode: 1, createdAt: -1 });

module.exports = mongoose.model('PushLog', pushLogSchema);
