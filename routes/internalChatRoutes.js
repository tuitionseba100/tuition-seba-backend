const express = require('express');
const router = express.Router();
const User = require('../models/User');
const InternalConversation = require('../models/InternalConversation');
const InternalChatMessage = require('../models/InternalChatMessage');
const { authMiddleware } = require('../middleware/auth');


// ─── Users ───────────────────────────────────────────────────────────────────

// GET /api/internal-chat/users
// Returns all employees for the sidebar (excluding password)
router.get('/users', authMiddleware, async (req, res) => {
    try {
        const isSuperadmin = req.user.role === 'superadmin';
        // Admins cannot see locked users; superadmin sees everyone
        const filter = isSuperadmin ? {} : { isLocked: { $ne: true } };
        const users = await User.find(filter, 'username name role isLocked').lean();
        res.json(users);
    } catch (err) {
        res.status(500).json({ message: err.message });
    }
});

// ─── Conversations ────────────────────────────────────────────────────────────

// GET /api/internal-chat/conversations
// Returns all conversations the current user is part of
router.get('/conversations', authMiddleware, async (req, res) => {
    try {
        const username = req.headers['x-user-name'];
        const conversations = await InternalConversation.find({
            participants: username
        }).sort({ lastMessageAt: -1 }).lean();
        res.json(conversations);
    } catch (err) {
        res.status(500).json({ message: err.message });
    }
});

// POST /api/internal-chat/conversations/dm
// Get or create a DM conversation between current user and another user
router.post('/conversations/dm', authMiddleware, async (req, res) => {
    try {
        const myUsername = req.headers['x-user-name'];
        const { targetUsername } = req.body;
        if (!targetUsername) return res.status(400).json({ message: 'targetUsername is required' });

        const dmKey = [myUsername, targetUsername].sort().join('__');

        let conversation = await InternalConversation.findOne({ dmKey });
        if (!conversation) {
            conversation = await InternalConversation.create({
                type: 'dm',
                participants: [myUsername, targetUsername],
                dmKey,
            });
        }
        res.json(conversation);
    } catch (err) {
        res.status(500).json({ message: err.message });
    }
});

// POST /api/internal-chat/conversations/group
// Create a new group conversation (superadmin only)
router.post('/conversations/group', authMiddleware, async (req, res) => {
    try {
        if (req.user.role !== 'superadmin') {
            return res.status(403).json({ message: 'Only Superadmins can create group chats' });
        }
        const { name, participants } = req.body;
        if (!name || !name.trim()) return res.status(400).json({ message: 'Group name is required' });
        if (!participants || participants.length < 2) {
            return res.status(400).json({ message: 'At least 2 participants are required' });
        }

        const myUsername = req.headers['x-user-name'];
        const uniqueParticipants = [...new Set([...participants, myUsername])];

        const conversation = await InternalConversation.create({
            type: 'group',
            name: name.trim(),
            participants: uniqueParticipants,
            createdBy: myUsername,
        });

        // Notify all clients so they refresh their conversation list
        const io = req.app.get('socketio');
        if (io) {
            io.emit('internal_conversation_created', conversation);
        }

        res.status(201).json(conversation);
    } catch (err) {
        res.status(500).json({ message: err.message });
    }
});

// PATCH /api/internal-chat/conversations/:id/participants
// Add/remove participants from a group (superadmin only)
router.patch('/conversations/:id/participants', authMiddleware, async (req, res) => {
    try {
        if (req.user.role !== 'superadmin') {
            return res.status(403).json({ message: 'Only Superadmins can manage group participants' });
        }
        const { participants } = req.body;
        const conversation = await InternalConversation.findById(req.params.id);
        if (!conversation) return res.status(404).json({ message: 'Conversation not found' });
        if (conversation.type !== 'group') return res.status(400).json({ message: 'Not a group conversation' });

        conversation.participants = participants;
        await conversation.save();

        const io = req.app.get('socketio');
        if (io) io.emit('internal_conversation_updated', conversation);

        res.json(conversation);
    } catch (err) {
        res.status(500).json({ message: err.message });
    }
});

