const mongoose = require('mongoose');
const chatDB = require('../config/chatDb');

const internalChatMessageSchema = new mongoose.Schema({
    conversationId:  { type: String, required: true },  // InternalConversation._id as string
    senderId:        { type: String, required: true },   // username
    senderName:      { type: String, required: true },   // display name
    text:            { type: String, default: '' },      // empty for task messages
    type:            { type: String, enum: ['text', 'task'], default: 'text' },

    // Task fields — only used when type === 'task'
    taskTitle:       { type: String, default: '' },
    taskDescription: { type: String, default: '' },
    taskAssignedTo:  { type: String, default: '' },  // username of assignee
    taskDueDate:     { type: Date, default: null },
    taskStatus:      { type: String, enum: ['pending', 'in_review', 'done'], default: 'pending' },

    // Reply / Quote metadata
    replyTo: {
        messageId:  { type: String, default: '' },
        senderName: { type: String, default: '' },
        text:       { type: String, default: '' },
    },

    // @mentions (array of usernames)
    mentions: { type: [String], default: [] },

    // Emoji reactions: { "👍": ["user1", "user2"], "✅": ["user3"] }
    reactions: { type: Map, of: [String], default: {} },

    isUnsent: { type: Boolean, default: false },
    deletedBy: { type: String, default: null },
}, { timestamps: true });



internalChatMessageSchema.index({ conversationId: 1 });
internalChatMessageSchema.index({ conversationId: 1, createdAt: 1 });

module.exports = chatDB.model('InternalChatMessage', internalChatMessageSchema);
