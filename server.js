const express = require('express');
const compression = require('compression');
const mongoose = require('mongoose');
const cors = require('cors');
const helmet = require('helmet');
const dns = require('node:dns');
const jwt = require('jsonwebtoken');

// Set global DNS servers to resolve MongoDB SRV records reliably across different networks
dns.setServers(['8.8.8.8', '1.1.1.1']);

if (process.env.NODE_ENV !== 'production') {
    require('dotenv').config();
}

const app = express();
app.set('trust proxy', 1);
app.use(compression());

// Security: HTTP headers
app.use(helmet());

// Security: CORS — restrict to known origins only
const ALLOWED_ORIGINS = [
    'https://tuitionseba.com',
    'https://www.tuitionseba.com',
    'https://tuitionsebaforum.com',
    'https://www.tuitionsebaforum.com',
    'https://forum.tuitionseba.com',
    'https://tuition-seba-frontend.tuitionsebaforum.workers.dev',
    // add other trusted origins here
];
if (process.env.NODE_ENV !== 'production') {
    ALLOWED_ORIGINS.push('http://localhost:5173', 'http://localhost:3000');
}
// Helper to check if origin is allowed (supports Web, Android App, WebViews, and Native clients)
const isAllowedOrigin = (origin) => {
    // 1. Native mobile apps, Postman, server-to-server requests (no Origin header sent)
    if (!origin) return true;

    // 2. Android WebViews loading local assets/files send literal string 'null'
    if (origin === 'null') return true;

    // 3. Android hybrid wrappers (Capacitor, Cordova, Ionic, android-app scheme)
    if (
        origin.startsWith('capacitor://') ||
        origin.startsWith('ionic://') ||
        origin.startsWith('android-app://') ||
        origin.startsWith('http://localhost') ||
        origin.startsWith('https://localhost')
    ) {
        return true;
    }

    // 4. Trusted web domains
    return ALLOWED_ORIGINS.includes(origin);
};

app.use(cors({
    origin: (origin, callback) => {
        if (isAllowedOrigin(origin)) {
            callback(null, true);
        } else {
            callback(new Error('Not allowed by CORS'));
        }
    },
    methods: ['GET', 'POST', 'PUT', 'DELETE', 'PATCH'],
    allowedHeaders: ['Content-Type', 'Authorization', 'x-user-name'],
    credentials: false,
}));

// Security: body parser limit (50MB provides ample headroom for heavy bulk operations)
app.use(express.json({ limit: '50mb' }));
app.use(express.urlencoded({ limit: '50mb', extended: true }));

mongoose.connect(process.env.DB_URI, {
    maxPoolSize: 20,
    minPoolSize: 2,
    serverSelectionTimeoutMS: 5000,
    socketTimeoutMS: 45000,
})
    .then(() => console.log('MongoDB connected'))
    .catch(err => console.log('MongoDB connection error:', err));

const tuitionRoutes = require('./routes/tuitionRoutes');
const userRoutes = require('./routes/userRoutes');
const paymentRoutes = require('./routes/paymentRoutes');
const guardianApplyRoutes = require('./routes/guardianApplyRoutes');
const taskDataRoutes = require('./routes/taskDataRoutes');
const attendanceRoutes = require('./routes/attendanceRoutes');
const tuitionApplyRoutes = require('./routes/tuitionApplyRoutes');
const refundRoutes = require('./routes/refundPaymentRoutes');
const teacherPaymentRoutes = require('./routes/teacherPaymentRoutes');
const regTeacherRoutes = require('./routes/regTeacherRoutes');
const phoneRoutes = require('./routes/phoneRoutes');
const leadRoutes = require('./routes/leadRoutes');
const smsRoutes = require('./routes/smsRoutes');
const generalSearchRoutes = require('./routes/generalSearchRoutes');
const expenseRoutes = require('./routes/expenseRoutes');
const activityLogRoutes = require('./routes/activityLogRoutes');
const settingsRoutes = require('./routes/settingsRoutes');
const statusHistoryRoutes = require('./routes/statusHistoryRoutes');
const complaintSuggestionRoutes = require('./routes/complaintSuggestionRoutes');
const reportRoutes = require('./routes/reportRoutes');
const serviceChargeRoutes = require('./routes/serviceChargeRoutes');
const chatRoutes = require('./routes/chatRoutes');
const internalChatRoutes = require('./routes/internalChatRoutes');
const uploadRoutes = require('./routes/uploadRoutes');
const locationRoutes = require('./routes/locationRoutes');
const bkashRoutes = require('./routes/bkashRoutes');
const pushRoutes = require('./routes/pushRoutes');
const { sendPushToUsers, sendPushToChatAgents, sendPushToTeacher } = require('./utils/pushNotification');