// PATCH /api/internal-chat/conversations/:id/rename
// Rename a group conversation (superadmin only)
router.patch('/conversations/:id/rename', authMiddleware, async (req, res) => {
    try {
        if (req.user.role !== 'superadmin') {
            return res.status(403).json({ message: 'Only Superadmins can rename groups' });
        }
        const trimmedName = String(req.body?.name || '').trim();
        if (!trimmedName) {
            return res.status(400).json({ message: 'Group name is required' });
        }
        const conversation = await InternalConversation.findById(req.params.id);
        if (!conversation) return res.status(404).json({ message: 'Conversation not found' });
        if (conversation.type !== 'group') return res.status(400).json({ message: 'Not a group conversation' });

        conversation.name = trimmedName;
        await conversation.save();

        const io = req.app.get('socketio');
        if (io) io.emit('internal_conversation_updated', conversation);

        res.json(conversation);
    } catch (err) {
        res.status(500).json({ message: err.message });
    }
});

// DELETE /api/internal-chat/conversations/:id
// Delete a group (superadmin only)
router.delete('/conversations/:id', authMiddleware, async (req, res) => {
    try {
        if (req.user.role !== 'superadmin') {
            return res.status(403).json({ message: 'Only Superadmins can delete group chats' });
        }
        await InternalConversation.findByIdAndDelete(req.params.id);
        await InternalChatMessage.deleteMany({ conversationId: req.params.id });

        const io = req.app.get('socketio');
        if (io) io.emit('internal_conversation_deleted', { conversationId: req.params.id });

        res.json({ success: true });
    } catch (err) {
        res.status(500).json({ message: err.message });
    }
});

// ─── Messages ─────────────────────────────────────────────────────────────────

// GET /api/internal-chat/messages/:conversationId
// Paginated message history
router.get('/messages/:conversationId', authMiddleware, async (req, res) => {
    try {
        const limit = parseInt(req.query.limit) || 30;
        const before = req.query.before;
        const query = { conversationId: req.params.conversationId };
        if (before) query.createdAt = { $lt: new Date(before) };

        const messages = await InternalChatMessage.find(query)
            .sort({ createdAt: -1 })
            .limit(limit)
            .lean();

        res.json(messages.reverse());
    } catch (err) {
        res.status(500).json({ message: err.message });
    }
});

// POST /api/internal-chat/messages
// REST fallback for sending an internal chat message when socket is disconnected
router.post('/messages', authMiddleware, async (req, res) => {
    try {
        const { conversationId, senderId, senderName, text, replyTo } = req.body || {};
        const effectiveSenderId = senderId || req.headers['x-user-name'] || req.user?.username;
        const effectiveSenderName = senderName || effectiveSenderId;
        const trimmed = typeof text === 'string' ? text.trim() : '';
        if (!conversationId || !effectiveSenderId || !trimmed) {
            return res.status(400).json({ message: 'conversationId, senderId, and text are required' });
        }

        const safeReplyTo = replyTo && replyTo.messageId
            ? {
                messageId: String(replyTo.messageId),
                senderName: String(replyTo.senderName || ''),
                text: String(replyTo.text || '').slice(0, 200),
            }
            : undefined;

        const extractedMentions = new Set();
        const regex = /@([a-zA-Z0-9_.-]+)/g;
        let m;
        while ((m = regex.exec(trimmed)) !== null) {
            extractedMentions.add(m[1]);
        }

        const newMsg = new InternalChatMessage({
            conversationId,
            senderId: effectiveSenderId,
            senderName: effectiveSenderName,
            text: trimmed,
            mentions: Array.from(extractedMentions),
            ...(safeReplyTo ? { replyTo: safeReplyTo } : {}),
        });
        await newMsg.save();

        const conversation = await InternalConversation.findById(conversationId);
        if (conversation) {
            conversation.lastMessage = trimmed;
            conversation.lastSenderName = effectiveSenderName;
            conversation.lastMessageAt = new Date();
            if (!conversation.lastReadAt) conversation.lastReadAt = new Map();
            conversation.lastReadAt.set(effectiveSenderId, new Date());
            if (!conversation.unreadCounts) conversation.unreadCounts = new Map();
            for (const participant of conversation.participants) {
                if (participant !== effectiveSenderId) {
                    const prev = conversation.unreadCounts.get(participant) || 0;
                    conversation.unreadCounts.set(participant, prev + 1);
                }
            }
            await conversation.save();

            const io = req.app.get('socketio');
            if (io) {
                for (const participant of conversation.participants) {
                    io.to(`internal_user_${participant}`).emit('receive_internal_message', newMsg);
                    io.to(`internal_user_${participant}`).emit('internal_conversation_updated', conversation);
                }
            }
        }

        res.json(newMsg);
    } catch (err) {
        res.status(500).json({ message: err.message });
    }
});

