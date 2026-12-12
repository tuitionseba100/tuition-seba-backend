const express = require('express');
const router = express.Router();
const ChatMessage = require('../models/ChatMessage');
const RegTeacher = require('../models/RegTeacher');
const ChatSession = require('../models/ChatSession');
const jwt = require('jsonwebtoken');
const { authMiddleware, JWT_SECRET } = require('../middleware/auth');
const { generateChatToken, verifyChatToken } = require('../utils/chatToken');

// Fetch past messages for a chat session (with pagination)
// Auth: Admin JWT (Authorization header) OR chatToken query param from check-apply-possible
router.get('/history/:phone', async (req, res) => {
    try {
        const adminToken = req.header('Authorization');
        const chatToken = req.query.chatToken;
        const phone = req.params.phone;

        if (adminToken) {
            // Admin path — verify JWT
            try {
                let token = adminToken;
                if (typeof token === 'string' && token.startsWith('Bearer ')) {
                    token = token.slice(7).trim();
                }
                jwt.verify(token, JWT_SECRET);
            } catch {
                return res.status(401).json({ message: 'Invalid admin token' });
            }
        } else if (chatToken) {
            // Public user path — constant-time verify HMAC matches this phone
            if (!verifyChatToken(phone, chatToken)) {
                return res.status(403).json({ message: 'Access denied' });
            }
        } else {
            return res.status(401).json({ message: 'Authentication required' });
        }

        const limit = parseInt(req.query.limit) || 20;
        const before = req.query.before;

        const query = { phone };
        if (before) {
            query.createdAt = { $lt: new Date(before) };
        }

        const messages = await ChatMessage.find(query)
            .sort({ createdAt: -1 })
            .limit(limit)
            .lean();

        // Reverse to return in chronological order
        res.json(messages.reverse());
    } catch (error) {
        res.status(500).json({ success: false, error: error.message });
    }
});

// Lightweight unread check for navbar badge (avoids downloading all sessions)
router.get('/unread-status', authMiddleware, async (req, res) => {
    try {
        const hasUnread = !!(await ChatSession.exists({
            unreadCount: { $gt: 0 },
            lastSender: { $ne: 'agent' }
        }));
        res.json({ hasUnread });
    } catch (error) {
        res.status(500).json({ success: false, error: error.message });
    }
});

// Fetch active chat sessions (for the Agent console, with search, cursor pagination, and limit)
router.get('/sessions', authMiddleware, async (req, res) => {
    try {
        const { search, before } = req.query;
        const limit = Math.min(parseInt(req.query.limit) || 100, 300);
        const fields = 'phone name premiumCode assignedTo lastSender lastMessage lastMessageAt unreadCount';

        if (search && search.trim() !== '') {
            // Escape special characters to prevent invalid regex errors
            const escapedSearch = search.trim().replace(/[-\/\\^$*+?.()|[\]{}]/g, '\\$&');
            const query = {
                $or: [
                    { phone: { $regex: escapedSearch, $options: 'i' } },
                    { premiumCode: { $regex: escapedSearch, $options: 'i' } },
                    { name: { $regex: escapedSearch, $options: 'i' } }
                ]
            };
            const sessions = await ChatSession.find(query)
                .select(fields)
                .sort({ lastMessageAt: -1 })
                .limit(limit)
                .lean();
            return res.json(sessions);
        }

        if (before) {
            const beforeDate = new Date(before);
            if (!Number.isNaN(beforeDate.getTime())) {
                const olderSessions = await ChatSession.find({ lastMessageAt: { $lt: beforeDate } })
                    .select(fields)
                    .sort({ lastMessageAt: -1 })
                    .limit(limit)
                    .lean();
                return res.json(olderSessions);
            }
        }

        // Always include unread sessions (even if older than latest 100) without increasing payload limit
        const [unreadSessions, recentSessions] = await Promise.all([
            ChatSession.find({ unreadCount: { $gt: 0 }, lastSender: { $ne: 'agent' } })
                .select(fields)
                .sort({ lastMessageAt: -1 })
                .limit(50)
                .lean(),
            ChatSession.find({})
                .select(fields)
                .sort({ lastMessageAt: -1 })
                .limit(limit)
                .lean()
        ]);

        const seen = new Set();
        const merged = [];
        for (const s of [...unreadSessions, ...recentSessions]) {
            if (!seen.has(s.phone)) {
                seen.add(s.phone);
                merged.push(s);
            }
        }
        merged.sort((a, b) => new Date(b.lastMessageAt) - new Date(a.lastMessageAt));

        res.json(merged);
    } catch (error) {
        res.status(500).json({ success: false, error: error.message });
    }
});