const tuitionProcessRoutes = require('./routes/tuitionProcessRoutes');

app.use('/api/tuition', tuitionRoutes);
app.use('/api/tuition-process', tuitionProcessRoutes);
app.use('/api/activity-log', activityLogRoutes);
app.use('/api/user', userRoutes);
app.use('/api/payment', paymentRoutes);
app.use('/api/guardianApply', guardianApplyRoutes);
app.use('/api/taskData', taskDataRoutes);
app.use('/api/attendance', attendanceRoutes);
app.use('/api/tuitionApply', tuitionApplyRoutes);
app.use('/api/refund', refundRoutes);
app.use('/api/teacherPayment', teacherPaymentRoutes);
app.use('/api/regTeacher', regTeacherRoutes);
app.use('/api/phone', phoneRoutes);
app.use('/api/lead', leadRoutes);
app.use('/api/sms', smsRoutes);
app.use('/api/generalSearch', generalSearchRoutes);
app.use('/api/expense', expenseRoutes);
app.use('/api/settings', settingsRoutes);
app.use('/api/statusHistory', statusHistoryRoutes);
app.use('/api/complaintSuggestion', complaintSuggestionRoutes);
app.use('/api/report', reportRoutes);
app.use('/api/serviceCharge', serviceChargeRoutes);
app.use('/api/chat', chatRoutes);
app.use('/api/internal-chat', internalChatRoutes);
app.use('/api/upload', uploadRoutes);
app.use('/api/locations', locationRoutes);
app.use('/api/bkash', bkashRoutes);
app.use('/api/push', pushRoutes);


app.get('/', (req, res) => {
    res.send('Welcome to Tuition Seba Forum API');
});

// Lightweight health check for Render / load balancers
app.get('/healthz', (req, res) => {
    res.status(200).json({ status: 'ok', uptime: Math.floor(process.uptime()) });
});

const PORT = process.env.PORT || 10000;
const server = app.listen(PORT, '0.0.0.0', () => {
    console.log(`Server is running on port ${PORT}`);
});

// Render Load Balancer connection timeout fix
// Note: headersTimeout MUST be strictly greater than keepAliveTimeout in Node.js
server.keepAliveTimeout = 120 * 1000;
server.headersTimeout = 125 * 1000;

// Setup Socket.io Server integrated directly
const { Server } = require('socket.io');
const io = new Server(server, {
    maxHttpBufferSize: 1e5, // 100 KB cap per socket frame to prevent memory spikes
    pingTimeout: 20000,
    pingInterval: 25000,
    perMessageDeflate: false, // Avoid per-socket zlib memory overhead
    cors: {
        origin: (origin, callback) => {
            if (isAllowedOrigin(origin)) {
                callback(null, true);
            } else {
                callback(new Error('Not allowed by CORS'));
            }
        },
        methods: ['GET', 'POST']
    }
});
app.set('socketio', io);

// Keep track of active agents joined in each member's room
const activeAgents = {};
const activeAgentViewers = {}; // { [phone]: Map<socketId, agentName> }

const getUniqueViewers = (phone) => {
    const map = activeAgentViewers[phone];
    return map ? Array.from(new Set(map.values())) : [];
};

const getViewersSnapshot = () => {
    const snapshot = {};
    for (const phone of Object.keys(activeAgentViewers)) {
        const viewers = getUniqueViewers(phone);
        if (viewers.length > 0) snapshot[phone] = viewers;
    }
    return snapshot;
};

const emitRoomViewers = (phone) => {
    io.to('admin_agents').emit('agent_viewing_updated', {
        phone,
        viewers: getUniqueViewers(phone),
    });
};

const activeMembers = {}; // { [phone]: Set<socketId> }

const getActiveMembersSnapshot = () => Object.keys(activeMembers);

const emitMemberStatus = (phone) => {
    io.to('admin_agents').emit('member_status_updated', {
        phone,
        online: Boolean(activeMembers[phone] && activeMembers[phone].size > 0),
    });
};