// POST /api/internal-chat/read/:conversationId
// Mark all messages in a conversation as read for the current user (clear unread count)
router.post('/read/:conversationId', authMiddleware, async (req, res) => {
    try {
        const username = req.headers['x-user-name'];
        const conversation = await InternalConversation.findById(req.params.conversationId);
        if (!conversation) return res.status(404).json({ message: 'Conversation not found' });

        if (!conversation.unreadCounts) conversation.unreadCounts = new Map();
        if (!conversation.lastReadAt) conversation.lastReadAt = new Map();
        conversation.unreadCounts.set(username, 0);
        conversation.lastReadAt.set(username, new Date());
        await conversation.save();

        const io = req.app.get('socketio');
        if (io) {
            io.to(`internal_user_${username}`).emit('internal_unread_updated', {
                conversationId: req.params.conversationId,
                count: 0,
            });
            for (const participant of conversation.participants) {
                if (participant !== username) {
                    io.to(`internal_user_${participant}`).emit('internal_read_receipt', {
                        conversationId: req.params.conversationId,
                        username,
                        readAt: conversation.lastReadAt.get(username),
                    });
                }
            }
        }

        res.json({ success: true });
    } catch (err) {
        res.status(500).json({ message: err.message });
    }
});

// PATCH /api/internal-chat/message/:id/unsend
// Unsend a message (only the sender can unsend their own messages)
router.patch('/message/:id/unsend', authMiddleware, async (req, res) => {
    try {
        const username = req.headers['x-user-name'];
        const message = await InternalChatMessage.findById(req.params.id);
        if (!message) return res.status(404).json({ message: 'Message not found' });

        if (message.senderId !== username && req.user.role !== 'superadmin') {
            return res.status(403).json({ message: 'You can only unsend your own messages' });
        }

        message.isUnsent = true;
        message.deletedBy = username;
        await message.save();

        const io = req.app.get('socketio');
        if (io) {
            io.emit('internal_message_unsent', {
                messageId: message._id,
                conversationId: message.conversationId,
                deletedBy: message.deletedBy,
            });
        }

        res.json({ success: true });
    } catch (err) {
        res.status(500).json({ message: err.message });
    }
});

// GET /api/internal-chat/unread-summary
// Returns total unread count across all conversations for the current user
router.get('/unread-summary', authMiddleware, async (req, res) => {
    try {
        const username = req.headers['x-user-name'];
        const conversations = await InternalConversation.find({ participants: username }).lean();

        let total = 0;
        const perConversation = {};
        for (const conv of conversations) {
            const count = (conv.unreadCounts && conv.unreadCounts[username]) ? conv.unreadCounts[username] : 0;
            perConversation[conv._id.toString()] = count;
            total += count;
        }

        res.json({ total, perConversation });
    } catch (err) {
        res.status(500).json({ message: err.message });
    }
});

// PATCH /api/internal-chat/messages/:id/task-status
// Assignee or superadmin updates the status of a task message
router.patch('/messages/:id/task-status', authMiddleware, async (req, res) => {
    try {
        const username = req.headers['x-user-name'];
        const { status } = req.body;
        const validStatuses = ['pending', 'in_review', 'done'];
        if (!validStatuses.includes(status)) {
            return res.status(400).json({ message: 'Invalid status. Use: pending, in_review, done' });
        }

        const message = await InternalChatMessage.findById(req.params.id);
        if (!message || message.type !== 'task') {
            return res.status(404).json({ message: 'Task message not found' });
        }

        // Only the assigned employee or superadmin can update
        if (message.taskAssignedTo !== username && req.user.role !== 'superadmin') {
            return res.status(403).json({ message: 'Not authorized to update this task' });
        }

        message.taskStatus = status;
        await message.save();

        // Broadcast real-time update to all conversation participants
        const io = req.app.get('socketio');
        const conversation = await InternalConversation.findById(message.conversationId);
        if (io && conversation) {
            for (const p of conversation.participants) {
                io.to(`internal_user_${p}`).emit('internal_task_status_updated', {
                    messageId: message._id.toString(),
                    status: message.taskStatus,
                    updatedBy: username,
                });
            }
        }

        res.json(message);
    } catch (err) {
        res.status(500).json({ message: err.message });
    }
});

// GET /api/internal-chat/pinned/:conversationId
router.get('/pinned/:conversationId', authMiddleware, async (req, res) => {
    try {
        const conversation = await InternalConversation.findById(req.params.conversationId).select('pinnedMessageIds').lean();
        if (!conversation) return res.status(404).json({ message: 'Conversation not found' });
        const ids = Array.isArray(conversation.pinnedMessageIds) ? conversation.pinnedMessageIds : [];
        if (ids.length === 0) return res.json([]);
        const msgs = await InternalChatMessage.find({ _id: { $in: ids }, isUnsent: { $ne: true } }).lean();
        const byId = new Map(msgs.map((m) => [String(m._id), m]));
        res.json(ids.map((id) => byId.get(String(id))).filter(Boolean));
    } catch (err) {
        res.status(500).json({ message: err.message });
    }
});