// Assign a session to an admin
router.post('/assign', authMiddleware, async (req, res) => {
    try {
        const { phone, assignedTo } = req.body;
        if (!phone) {
            return res.status(400).json({ success: false, message: 'Phone is required' });
        }
        await ChatSession.findOneAndUpdate({ phone }, { assignedTo });
        res.json({ success: true });
    } catch (error) {
        res.status(500).json({ success: false, error: error.message });
    }
});

// Mark session as read
router.post('/read/:phone', authMiddleware, async (req, res) => {
    try {
        const [, updatedSession] = await Promise.all([
            ChatMessage.updateMany({ phone: req.params.phone, sender: 'member', isRead: false }, { isRead: true }),
            ChatSession.findOneAndUpdate(
                { phone: req.params.phone },
                { unreadCount: 0 },
                { new: true }
            ).lean()
        ]);
        
        const io = req.app.get('socketio');
        if (io) {
            io.to('admin_agents').emit('session_updated', updatedSession);
            io.to(req.params.phone).emit('messages_read', { phone: req.params.phone });
        }
        
        res.json({ success: true });
    } catch (error) {
        res.status(500).json({ success: false, error: error.message });
    }
});

// Clear/delete a specific chat session and its history (Superadmin only)
router.delete('/session/:phone', authMiddleware, async (req, res) => {
    try {
        if (req.user.role !== 'superadmin') {
            return res.status(403).json({ success: false, message: 'Only Superadmins can delete chats' });
        }

        const { phone } = req.params;
        
        // Delete messages
        await ChatMessage.deleteMany({ phone });
        
        // Delete session
        await ChatSession.deleteOne({ phone });

        const io = req.app.get('socketio');
        if (io) {
            io.to('admin_agents').emit('session_updated');
        }

        res.json({ success: true, message: 'Chat session deleted successfully' });
    } catch (error) {
        res.status(500).json({ success: false, error: error.message });
    }
});

// Unsend/delete a specific message (Admin only - agent messages only)
router.patch('/message/:messageId/unsend', authMiddleware, async (req, res) => {
    try {
        const message = await ChatMessage.findById(req.params.messageId);
        if (!message) {
            return res.status(404).json({ success: false, message: 'Message not found' });
        }

        if (message.sender !== 'agent' && message.sender !== 'bot') {
            return res.status(400).json({ success: false, message: 'Only agent/bot messages can be unsent' });
        }

        const { username } = req.body;
        message.isUnsent = true;
        message.deletedBy = username || 'Admin';
        await message.save();

        // Notify only the room & admin agents about the unsent message
        const io = req.app.get('socketio');
        if (io) {
            io.to(message.phone).to('admin_agents').emit('message_unsent', { messageId: message._id, phone: message.phone, deletedBy: message.deletedBy });
        }

        res.json({ success: true, message: 'Message unsent successfully' });
    } catch (error) {
        res.status(500).json({ success: false, error: error.message });
    }
});

const ALLOWED_CHAT_REACTIONS = ['👍', '✅', '👀', '❤️'];

