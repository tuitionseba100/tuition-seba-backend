const mongoose = require('mongoose');

const serviceChargeSchema = new mongoose.Schema({
    referenceId: { type: mongoose.Schema.Types.ObjectId, ref: 'RefundPayment' },
    tuitionCode: { type: String },
    teacherCode: { type: String },
    name: { type: String },
    paymentNumber: { type: String },
    personalPhone: { type: String },
    amount: { type: Number },
    comment: { type: String },
    date: { type: Date },
    nextPaymentDate: { type: Date },
    nextComment: { type: String },
    createdAt: { type: Date, default: Date.now },
    modifiedAt: { type: Date },
    createdBy: { type: String },
    updatedBy: { type: String },
    status: { type: String, default: '' }
});

serviceChargeSchema.index({ teacherCode: 1, status: 1 });
serviceChargeSchema.index({ personalPhone: 1, status: 1 });
serviceChargeSchema.index({ paymentNumber: 1, status: 1 });

const ServiceCharge = mongoose.model('ServiceCharge', serviceChargeSchema);
module.exports = ServiceCharge;