// PATCH /api/internal-chat/conversation/:conversationId/pin
router.patch('/conversation/:conversationId/pin', authMiddleware, async (req, res) => {
    try {
        const username = req.headers['x-user-name'];
        const { messageId, action = 'pin' } = req.body;
        if (!messageId) return res.status(400).json({ message: 'messageId is required' });

        const conversation = await InternalConversation.findById(req.params.conversationId);
        if (!conversation) return res.status(404).json({ message: 'Conversation not found' });

        const canPin = req.user.role === 'superadmin' ||
            conversation.createdBy === username ||
            (conversation.type === 'dm' && conversation.participants.includes(username));
        if (!canPin) {
            return res.status(403).json({ message: 'Only Superadmin or group creator can pin messages' });
        }

        let ids = Array.isArray(conversation.pinnedMessageIds) ? [...conversation.pinnedMessageIds] : [];
        if (action === 'unpin') {
            ids = ids.filter((id) => String(id) !== String(messageId));
        } else {
            if (!ids.includes(String(messageId))) {
                ids.push(String(messageId));
                if (ids.length > 3) ids = ids.slice(-3);
            }
        }
        conversation.pinnedMessageIds = ids;
        await conversation.save();

        const msgs = ids.length > 0
            ? await InternalChatMessage.find({ _id: { $in: ids }, isUnsent: { $ne: true } }).lean()
            : [];
        const byId = new Map(msgs.map((m) => [String(m._id), m]));
        const pinnedMessages = ids.map((id) => byId.get(String(id))).filter(Boolean);

        const io = req.app.get('socketio');
        if (io) {
            for (const participant of conversation.participants) {
                io.to(`internal_user_${participant}`).emit('internal_pinned_updated', {
                    conversationId: req.params.conversationId,
                    pinnedMessageIds: ids,
                    pinnedMessages,
                });
            }
        }

        res.json({ pinnedMessageIds: ids, pinnedMessages });
    } catch (err) {
        res.status(500).json({ message: err.message });
    }
});

const ALLOWED_REACTIONS = ['👍', '✅', '👀', '❤️'];

// PATCH /api/internal-chat/message/:id/react
// Toggle an emoji reaction on a message
router.patch('/message/:id/react', authMiddleware, async (req, res) => {
    try {
        const username = req.headers['x-user-name'] || req.user?.username;
        const { emoji } = req.body;
        if (!username) return res.status(400).json({ message: 'Username required' });
        if (!ALLOWED_REACTIONS.includes(emoji)) {
            return res.status(400).json({ message: 'Unsupported reaction emoji' });
        }

        const msg = await InternalChatMessage.findById(req.params.id);
        if (!msg) return res.status(404).json({ message: 'Message not found' });
        if (msg.isUnsent) return res.status(400).json({ message: 'Cannot react to a deleted message' });

        if (!msg.reactions) msg.reactions = new Map();
        const currentUsers = Array.isArray(msg.reactions.get(emoji)) ? [...msg.reactions.get(emoji)] : [];
        const existingIdx = currentUsers.indexOf(username);
        if (existingIdx >= 0) {
            currentUsers.splice(existingIdx, 1);
        } else {
            currentUsers.push(username);
        }
        if (currentUsers.length === 0) {
            msg.reactions.delete(emoji);
        } else {
            msg.reactions.set(emoji, currentUsers);
        }
        msg.markModified('reactions');
        await msg.save();

        const reactionsObj = msg.reactions instanceof Map
            ? Object.fromEntries(msg.reactions.entries())
            : (msg.reactions || {});

        const conversation = await InternalConversation.findById(msg.conversationId).lean();
        const io = req.app.get('socketio');
        if (io && conversation?.participants) {
            for (const participant of conversation.participants) {
                io.to(`internal_user_${participant}`).emit('internal_reaction_updated', {
                    conversationId: msg.conversationId,
                    messageId: msg._id,
                    reactions: reactionsObj,
                });
            }
        }

        res.json({ messageId: msg._id, reactions: reactionsObj });
    } catch (err) {
        res.status(500).json({ message: err.message });
    }
});

module.exports = router;