// Toggle emoji reaction on a Live Chat message (Admin or Member)
router.patch('/message/:messageId/react', async (req, res) => {
    try {
        const { emoji, actorId } = req.body;
        if (!ALLOWED_CHAT_REACTIONS.includes(emoji)) {
            return res.status(400).json({ success: false, message: 'Unsupported reaction emoji' });
        }
        const normalizedActor = typeof actorId === 'string' ? actorId.trim() : '';
        if (!normalizedActor || (!normalizedActor.startsWith('agent:') && !normalizedActor.startsWith('member:'))) {
            return res.status(400).json({ success: false, message: 'Valid actorId is required' });
        }

        const message = await ChatMessage.findById(req.params.messageId);
        if (!message) {
            return res.status(404).json({ success: false, message: 'Message not found' });
        }
        if (message.isUnsent) {
            return res.status(400).json({ success: false, message: 'Cannot react to a deleted message' });
        }
        if (normalizedActor.startsWith('member:')) {
            const memberPhone = normalizedActor.slice('member:'.length).trim();
            if (!memberPhone || memberPhone !== String(message.phone)) {
                return res.status(403).json({ success: false, message: 'Unauthorized' });
            }
        }

        if (!message.reactions) message.reactions = new Map();
        const currentActors = Array.isArray(message.reactions.get(emoji)) ? [...message.reactions.get(emoji)] : [];
        const idx = currentActors.indexOf(normalizedActor);
        if (idx >= 0) {
            currentActors.splice(idx, 1);
        } else {
            currentActors.push(normalizedActor);
        }
        if (currentActors.length === 0) {
            message.reactions.delete(emoji);
        } else {
            message.reactions.set(emoji, currentActors);
        }
        message.markModified('reactions');
        await message.save();

        const reactionsObj = message.reactions instanceof Map
            ? Object.fromEntries(message.reactions.entries())
            : (message.reactions || {});

        const io = req.app.get('socketio');
        if (io) {
            io.to(message.phone).to('admin_agents').emit('message_reaction_updated', {
                messageId: message._id,
                phone: message.phone,
                reactions: reactionsObj
            });
        }

        res.json({ success: true, messageId: message._id, reactions: reactionsObj });
    } catch (error) {
        res.status(500).json({ success: false, error: error.message });
    }
});

// Lightweight check: whether a teacher has browser push notifications enabled (for AdminChatConsole header)
router.get('/teacher-push-status/:phone', authMiddleware, async (req, res) => {
    try {
        const rawPhone = typeof req.params.phone === 'string' ? req.params.phone.trim() : '';
        const digits = rawPhone.replace(/\D/g, '');
        const last10 = digits.length >= 10 ? digits.slice(-10) : '';
        if (!last10) {
            return res.json({ subscribed: false, tokenCount: 0 });
        }

        const exactFormats = [`0${last10}`, `880${last10}`, `+880${last10}`, last10];
        let teacher = await RegTeacher.findOne(
            {
                status: { $ne: 'suspended' },
                $or: [
                    { phone: { $in: exactFormats } },
                    { alternativePhone: { $in: exactFormats } },
                    { whatsapp: { $in: exactFormats } },
                ],
            },
            'fcmTokens'
        ).lean();

        if (!teacher) {
            const pattern = last10.split('').map((d) => d.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('\\D*');
            const phoneRegex = new RegExp(pattern);
            teacher = await RegTeacher.findOne(
                {
                    status: { $ne: 'suspended' },
                    $or: [
                        { phone: phoneRegex },
                        { alternativePhone: phoneRegex },
                        { whatsapp: phoneRegex },
                    ],
                },
                'fcmTokens'
            ).lean();
        }

        const tokenCount = Array.isArray(teacher?.fcmTokens) ? teacher.fcmTokens.length : 0;
        res.json({ subscribed: tokenCount > 0, tokenCount });
    } catch (error) {
        res.status(500).json({ subscribed: false, tokenCount: 0 });
    }
});

module.exports = router;
