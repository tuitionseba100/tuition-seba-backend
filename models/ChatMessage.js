const mongoose = require('mongoose');
const chatDB = require('../config/chatDb');

const chatMessageSchema = new mongoose.Schema({
    phone: { type: String, required: true },
    premiumCode: { type: String, required: true },
    sender: { type: String, enum: ['member', 'agent', 'bot', 'bot-auto-comment'], required: true },
    senderName: { type: String, required: true },
    text: { type: String, required: true },
    isRead: { type: Boolean, default: false },
    isUnsent: { type: Boolean, default: false },
    deletedBy: { type: String, default: null },
    replyTo: {
        messageId: { type: String, default: '' },
        senderName: { type: String, default: '' },
        text: { type: String, default: '' }
    },
    reactions: { type: Map, of: [String], default: {} }
}, { timestamps: true });

// Performance indexes for scaling to 100+ concurrent chats
chatMessageSchema.index({ phone: 1 });
chatMessageSchema.index({ phone: 1, createdAt: 1 });
chatMessageSchema.index({ phone: 1, sender: 1, isRead: 1 });
chatMessageSchema.index({ sender: 1, createdAt: -1 });

module.exports = chatDB.model('ChatMessage', chatMessageSchema);