// Import models for Socket.io database writes
const { JWT_SECRET } = require('./middleware/auth');
const ChatMessage = require('./models/ChatMessage');
const ChatSession = require('./models/ChatSession');
const InternalChatMessage = require('./models/InternalChatMessage');
const InternalConversation = require('./models/InternalConversation');

// Attach verified admin user to socket when a valid JWT is provided; public ChatWidget sockets remain unauthenticated
io.use((socket, next) => {
    let token = socket.handshake.auth?.token || socket.handshake.headers?.authorization;
    if (typeof token === 'string' && token.startsWith('Bearer ')) {
        token = token.slice(7).trim();
    }
    if (token) {
        try {
            socket.user = jwt.verify(token, JWT_SECRET, { algorithms: ['HS256'] });
        } catch {
            socket.user = null;
        }
    } else if (process.env.NODE_ENV !== 'production' && process.env.ALLOW_DEV_AUTH_BYPASS === 'true') {
        socket.user = { role: 'superadmin', username: 'dev' };
    } else {
        socket.user = null;
    }
    next();
});

io.on('connection', (socket) => {
    // Admin dashboard / navbar sockets join this room so session updates are NOT broadcast to public visitors
    socket.on('join_admin_room', () => {
        if (!socket.user) return;
        socket.join('admin_agents');
        socket.emit('agent_viewing_snapshot', getViewersSnapshot());
        socket.emit('active_members_snapshot', getActiveMembersSnapshot());
    });

    // Join room for a specific member
    socket.on('join_room', async ({ phone, name, role }) => {
        try {
            if (!phone) return;
            socket.join(phone);

            if (role === 'agent' && socket.user) {
                socket.join('admin_agents');
                if (!socket.agentRooms) socket.agentRooms = new Set();
                if (!socket.agentRooms.has(phone)) {
                    socket.agentRooms.add(phone);
                    activeAgents[phone] = (activeAgents[phone] || 0) + 1;
                }
                if (!activeAgentViewers[phone]) activeAgentViewers[phone] = new Map();
                activeAgentViewers[phone].set(socket.id, name || socket.user.username || 'Agent');
                io.to(phone).emit('agent_status', { agentOnline: true });
                emitRoomViewers(phone);
            } else if (role === 'member') {
                if (!socket.memberRooms) socket.memberRooms = new Set();
                socket.memberRooms.add(phone);
                if (!activeMembers[phone]) activeMembers[phone] = new Set();
                activeMembers[phone].add(socket.id);
                emitMemberStatus(phone);
            }
        } catch (err) {
            console.error('Socket join_room error:', err);
        }
    });

    // Handle sending messages
    socket.on('send_message', async (data) => {
        try {
            if (!data || typeof data.phone !== 'string' || !data.phone.trim() || typeof data.text !== 'string' || !data.text.trim()) return;
            const { phone, premiumCode, sender, senderName, replyTo } = data;
            const text = Array.from(data.text).slice(0, 4000).join('');
            if (sender === 'agent' && !socket.user) return;

            const safeReplyTo = replyTo && replyTo.messageId
                ? {
                    messageId: String(replyTo.messageId),
                    senderName: String(replyTo.senderName || ''),
                    text: Array.from(String(replyTo.text || '')).slice(0, 200).join('')
                }
                : undefined;

            // Save message & upsert session in parallel to halve delivery latency
            const newMessage = new ChatMessage({
                phone,
                premiumCode,
                sender,
                senderName,
                text,
                isRead: sender === 'agent',
                ...(safeReplyTo ? { replyTo: safeReplyTo } : {})
            });

            const updateFields = {
                phone,
                lastMessage: text,
                lastSender: sender,
                lastMessageAt: new Date(),
                ...(sender === 'agent'
                    ? { unreadCount: 0 }
                    : { $inc: { unreadCount: (sender === 'member') ? 1 : 0 } })
            };
            if (sender === 'member') {
                if (senderName) updateFields.name = senderName;
                if (premiumCode) updateFields.premiumCode = premiumCode;
            }

            const [savedMessage, updatedSession] = await Promise.all([
                newMessage.save(),
                ChatSession.findOneAndUpdate(
                    { phone },
                    updateFields,
                    { upsert: true, new: true, setDefaultsOnInsert: true }
                ).lean(),
                ...(sender === 'agent'
                    ? [ChatMessage.updateMany({ phone, sender: 'member', isRead: false }, { isRead: true })]
                    : [])
            ]);

            // Broadcast to the room
            io.to(phone).emit('receive_message', savedMessage.toObject());
            if (sender === 'agent') {
                io.to(phone).emit('messages_read', { phone });
            }

            // Notify only connected admin/agent sockets (not public ChatWidget visitors)
            io.to('admin_agents').emit('session_updated', updatedSession);

            // Send FCM push to agents with 'chat' permission (skipping agents currently viewing this chat)
            if (sender === 'member') {
                const activeViewers = getUniqueViewers(phone);
                const titleLabel = senderName
                    ? `${senderName}${premiumCode ? ` (${premiumCode})` : ''}`
                    : (premiumCode || phone);
                sendPushToChatAgents({
                    excludeUsernames: activeViewers,
                    title: `Live Chat — ${titleLabel}`,
                    body: text,
                    data: {
                        type: 'live_chat',
                        phone: String(phone),
                        url: '/admin/chat',
                    },
                }).catch((pushErr) => {
                    console.error('Live chat push error:', pushErr);
                });
            } else if (sender === 'agent') {
                const preview = String(text).length > 180 ? `${String(text).slice(0, 177)}...` : String(text);
                sendPushToTeacher(phone, {
                    title: 'Tuition Seba Forum — New Reply',
                    body: preview,
                    data: {
                        type: 'teacher_chat',
                        url: '/livechat',
                    },
                }).catch((pushErr) => {
                    console.error('Teacher chat push error:', pushErr);
                });
            }


        } catch (err) {
            console.error('Socket send_message error:', err);
        }
    });

    // Handle typing indicator
    socket.on('typing', ({ phone, isTyping, role }) => {
        try {
            socket.to(phone).emit('display_typing', { isTyping, role });
            if (role === 'agent' && socket.user && phone) {
                io.to('admin_agents').emit('agent_typing_in_session', {
                    phone,
                    agentName: socket.user.username || 'Agent',
                    isTyping: Boolean(isTyping),
                });
            }
        } catch (err) {
            console.error('Socket typing error:', err);
        }
    });

    // Handle user leaving room
    socket.on('leave_room', ({ phone, role }) => {
        try {
            socket.leave(phone);
            if (role === 'agent') {
                if (socket.agentRooms) socket.agentRooms.delete(phone);
                if (activeAgentViewers[phone]) {
                    activeAgentViewers[phone].delete(socket.id);
                    if (activeAgentViewers[phone].size === 0) {
                        delete activeAgentViewers[phone];
                    }
                    emitRoomViewers(phone);
                }
                if (activeAgents[phone]) {
                    activeAgents[phone]--;
                    if (activeAgents[phone] <= 0) {
                        delete activeAgents[phone];
                        io.to(phone).emit('agent_status', { agentOnline: false });
                    }
                }
            } else if (role === 'member') {
                if (socket.memberRooms) socket.memberRooms.delete(phone);
                if (activeMembers[phone]) {
                    activeMembers[phone].delete(socket.id);
                    if (activeMembers[phone].size === 0) {
                        delete activeMembers[phone];
                    }
                    emitMemberStatus(phone);
                }
            }
            console.log(`User left room: ${phone}`);
        } catch (err) {
            console.error('Socket leave_room error:', err);
        }
    });

    socket.on('disconnect', () => {
        if (socket.agentRooms && socket.agentRooms.size > 0) {
            for (const phone of socket.agentRooms) {
                if (activeAgentViewers[phone]) {
                    activeAgentViewers[phone].delete(socket.id);
                    if (activeAgentViewers[phone].size === 0) {
                        delete activeAgentViewers[phone];
                    }
                    emitRoomViewers(phone);
                }
                if (activeAgents[phone]) {
                    activeAgents[phone]--;
                    if (activeAgents[phone] <= 0) {
                        delete activeAgents[phone];
                        io.to(phone).emit('agent_status', { agentOnline: false });
                    }
                }
            }
            socket.agentRooms.clear();
        }
        if (socket.memberRooms && socket.memberRooms.size > 0) {
            for (const phone of socket.memberRooms) {
                if (activeMembers[phone]) {
                    activeMembers[phone].delete(socket.id);
                    if (activeMembers[phone].size === 0) {
                        delete activeMembers[phone];
                    }
                    emitMemberStatus(phone);
                }
            }
            socket.memberRooms.clear();
        }
        console.log(`User disconnected: ${socket.id}`);
    });

    // ─── Internal Employee Chat Events ────────────────────────────────────────
    if (!io.internalOnlineUsers) io.internalOnlineUsers = new Map(); // username -> Set<socketId>
    if (!io.internalLastSeen) io.internalLastSeen = new Map(); // username -> ISO string

    const getInternalPresenceSnapshot = () => {
        const snapshot = {};
        for (const [uname, sockets] of io.internalOnlineUsers.entries()) {
            snapshot[uname] = {
                online: sockets.size > 0,
                lastSeen: io.internalLastSeen.get(uname) || null,
            };
        }
        for (const [uname, ts] of io.internalLastSeen.entries()) {
            if (!snapshot[uname]) {
                snapshot[uname] = { online: false, lastSeen: ts };
            }
        }
        return snapshot;
    };

    // Each employee joins a personal room so we can push messages directly to them
    socket.on('join_internal_room', ({ username }) => {
        if (!socket.user || !username) return;
        socket.join(`internal_user_${username}`);
        socket.internalUsername = username;

        if (!io.internalOnlineUsers.has(username)) {
            io.internalOnlineUsers.set(username, new Set());
        }
        io.internalOnlineUsers.get(username).add(socket.id);
        const nowIso = new Date().toISOString();
        io.internalLastSeen.set(username, nowIso);

        socket.emit('internal_presence_snapshot', getInternalPresenceSnapshot());
        socket.broadcast.emit('internal_presence_update', {
            username,
            online: true,
            lastSeen: nowIso,
        });
    });

    socket.on('get_internal_presence', () => {
        if (!socket.user) return;
        socket.emit('internal_presence_snapshot', getInternalPresenceSnapshot());
    });

    socket.on('disconnect', () => {
        const uname = socket.internalUsername;
        if (uname && io.internalOnlineUsers && io.internalOnlineUsers.has(uname)) {
            const set = io.internalOnlineUsers.get(uname);
            set.delete(socket.id);
            if (set.size === 0) {
                io.internalOnlineUsers.delete(uname);
                const nowIso = new Date().toISOString();
                io.internalLastSeen.set(uname, nowIso);
                io.emit('internal_presence_update', {
                    username: uname,
                    online: false,
                    lastSeen: nowIso,
                });
            }
        }
    });

    // Send an internal message (text or task card)
    socket.on('send_internal_message', async (data, ack) => {
        const replyAck = (payload) => {
            if (typeof ack === 'function') ack(payload);
        };
        try {
            if (!socket.user) {
                return replyAck({ ok: false, error: 'Session expired. Please reload or log in again.' });
            }
            const { conversationId, senderId, senderName, text, type, taskData, replyTo, mentions } = data || {};
            if (!conversationId || !senderId) {
                return replyAck({ ok: false, error: 'Missing conversationId or senderId.' });
            }

            const isTask = type === 'task' && taskData;
            if (!isTask && !text) {
                return replyAck({ ok: false, error: 'Message text is required.' });
            }

            const safeReplyTo = replyTo && replyTo.messageId
                ? {
                    messageId: String(replyTo.messageId),
                    senderName: String(replyTo.senderName || ''),
                    text: Array.from(String(replyTo.text || '')).slice(0, 200).join(''),
                }
                : undefined;

            // Extract @mentions from text or explicit mentions array
            const extractedMentions = new Set(Array.isArray(mentions) ? mentions.map(String) : []);
            if (text) {
                const regex = /@([a-zA-Z0-9_.-]+)/g;
                let m;
                while ((m = regex.exec(text)) !== null) {
                    extractedMentions.add(m[1]);
                }
            }

            // Build the message — task fields embedded directly, no separate collection
            const msgFields = isTask
                ? {
                    conversationId, senderId, senderName,
                    type: 'task', text: '',
                    taskTitle: taskData.title || '',
                    taskDescription: taskData.description || '',
                    taskAssignedTo: taskData.assignedTo || '',
                    taskDueDate: taskData.dueDate || null,
                    taskStatus: 'pending',
                    ...(safeReplyTo ? { replyTo: safeReplyTo } : {}),
                }
                : {
                    conversationId,
                    senderId,
                    senderName,
                    text,
                    mentions: Array.from(extractedMentions),
                    ...(safeReplyTo ? { replyTo: safeReplyTo } : {}),
                };

            const newMsg = new InternalChatMessage(msgFields);
            await newMsg.save();

            // Update conversation preview + unread counts for all other participants
            const conversation = await InternalConversation.findById(conversationId);
            if (conversation) {
                conversation.lastMessage = isTask ? `\uD83D\uDCCB ${taskData.title}` : text;
                conversation.lastSenderName = senderName;
                conversation.lastMessageAt = new Date();
                if (!conversation.lastReadAt) conversation.lastReadAt = new Map();
                conversation.lastReadAt.set(senderId, new Date());
                if (!conversation.unreadCounts) conversation.unreadCounts = new Map();
                for (const participant of conversation.participants) {
                    if (participant !== senderId) {
                        const prev = conversation.unreadCounts.get(participant) || 0;
                        conversation.unreadCounts.set(participant, prev + 1);
                    }
                }
                await conversation.save();

                const validMentions = Array.from(extractedMentions).filter(
                    (u) => u !== senderId && conversation.participants.includes(u)
                );

                // Push to all participants
                for (const participant of conversation.participants) {
                    io.to(`internal_user_${participant}`).emit('receive_internal_message', newMsg);
                    io.to(`internal_user_${participant}`).emit('internal_conversation_updated', conversation);
                    if (validMentions.includes(participant)) {
                        io.to(`internal_user_${participant}`).emit('internal_mention_alert', {
                            conversationId: String(conversationId),
                            messageId: String(newMsg._id),
                            senderId,
                            senderName,
                            conversationName: conversation.name || senderName,
                            text,
                        });
                    }
                }

                // Send FCM web push notification to other participants
                const recipients = conversation.participants.filter((p) => p !== senderId);
                if (recipients.length > 0) {
                    const mentionedRecipients = recipients.filter((p) => validMentions.includes(p));
                    const normalRecipients = recipients.filter((p) => !validMentions.includes(p));
                    const pushTitle = conversation.type === 'group' && conversation.name
                        ? `${conversation.name} — ${senderName}`
                        : (senderName || 'Team Chat');
                    const pushBody = isTask
                        ? `📋 New task: ${taskData.title}`
                        : text;

                    if (mentionedRecipients.length > 0) {
                        sendPushToUsers(mentionedRecipients, {
                            title: `🔔 Mentioned you — ${pushTitle}`,
                            body: pushBody,
                            data: {
                                type: 'internal_chat_mention',
                                conversationId: String(conversationId),
                                senderId: String(senderId),
                                url: '/admin/internal-chat',
                            },
                        }).catch((pushErr) => {
                            console.error('Internal chat mention push error:', pushErr);
                        });
                    }

                    if (normalRecipients.length > 0) {
                        sendPushToUsers(normalRecipients, {
                            title: pushTitle,
                            body: pushBody,
                            data: {
                                type: 'internal_chat',
                                conversationId: String(conversationId),
                                senderId: String(senderId),
                                url: '/admin/internal-chat',
                            },
                        }).catch((pushErr) => {
                            console.error('Internal chat push error:', pushErr);
                        });
                    }
                }
            }
            replyAck({ ok: true, message: newMsg });
        } catch (err) {
            console.error('Socket send_internal_message error:', err);
            replyAck({ ok: false, error: err.message || 'Failed to send message.' });
        }
    });

    // Typing indicator for internal chat
    socket.on('internal_typing', ({ conversationId, senderId, senderName, isTyping, participants }) => {
        try {
            if (!socket.user || !participants) return;
            for (const participant of participants) {
                if (participant !== senderId) {
                    io.to(`internal_user_${participant}`).emit('internal_display_typing', {
                        conversationId,
                        senderId,
                        senderName,
                        isTyping,
                    });
                }
            }
        } catch (err) {
            console.error('Socket internal_typing error:', err);
        }
    });
});

// Process-level error handling to prevent silent container crashes
process.on('unhandledRejection', (reason, promise) => {
    console.error('Unhandled Promise Rejection at:', promise, 'reason:', reason);
});

process.on('uncaughtException', (err) => {
    console.error('Uncaught Exception thrown:', err);
});

