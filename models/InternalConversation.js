const mongoose = require('mongoose');
const chatDB = require('../config/chatDb');

const internalConversationSchema = new mongoose.Schema({
    // 'dm' = direct message between two employees, 'group' = group created by superadmin
    type: { type: String, enum: ['dm', 'group'], required: true },

    // For DMs: sorted [usernameA, usernameB]; for groups: all members
    participants: [{ type: String }], // array of usernames

    // Group fields
    name: { type: String, default: '' },       // group display name
    createdBy: { type: String, default: '' },  // username of superadmin who created it

    // For DMs: a stable unique key so we can upsert without duplication
    // Computed as participants.sort().join('__') before saving
    dmKey: { type: String, default: null, sparse: true },

    // Preview / badge info
    lastMessage: { type: String, default: '' },
    lastSenderName: { type: String, default: '' },
    lastMessageAt: { type: Date, default: Date.now },

    // Per-user unread counts: { username: count }
    unreadCounts: { type: Map, of: Number, default: {} },

    // Per-user last read timestamp: { username: Date }
    lastReadAt: { type: Map, of: Date, default: {} },

    // Pinned message IDs (max 3)
    pinnedMessageIds: { type: [String], default: [] },
}, { timestamps: true });

internalConversationSchema.index({ participants: 1 });
internalConversationSchema.index({ lastMessageAt: -1 });

module.exports = chatDB.model('InternalConversation', internalConversationSchema);
