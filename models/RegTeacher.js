const mongoose = require('mongoose');

const teacherSchema = new mongoose.Schema({
    name: { type: String },
    gender: { type: String },
    phone: { type: String },
    telegram: { type: String },
    alternativePhone: { type: String },
    photo: { type: String },
    nidPhoto: { type: String },
    nidFront: { type: String },
    nidBack: { type: String },
    sscMarksheet: { type: String },
    hscMarksheet: { type: String },
    universityIdCard: { type: String },
    otherDoc1: { type: String },
    otherDoc2: { type: String },
    otherDoc3: { type: String },
    whatsapp: { type: String },
    email: { type: String },
    facebookLink: { type: String },
    familyPhone: { type: String },
    friendPhone: { type: String },
    city: { type: String },
    division: { type: String },
    district: { type: String },
    thana: { type: String },
    pourosova_union_ward: { type: String },
    currentArea: { type: String },
    expectedTuitionAreas: { type: String },
    fullAddress: { type: String },
    university: { type: String },
    department: { type: String },
    academicYear: { type: String },
    medium: { type: String },
    mastersDept: { type: String },
    mastersUniversity: { type: String },
    honorsDept: { type: String },
    honorsUniversity: { type: String },
    hscGroup: { type: String },
    hscResult: { type: String },
    college: { type: String },
    sscGroup: { type: String },
    school: { type: String },
    sscResult: { type: String },
    experience: { type: String },
    favoriteSubject: { type: String },
    premiumCode: { type: String },
    uniCode: { type: String },
    password: { type: String },
    status: { type: String },
    transactionId: { type: String },
    rating: { type: Number },
    review: { type: String },
    paymentType: { type: String },
    amount: { type: String },
    paymentDate: { type: Date },
    commentFromTeacher: { type: String },
    comment: { type: String },
    createdBy: { type: String },
    updatedBy: { type: String },
    isBiodataShow: { type: Boolean, default: false },
    isResultShow: { type: Boolean, default: false },
    isInfoVerified: { type: Boolean, default: false },
    referPersonPhone: { type: String },
    referStatus: { type: String },
    referComment: { type: String },
    isSmsSent: { type: Boolean, default: false },
    fcmTokens: { type: [String], default: [] },
    createdAt: { type: Date, default: Date.now }
});

// Indexes for fast verification (combines phone fields & premiumCode)
teacherSchema.index({ phone: 1 });
teacherSchema.index({ alternativePhone: 1 });
teacherSchema.index({ whatsapp: 1 });

// Pre-save hook: If division is provided save division, if not provided save city as division
teacherSchema.pre('save', function (next) {
    if ((!this.division || !String(this.division).trim()) && this.city && String(this.city).trim()) {
        const c = String(this.city).trim();
        this.division = (c.toLowerCase() === 'chittagong' || c.toLowerCase() === 'chattogram')
            ? 'Chittagong'
            : (c.toLowerCase() === 'dhaka' ? 'Dhaka' : c.charAt(0).toUpperCase() + c.slice(1));
    }
    next();
});

teacherSchema.index({ premiumCode: 1 });
teacherSchema.index({ phone: 1, premiumCode: 1 });
teacherSchema.index({ alternativePhone: 1, premiumCode: 1 });
teacherSchema.index({ whatsapp: 1, premiumCode: 1 });

const RegTeacher = mongoose.model('RegTeacher', teacherSchema);
module.exports = RegTeacher;
