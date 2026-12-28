const mongoose = require('mongoose');

const paymentSchema = new mongoose.Schema({
    tuitionCode: { type: String, required: true },
    tuitionId: { type: String },
    createdBy: { type: String },
    updatedBy: { type: String },
    paymentReceivedDate: { type: Date },
    paymentReceivedDate2: { type: Date },
    paymentReceivedDate3: { type: Date },
    paymentReceivedDate4: { type: Date },
    duePayDate: { type: Date },
    paymentType: { type: String },
    paymentType2: { type: String },
    paymentType3: { type: String },
    paymentType4: { type: String },
    transactionId: { type: String },
    tutorName: { type: String },
    tutorNumber: { type: String },
    paymentNumber: { type: String },
    paymentNumber2: { type: String },
    paymentNumber3: { type: String },
    paymentNumber4: { type: String },
    receivedTk: { type: String },
    receivedTk2: { type: String },
    receivedTk3: { type: String },
    receivedTk4: { type: String },
    paymentStatus: { type: String },
    duePayment: { type: String },
    comment: { type: String },
    totalReceivedTk: { type: String },
    reference: { type: String },
    createdAt: { type: String },
    tuitionSalary: { type: String },
    totalPaymentTk: { type: String }, //total payment tk
    discount: { type: String },
    discountDate: { type: Date },
    comment1: { type: String },
    comment2: { type: String },
    comment3: { type: String },
    assignedTo: { type: String, default: '' },
    followUpDate: { type: Date },
    followUpComment: { type: String },
    duePayDateComment: { type: String },
    installmentComment: { type: String },
    installmentComment2: { type: String },
    installmentComment3: { type: String },
    installmentComment4: { type: String },
    premiumCode: { type: String },
    isVerified: { type: Boolean, default: false },
    verifiedBy: { type: String },
    teacherFollowUpDate: { type: Date },
    teacherFollowUpStage: { type: String }, // 'post_create' | 'post_fully_paid'
    teacherFollowUpComment: { type: String },
    teacherFollowUpDone: { type: Boolean, default: false },
    teacherFollowUpTakenBy: { type: String },
    teacherFollowUps: [{
        date: { type: Date },
        stage: { type: String },
        comment: { type: String },
        takenBy: { type: String },
        done: { type: Boolean },
        createdAt: { type: Date, default: Date.now }
    }]
});

paymentSchema.index({ tutorNumber: 1, duePayment: 1 });
paymentSchema.index({ premiumCode: 1, duePayment: 1 });
paymentSchema.index({ paymentNumber: 1, duePayment: 1 });
paymentSchema.index({ tuitionCode: 1 });
paymentSchema.index({ teacherFollowUpDone: 1, teacherFollowUpDate: 1 });
paymentSchema.index({ teacherFollowUpStage: 1, teacherFollowUpDone: 1, teacherFollowUpDate: 1 });

const Payment = mongoose.model('Payment', paymentSchema);
module.exports = Payment;