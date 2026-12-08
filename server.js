const express = require('express');
const http = require('http');
const { Server } = require("socket.io");
const { Client, LocalAuth } = require('whatsapp-web.js');
const qrcode = require('qrcode');
const fs = require('fs');
const path = require('path');
const notifier = require('node-notifier');
const { GoogleGenerativeAI } = require("@google/generative-ai");
const multer = require('multer');
const pdfParse = require('pdf-parse');
const mammoth = require('mammoth');

const app = express();
const server = http.createServer(app);
const io = new Server(server);

// Middleware - no-cache so browsers always get fresh JS/CSS
app.use(express.static('public', {
    etag: false,
    lastModified: false,
    setHeaders: (res) => {
        res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
        res.setHeader('Pragma', 'no-cache');
    }
}));
app.use(express.json());

// Load or initialize automated replies configuration
const REPLIES_FILE = 'replies.json';
let automatedReplies = {};

// Default replies
const defaultReplies = {
    "hola": "¡Hola! Gracias por contactarnos. ¿En qué podemos ayudarte el día de hoy?",
    "precio": "Nuestros precios varían según el servicio. Por favor visita nuestra web o especifica qué servicio te interesa.",
    "horario": "Nuestro horario de atención es de Lunes a Viernes de 9:00 AM a 6:00 PM.",
    "direccion": "Estamos ubicados en Calle Falsa 123, Ciudad Ejemplo."
};

function loadReplies() {
    if (fs.existsSync(REPLIES_FILE)) {
        try {
            const data = fs.readFileSync(REPLIES_FILE, 'utf8');
            automatedReplies = JSON.parse(data);
        } catch (err) {
            console.error("Error loading replies:", err);
            automatedReplies = defaultReplies;
        }
    } else {
        automatedReplies = defaultReplies;
        fs.writeFileSync(REPLIES_FILE, JSON.stringify(automatedReplies, null, 2));
    }
}
loadReplies();

// History Management with Account Isolation
const HISTORY_DIR = 'histories';
if (!fs.existsSync(HISTORY_DIR)) fs.mkdirSync(HISTORY_DIR);

let currentUserId = null;
let conversations = {};

function getHistoryFile() {
    if (!currentUserId) return null;
    return path.join(HISTORY_DIR, `history_${currentUserId}.json`);
}

function loadHistory() {
    conversations = {}; // Force clear memory before loading
    const file = getHistoryFile();
    if (file && fs.existsSync(file)) {
        try {
            conversations = JSON.parse(fs.readFileSync(file, 'utf8'));
            console.log(`[History] Aislamiento exitoso para usuario: ${currentUserId}`);
        } catch (err) {
            console.error("Error loading history:", err);
        }
    }
}

function saveHistory() {
    const file = getHistoryFile();
    try {
        fs.writeFileSync(file, JSON.stringify(conversations, null, 2));
    } catch (err) {
        console.error("Error saving history:", err);
    }
}

const APPOINTMENTS_FILE = 'appointments.json';
let appointmentsData = [];

const KNOWLEDGE_FILE = 'knowledge.json';
let knowledgeData = [];

function loadAppointments() {
    if (fs.existsSync(APPOINTMENTS_FILE)) {
        try {
            appointmentsData = JSON.parse(fs.readFileSync(APPOINTMENTS_FILE, 'utf8'));
        } catch (err) {
            console.error("Error loading appointments:", err);
            appointmentsData = [];
        }
    } else {
        appointmentsData = [];
        fs.writeFileSync(APPOINTMENTS_FILE, JSON.stringify(appointmentsData, null, 2));
    }
}
loadAppointments();

function loadKnowledge() {
    if (fs.existsSync(KNOWLEDGE_FILE)) {
        try {
            knowledgeData = JSON.parse(fs.readFileSync(KNOWLEDGE_FILE, 'utf8'));
        } catch (err) {
            console.error("Error loading knowledge:", err);
            knowledgeData = [];
        }
    } else {
        knowledgeData = [];
        fs.writeFileSync(KNOWLEDGE_FILE, JSON.stringify(knowledgeData, null, 2));
    }
}
loadKnowledge();

// ───────────────────────────────────────────────────────────
// CAMPAIGN ATTRIBUTION
// ───────────────────────────────────────────────────────────
const CAMPAIGNS_FILE = 'campaigns.json';
let campaignsData = [];

function loadCampaigns() {
    if (fs.existsSync(CAMPAIGNS_FILE)) {
        try {
            campaignsData = JSON.parse(fs.readFileSync(CAMPAIGNS_FILE, 'utf8'));
        } catch (e) {
            campaignsData = [];
        }
    } else {
        // Default starter campaigns
        campaignsData = [
            { id: 'camp_1', name: 'Facebook Ads - Enero', keyword: 'FB-ENE', color: '#1877f2', source: 'facebook', active: true, leads: 0 },
            { id: 'camp_2', name: 'Instagram Stories', keyword: 'IG-STORIES', color: '#e1306c', source: 'instagram', active: true, leads: 0 },
            { id: 'camp_3', name: 'Google Ads', keyword: 'GOOGLE', color: '#4285f4', source: 'google', active: true, leads: 0 },
            { id: 'camp_4', name: 'WhatsApp Link Perfil', keyword: 'PERFIL', color: '#25d366', source: 'organic', active: true, leads: 0 },
            { id: 'camp_5', name: 'Email Marketing', keyword: 'EMAIL', color: '#f59e0b', source: 'email', active: true, leads: 0 }
        ];
        fs.writeFileSync(CAMPAIGNS_FILE, JSON.stringify(campaignsData, null, 2));
    }
}
loadCampaigns();

/**
 * Detects which campaign a first message belongs to.
 * Looks for campaign keywords in the message body.
 * Also handles the pattern: [KEYWORD] anywhere in the message.
 */
function detectCampaign(messageBody) {
    if (!messageBody || typeof messageBody !== 'string') return null;
    const upper = messageBody.toUpperCase();
    for (const camp of campaignsData) {
        if (!camp.active || !camp.keyword) continue;
        const kw = camp.keyword.toUpperCase();
        // Match exact keyword, bracket pattern [KW], or as standalone word
        if (
            upper.includes(`[${kw}]`) ||
            upper.includes(`(${kw})`) ||
            new RegExp(`\\b${kw}\\b`).test(upper)
        ) {
            return camp;
        }
    }
    return null;
}

// WhatsApp Client Initialization
const AGENT_SETTINGS_FILE = 'agentSettings.json';
let agentSettings = {};

function loadAgentSettings() {
    if (fs.existsSync(AGENT_SETTINGS_FILE)) {
        try {
            agentSettings = JSON.parse(fs.readFileSync(AGENT_SETTINGS_FILE, 'utf8'));
        } catch (err) {
            console.error("Error loading agent settings:", err);
            agentSettings = {};
        }
    }
}
loadAgentSettings();
const client = new Client({
    authStrategy: new LocalAuth(),
    puppeteer: {
        headless: true,
        args: [
            '--no-sandbox',
            '--disable-setuid-sandbox',
            '--disable-dev-shm-usage',
            '--disable-accelerated-2d-canvas',
            '--no-first-run',
            '--no-zygote',
            '--single-process',
            '--disable-gpu',
            '--disable-canvas-aa',
            '--disable-2d-canvas-clip-aa',
            '--disable-gl-drawing-for-tests',
            '--disable-breakpad',
            '--disable-canvas-sketch-serialization',
            '--js-flags="--max-old-space-size=512"'
        ],
    },
    webVersionCache: {
        type: 'remote',
        remotePath: 'https://raw.githubusercontent.com/wppconnect-team/wa-version/main/html/2.2412.54.html',
    }
});

// Global Error Handlers - CRITICAL for debugging
process.on('unhandledRejection', (reason, promise) => {
    console.error('Unhandled Rejection at:', promise, 'reason:', reason);
});

process.on('uncaughtException', (err) => {
    console.error('Uncaught Exception:', err);
});

let qrCodeData = null;
let clientStatus = 'disconnected'; // disconnected, qr_ready, connecting, ready, error

const BOT_STATE_FILE = 'botStatus.json';
let isBotEnabled = true;
if (fs.existsSync(BOT_STATE_FILE)) {
    try {
        const stateData = JSON.parse(fs.readFileSync(BOT_STATE_FILE, 'utf8'));
        if (stateData.hasOwnProperty('enabled')) {
            isBotEnabled = stateData.enabled;
        }
    } catch (e) { console.error("Error reading bot state", e); }
}

// Status Helper
function updateStatus(status, logic = null) {
    clientStatus = status;
    io.emit('status_update', { status, logic });
}

client.on('qr', (qr) => {
    console.log('QR Code Received - New Session Initialized. Clearing memory.');
    conversations = {}; // Aggressive cleanup
    currentUserId = null;
    qrCodeData = null;

    qrcode.toDataURL(qr, (err, url) => {
        if (err) {
            console.error("Error generating QR code", err);
            updateStatus('error', 'Error generating QR code');
            return;
        }
        qrCodeData = url;
        updateStatus('qr_ready', url);
    });
});

client.on('ready', async () => {
    console.log('Client is ready!');
    qrCodeData = null;

    // Account Isolation: Load only the history belonging to THIS number
    currentUserId = client.info.wid.user;
    loadHistory();

    const connectedInfo = client.info ? (client.info.pushname || client.info.wid.user) : 'Dispositivo vinculado';
    updateStatus('ready', connectedInfo);

    // Ultra-Fast Parallel Sync: Run scraper and official API simultaneously
    (async () => {
        try {
            console.log(`[FastSync] 🚀 Iniciando captura ultra-rápida para: ${client.info.wid.user}`);

            let syncResolved = false;
            let lastChatCount = 0;

            const processChats = (newChats, final = false) => {
                if (syncResolved || !newChats || newChats.length === 0) return;

                // Only resolve if it's the final API or we have a good amount of chats
                if (final) syncResolved = true;

                const selfId = client.info.wid._serialized;
                let addedAny = false;

                newChats.forEach(chat => {
                    if (chat.id === selfId) return;
                    const chatId = chat.id;
                    if (!conversations[chatId]) {
                        addedAny = true;
                        conversations[chatId] = {
                            id: chatId,
                            name: chat.name || chatId,
                            messages: [],
                            lastMessage: chat.lastMessage || "...",
                            timestamp: chat.timestamp || Math.floor(Date.now() / 1000),
                            isPinned: chat.isPinned || false,
                            pinIndex: chat.pinIndex || 0,
                            isArchived: chat.isArchived || false,
                            unreadCount: chat.unreadCount || 0,
                            isGroup: chat.isGroup || false,
                            synced: false
                        };
                    } else {
                        // Update existing with fresh data from WA Store
                        conversations[chatId].name = chat.name || chatId;
                        conversations[chatId].isPinned = chat.isPinned || false;
                        conversations[chatId].isArchived = chat.isArchived || false;
                        conversations[chatId].unreadCount = chat.unreadCount || 0;
                        if (chat.timestamp) conversations[chatId].timestamp = chat.timestamp;
                    }
                });

                if (addedAny || newChats.length !== lastChatCount) {
                    lastChatCount = newChats.length;
                    saveHistory();
                    io.emit('chats_synced');
                }
            };

            // Task 1: Incremental Scraper (Fastest for UI response)
            const scraperTask = (async () => {
                for (let retry = 0; retry < 15; retry++) {
                    if (syncResolved) return;
                    try {
                        const chats = await client.pupPage.evaluate(() => {
                            if (!window.Store || !window.Store.Chat) return null;
                            const all = window.Store.Chat.getModelsArray();
                            if (!all || all.length === 0) return null;
                            return all.slice(0, 100).map(c => ({
                                id: c.id._serialized,
                                name: c.formattedTitle || c.name || c.id._serialized,
                                timestamp: c.t || 0,
                                lastMessage: (c.msgs && c.msgs.length > 0) ? (c.msgs[c.msgs.length - 1].body || "Contenido") : "...",
                                isPinned: c.pin > 0,
                                isArchived: c.archive || false,
                                unreadCount: c.unreadCount || 0
                            }));
                        });
                        if (chats && chats.length > 0) {
                            processChats(chats, chats.length > 40); // If we have >40, we are good enough for first wave
                        }
                    } catch (e) { }
                    await new Promise(r => setTimeout(r, 800)); // Every 0.8s
                }
            })();

            // Task 2: Official API (Deep sync)
            const apiTask = (async () => {
                try {
                    const official = await client.getChats();
                    if (official && official.length > 0 && !syncResolved) {
                        const mapped = official.slice(0, 80).map(c => ({
                            id: c.id._serialized,
                            name: c.name,
                            timestamp: c.timestamp,
                            lastMessage: "Sincronizado",
                            isPinned: c.pinned || false,
                            isArchived: c.archived || false,
                            unreadCount: c.unreadCount || 0
                        }));
                        processChats(mapped, true); // Official API is final
                    }
                } catch (e) {
                    console.error("[FastSync] API oficial falló:", e.message);
                }
            })();

            await Promise.allSettled([scraperTask, apiTask]);

        } catch (err) {
            console.error("[FastSync] Error fatal:", err.message);
        }
    })();
});

client.on('authenticated', () => {
    console.log('Client is authenticated! Pre-clearing memory for specific user sync.');
    conversations = {}; // Aggressive cleanup
    updateStatus('connecting');
});

client.on('auth_failure', msg => {
    console.error('AUTHENTICATION FAILURE', msg);
    updateStatus('error', 'Authentication failure: ' + msg);
});

client.on('disconnected', (reason) => {
    console.log('Client was logged out', reason);
    updateStatus('disconnected', reason);
    qrCodeData = null;
    currentUserId = null; // Clear user ID on disconnect
});

// Helper to process and store messages
async function handleMessage(msg) {
    // Ignore status updates/broadcasts
    if (msg.from === 'status@broadcast') return;

    try {
        // Only load chat/contact info for new incoming messages or if missing
        // For outgoing (msg.fromMe), we still need context

        const chat = await msg.getChat();
        const contact = await msg.getContact();

        const chatId = chat.id._serialized;
        const senderName = contact.pushname || contact.name || contact.number; // fallback
        const isFromMe = msg.fromMe;

        // Initialize chat history if not exists
        if (!conversations[chatId]) {
            conversations[chatId] = {
                id: chatId,
                name: chat.name || senderName || chatId,
                messages: [],
                lastMessage: null,
                timestamp: null
            };
        }

        const messageData = {
            id: msg.id._serialized,
            body: msg.body,
            fromMe: isFromMe,
            timestamp: msg.timestamp, // unix timestamp
            type: msg.type,
            formattedTime: new Date(msg.timestamp * 1000).toLocaleTimeString()
        };

        // Avoid duplicates (checking last 10 messages)
        const isDuplicate = conversations[chatId].messages.slice(-10).some(m => m.id === messageData.id);
        if (!isDuplicate) {
            conversations[chatId].messages.push(messageData);
            conversations[chatId].lastMessage = msg.body;
            conversations[chatId].timestamp = msg.timestamp;

            // Keep only last 50 messages
            if (conversations[chatId].messages.length > 50) {
                conversations[chatId].messages.shift();
            }

            // Extract CRM data automatically
            if (messageData.body && typeof messageData.body === 'string') {
                const bodyStr = messageData.body;
                const emailMatch = bodyStr.match(/([a-zA-Z0-9._-]+@[a-zA-Z0-9._-]+\.[a-zA-Z0-9_-]+)/);
                if (emailMatch) {
                    conversations[chatId].email = emailMatch[1];
                }
                const nameMatch = bodyStr.match(/(?:me llamo|mi nombre es)\s+([A-ZáéíóúÁÉÍÓÚñÑ][a-záéíóúñ]+(?:\s+[A-ZáéíóúÁÉÍÓÚñÑ][a-záéíóúñ]+)?)/i);
                if (nameMatch && nameMatch[1]) {
                    conversations[chatId].extractedName = nameMatch[1];
                }
            }

            // ── CAMPAIGN ATTRIBUTION: detect from any incoming message ──
            if (!isFromMe && !conversations[chatId].campaign) {
                const detectedCampaign = detectCampaign(messageData.body);
                if (detectedCampaign) {
                    conversations[chatId].campaign = {
                        id: detectedCampaign.id,
                        name: detectedCampaign.name,
                        source: detectedCampaign.source,
                        color: detectedCampaign.color,
                        keyword: detectedCampaign.keyword,
                        detectedAt: new Date().toISOString(),
                        detectedFromMessage: messageData.body.substring(0, 100)
                    };
                    const campRecord = campaignsData.find(c => c.id === detectedCampaign.id);
                    if (campRecord) campRecord.leads = (campRecord.leads || 0) + 1;
                    fs.writeFileSync(CAMPAIGNS_FILE, JSON.stringify(campaignsData, null, 2));
                    console.log(`[Attribution] Lead ${chatId} → campaña: ${detectedCampaign.name}`);
                    io.emit('campaign_attributed', { chatId, campaign: conversations[chatId].campaign });
                }
            }

            saveHistory();

            // Emit to frontend
            io.emit('chat_update', {
                chatId: chatId,
                message: messageData,
                chatName: conversations[chatId].name,
                timestamp: conversations[chatId].timestamp
            });

            const nowSecs = Math.floor(Date.now() / 1000);
            const isRecentMessage = msg.timestamp && (nowSecs - msg.timestamp < 60);

            // Trigger OS Notification solo para mensajes RECIENTES
            if (!isFromMe && isRecentMessage) {
                notifier.notify({
                    title: `Nuevo mensaje de ${conversations[chatId].name}`,
                    message: messageData.body || 'Nuevo archivo adjunto/sticker',
                    appID: "AutoCRM WhatsApp Web",
                    sound: true,
                    wait: false
                });
            }
        }

        const nowSecsForBot = Math.floor(Date.now() / 1000);
        const isRecentMessageForBot = msg.timestamp && (nowSecsForBot - msg.timestamp < 60);

        // Automated Reply / AI Logic
        if (!isFromMe && !isDuplicate && !chat.isGroup && isRecentMessageForBot) {
            const rawBody = msg.body || '';
            let responded = false;

            console.log(`[Bot Logic] Mensaje Entrante de ${senderName}: "${rawBody}"`);

            // 1. First prioritize EXACT matches (Respuestas Automáticas)
            const autoRepliesEnabled = String(agentSettings['agentSettings_auto-replies']) !== 'false';
            if (autoRepliesEnabled) {
                for (const [key, responseText] of Object.entries(automatedReplies)) {
                    if (!key || !responseText) continue;
                    const cleanKey = key.trim().toLowerCase();
                    if (rawBody.toLowerCase().includes(cleanKey)) {
                        console.log(`[Bot Logic] Coincidencia exacta encontrada para: "${cleanKey}"`);
                        setTimeout(() => chat.sendMessage(responseText), 1000);
                        responded = true;
                        break;
                    }
                }
            }

            // 2. Fallback to Gemini AI or Simulated Smart Bot if no exact match
            if (!responded && isBotEnabled) {


                // Check if we should use Gemini AI (if API key is somewhat defined / mocked)
                // For this demo, let's use a mocked AI response if the user requested a "smart" bot
                // We will use a fallback or an actual Gemini call if process.env.GEMINI_API_KEY is available or hardcoded globally.
                // But we can construct an intelligent prompt using agentSettings!

                try {
                    // Initialize generative AI if it's available. To make this work locally without a real KEY instantly,
                    // we'll try to use it if configured, otherwise provide a very smart simulated response or fallback to rules.

                    // Usually the API key would come from agentSettings['api-key'] or env.
                    const apiKey = process.env.GEMINI_API_KEY || "simulated";

                    if (apiKey !== "simulated") {
                        const genAI = new GoogleGenerativeAI(apiKey);
                        const model = genAI.getGenerativeModel({ model: "gemini-2.5-flash" });

                        const name = agentSettings['agentSettings_agent-name'] || 'Abraham';
                        const role = agentSettings['agentSettings_agent-role'] || 'asesor';
                        const personality = agentSettings['agentSettings_agent-personality'] || 'amable';
                        const business = agentSettings['agentSettings_business-name'] || 'Renta Skyband MX';
                        const desc = agentSettings['agentSettings_business-desc'] || '';
                        const prods = agentSettings['agentSettings_business-products'] || '';
                        const lang = agentSettings['agentSettings_agent-language'] || 'Español';
                        const tone = agentSettings['agentSettings_agent-tone'] || 'amigable';

                        let historyStr = conversations[chatId].messages.slice(-5).map(m => `${m.fromMe ? 'Asistente' : 'Cliente'}: ${m.body}`).join('\n');
                        let kbStr = knowledgeData.filter(k => k.active !== false).map(k => `${k.title}: ${k.description}`).join('\n');

                        const prompt = `Eres ${name}, un ${role} de la empresa ${business}. 
Tu personalidad es ${personality}, respondes en ${lang} con un tono ${tone}.
No digas que eres una IA. Conversa fluidamente como un humano experto.
Información de la empresa: ${desc}
Nuestros servicios: ${prods}
Base de Conocimientos secreta (usa esto para ayudar al cliente):
${kbStr}

Reglas importantes:
- Usa SOLO la información de arriba. NUNCA inventes precios, disponibilidad, horarios, direcciones, promociones ni condiciones.
- Si el cliente pregunta algo que no está en la información, dile amablemente que un asesor se lo confirma en breve por este mismo chat.
- Si el cliente pide hablar con una persona o tiene una queja, dile que en un momento un asesor lo atiende por aquí.

Historial reciente:
${historyStr}

Cliente acaba de decir: "${rawBody}"
Responde al cliente de manera corta, resolutiva y supremamente natural (como si estuvieras chateando por WhatsApp, usa un emoji si corresponde, pero no exageres):`;

                        const result = await model.generateContent(prompt);
                        const aiResponse = result.response.text();

                        setTimeout(() => {
                            chat.sendMessage(aiResponse).then(() => {
                                console.log(`[Gemini AI] ✓ Mensaje enviado: "${aiResponse}"`);
                            }).catch(err => console.error("[Gemini AI] Error:", err));
                        }, 2000);
                        responded = true;

                    } else {
                        // Simulated Smart Bot for immediate demo satisfaction without API keys
                        console.log(`[SmartSimulated Bot] Analyzing intent intelligently...`);
                        const lowerBody = rawBody.toLowerCase();
                        let responseText = "";

                        const name = agentSettings['agentSettings_agent-name'] || 'Abraham';
                        const business = agentSettings['agentSettings_business-name'] || 'Renta Skyband MX';
                        const welcomeMsg = agentSettings['agentSettings_msg-welcome'] || `¡Hola! 👋 Soy ${name} de ${business}. ¿En qué te puedo ayudar hoy?`;
                        const humanKeywords = (agentSettings['agentSettings_msg-human'] || '')
                            .split(',').map(k => k.trim().toLowerCase()).filter(Boolean);
                        const humanMsg = `Claro, en un momento un asesor de ${business} te atiende por aquí mismo. 🙌`;
                        const infoMsg = `¡Con gusto! Un asesor de ${business} te comparte esa información en breve por este mismo chat. 🙌`;

                        if (humanKeywords.some(k => lowerBody.includes(k)) || lowerBody.includes('humano')) {
                            responseText = humanMsg;
                        } else if (lowerBody.includes('hola') || lowerBody.includes('buenos dias') || lowerBody.includes('buenos días') || lowerBody.includes('buenas')) {
                            responseText = welcomeMsg;
                        } else if (['precio', 'costo', 'cuanto', 'cuánto', 'renta', 'disponib', 'informacion', 'información', 'info'].some(k => lowerBody.includes(k))) {
                            responseText = infoMsg;
                        } else {
                            responseText = agentSettings['agentSettings_msg-fallback'] || 'Disculpa, no entendí bien. ¿Me lo podrías explicar de otra forma? 🙏';
                        }

                        setTimeout(() => {
                            chat.sendMessage(responseText).then(() => {
                                console.log(`[Smart Bot] ✓ Mensaje enviado: "${responseText}"`);
                            }).catch(err => console.error("[Smart Bot] Error:", err));
                        }, 2000 + Math.random() * 2000); // 2 to 4 seconds delay to seem human
                        responded = true;
                    }

                } catch (aiError) {
                    console.error("[AiLogic] Error connecting to Gemini API:", aiError);
                }

            } // End of if (!responded && isBotEnabled)
        }
    } catch (err) {
        console.error("Error processing message:", err);
    }
}

// Captures ALL messages (incoming and outgoing)
client.on('message_create', handleMessage);


// Initialize client with error handling
console.log("Initializing WhatsApp Client...");
client.initialize().catch(err => {
    console.error("Init Error:", err.message);
    updateStatus('error', 'Initialization failed: ' + err.message);
});


// API Endpoints
app.get('/api/replies', (req, res) => {
    res.json(automatedReplies);
});

app.post('/api/replies', (req, res) => {
    const newReplies = req.body;
    if (!newReplies || typeof newReplies !== 'object') {
        return res.status(400).send("Invalid format");
    }
    automatedReplies = newReplies;
    fs.writeFileSync(REPLIES_FILE, JSON.stringify(automatedReplies, null, 2));
    res.json({ success: true, replies: automatedReplies });
});

app.get('/api/agent-settings', (req, res) => {
    res.json(agentSettings);
});

app.post('/api/agent-settings', (req, res) => {
    agentSettings = req.body || {};
    fs.writeFileSync(AGENT_SETTINGS_FILE, JSON.stringify(agentSettings, null, 2));
    res.json({ success: true });
});

// Bot toggle API
app.get('/api/bot-status', (req, res) => {
    res.json({ enabled: isBotEnabled });
});

// WhatsApp current status (for polling on section open)
app.get('/api/wa-status', (req, res) => {
    res.json({ status: clientStatus, qrData: qrCodeData });
});

app.post('/api/bot-status', (req, res) => {
    isBotEnabled = !!req.body.enabled;
    fs.writeFileSync(BOT_STATE_FILE, JSON.stringify({ enabled: isBotEnabled }, null, 2));
    io.emit('bot_status_changed', { enabled: isBotEnabled });
    res.json({ success: true, enabled: isBotEnabled });
});

// WhatsApp Disconnect / Reconnect API
app.post('/api/disconnect', async (req, res) => {
    try {
        updateStatus('disconnected');

        // Clear local memory immediately
        console.log('Session disconnecting. Clearing local state...');
        conversations = {};
        currentUserId = null; // Clear user ID on disconnect

        await client.logout();

        // Auto-reinitialize to show a new QR code immediately
        console.log('Session logged out. Re-initializing for new QR...');
        updateStatus('connecting');
        client.initialize().catch(e => console.error("Auto-init error:", e));

        res.json({ success: true, message: 'Session closed and memory cleared.' });
    } catch (err) {
        console.error('Error during logout:', err);
        conversations = {};
        currentUserId = null; // Clear user ID on disconnect even if logout fails
        updateStatus('disconnected');
        client.initialize().catch(e => console.error("Fallback init error:", e));
        res.json({ success: true, message: 'Forced disconnect and memory cleared.' });
    }
});

app.post('/api/reconnect', async (req, res) => {
    try {
        updateStatus('connecting');
        await client.initialize();
        res.json({ success: true, message: 'Reconnecting...' });
    } catch (err) {
        console.error('Error during reconnect:', err);
        updateStatus('error', err.message);
        res.status(500).json({ success: false, error: err.message });
    }
});

// ── CAMPAIGNS API ──────────────────────────────────────────
app.get('/api/campaigns', (req, res) => {
    res.json(campaignsData);
});

app.post('/api/campaigns', (req, res) => {
    const { name, keyword, color, source } = req.body;
    if (!name || !keyword) return res.status(400).json({ error: 'Name and keyword required' });
    const newCamp = {
        id: 'camp_' + Date.now(),
        name, keyword: keyword.toUpperCase(), color: color || '#6366f1',
        source: source || 'other', active: true, leads: 0,
        createdAt: new Date().toISOString()
    };
    campaignsData.push(newCamp);
    fs.writeFileSync(CAMPAIGNS_FILE, JSON.stringify(campaignsData, null, 2));
    res.json({ success: true, campaign: newCamp });
});

app.put('/api/campaigns/:id', (req, res) => {
    const camp = campaignsData.find(c => c.id === req.params.id);
    if (!camp) return res.status(404).json({ error: 'Not found' });
    Object.assign(camp, req.body);
    if (camp.keyword) camp.keyword = camp.keyword.toUpperCase();
    fs.writeFileSync(CAMPAIGNS_FILE, JSON.stringify(campaignsData, null, 2));
    res.json({ success: true, campaign: camp });
});

app.delete('/api/campaigns/:id', (req, res) => {
    campaignsData = campaignsData.filter(c => c.id !== req.params.id);
    fs.writeFileSync(CAMPAIGNS_FILE, JSON.stringify(campaignsData, null, 2));
    res.json({ success: true });
});

// Attribution stats: leads per campaign
app.get('/api/campaigns/stats', (req, res) => {
    const stats = campaignsData.map(c => ({
        id: c.id, name: c.name, color: c.color, source: c.source,
        leads: c.leads || 0
    }));
    // Also count from conversations
    const conversationsWithCampaign = Object.values(conversations).filter(c => c.campaign);
    const countMap = {};
    conversationsWithCampaign.forEach(c => {
        const cid = c.campaign.id;
        countMap[cid] = (countMap[cid] || 0) + 1;
    });
    stats.forEach(s => { s.leadsDetected = countMap[s.id] || 0; });
    res.json(stats);
});

// Manually assign campaign to a lead
app.post('/api/conversations/:chatId/campaign', (req, res) => {
    const { chatId } = req.params;
    const { campaignId } = req.body;
    if (!conversations[chatId]) return res.status(404).json({ error: 'Chat not found' });
    const camp = campaignsData.find(c => c.id === campaignId);
    if (camp) {
        conversations[chatId].campaign = {
            id: camp.id, name: camp.name, source: camp.source,
            color: camp.color, keyword: camp.keyword,
            detectedAt: new Date().toISOString(), manual: true
        };
    } else {
        conversations[chatId].campaign = null;
    }
    saveHistory();
    res.json({ success: true, campaign: conversations[chatId].campaign });
});


app.get('/api/appointments', (req, res) => {
    res.json(appointmentsData);
});

app.post('/api/appointments', (req, res) => {
    appointmentsData = req.body;
    fs.writeFileSync(APPOINTMENTS_FILE, JSON.stringify(appointmentsData, null, 2));
    res.json({ success: true, data: appointmentsData });
});

app.get('/api/knowledge', (req, res) => {
    res.json(knowledgeData);
});

app.post('/api/knowledge', (req, res) => {
    knowledgeData = req.body;
    fs.writeFileSync(KNOWLEDGE_FILE, JSON.stringify(knowledgeData, null, 2));
    res.json({ success: true, data: knowledgeData });
});

app.delete('/api/knowledge/:id', (req, res) => {
    const id = req.params.id;
    knowledgeData = knowledgeData.filter(k => k.id !== id);
    fs.writeFileSync(KNOWLEDGE_FILE, JSON.stringify(knowledgeData, null, 2));
    res.json({ success: true });
});

// Multer: upload to /uploads folder
const UPLOADS_DIR = path.join(__dirname, 'uploads');
if (!fs.existsSync(UPLOADS_DIR)) fs.mkdirSync(UPLOADS_DIR);

const storage = multer.diskStorage({
    destination: (req, file, cb) => cb(null, UPLOADS_DIR),
    filename: (req, file, cb) => cb(null, Date.now() + '_' + file.originalname)
});
const upload = multer({
    storage,
    fileFilter: (req, file, cb) => {
        const allowed = ['.pdf', '.txt', '.docx', '.doc'];
        const ext = path.extname(file.originalname).toLowerCase();
        if (allowed.includes(ext)) cb(null, true);
        else cb(new Error('Tipo de archivo no permitido. Use PDF, TXT o DOCX.'));
    },
    limits: { fileSize: 10 * 1024 * 1024 } // 10MB
});

app.post('/api/knowledge/upload', upload.single('file'), async (req, res) => {
    if (!req.file) return res.status(400).json({ error: 'No se recibió ningún archivo.' });

    const filePath = req.file.path;
    const ext = path.extname(req.file.originalname).toLowerCase();
    let extractedText = '';

    try {
        if (ext === '.pdf') {
            const buffer = fs.readFileSync(filePath);
            const data = await pdfParse(buffer);
            extractedText = data.text;
        } else if (ext === '.docx' || ext === '.doc') {
            const result = await mammoth.extractRawText({ path: filePath });
            extractedText = result.value;
        } else if (ext === '.txt') {
            extractedText = fs.readFileSync(filePath, 'utf8');
        }

        // Truncate to 8000 chars to keep manageable
        extractedText = extractedText.trim().substring(0, 8000);

        // Create KB entry
        const newEntry = {
            id: Date.now().toString(),
            category: req.body.category || 'documento',
            title: req.body.title || req.file.originalname.replace(ext, ''),
            description: extractedText,
            status: 'Sincronizado',
            active: true,
            fileName: req.file.originalname,
            uploadedAt: new Date().toISOString()
        };

        knowledgeData.push(newEntry);
        fs.writeFileSync(KNOWLEDGE_FILE, JSON.stringify(knowledgeData, null, 2));
        res.json({ success: true, entry: newEntry });
    } catch (err) {
        console.error('Error procesando archivo:', err);
        res.status(500).json({ error: 'Error al procesar el archivo: ' + err.message });
    }
});

// AI Search Test: simulate bot response to a test message
app.post('/api/knowledge/test-search', async (req, res) => {
    const { query } = req.body;
    if (!query) return res.status(400).json({ error: 'Falta el mensaje de prueba.' });

    try {
        const kbStr = knowledgeData.filter(k => k.active).map(k => `## ${k.title}\n${k.description}`).join('\n\n');
        const name = agentSettings['agentSettings_agent-name'] || 'Abraham';
        const business = agentSettings['agentSettings_business-name'] || 'Renta Skyband MX';
        const personality = agentSettings['agentSettings_agent-personality'] || 'amable y profesional';
        const tone = agentSettings['agentSettings_agent-tone'] || 'amigable';

        const apiKey = process.env.GEMINI_API_KEY;

        if (apiKey) {
            const genAI = new GoogleGenerativeAI(apiKey);
            const model = genAI.getGenerativeModel({ model: 'gemini-2.5-flash' });

            const prompt = `Eres ${name} de ${business}. Personalidad: ${personality}. Tono: ${tone}. 
No reveles que eres una IA. Responde como humano experto por WhatsApp (corto, natural, útil, máx 3 líneas, 1 emoji adecuado).

Base de Conocimiento disponible:
${kbStr}

Usa SOLO esa información. NUNCA inventes precios, disponibilidad, horarios ni condiciones; si no lo sabes, di que un asesor lo confirma en breve.

El lead te escribe: "${query}"
Tu respuesta:`;

            const result = await model.generateContent(prompt);
            const aiResponse = result.response.text();
            res.json({ response: aiResponse, source: 'gemini', docsUsed: knowledgeData.filter(k => k.active).length });
        } else {
            // Smart simulated response using KB
            const lq = query.toLowerCase();
            let botResp = '';

            // Search KB for matching content
            const matchedDocs = knowledgeData.filter(k => {
                if (!k.active) return false;
                const combined = (k.title + ' ' + k.description).toLowerCase();
                return lq.split(' ').some(word => word.length > 3 && combined.includes(word));
            });

            if (matchedDocs.length > 0) {
                const doc = matchedDocs[0];
                const snippet = doc.description.substring(0, 200);
                botResp = `Claro, te explico sobre ${doc.title}: ${snippet}... ¿Tienes alguna otra duda? 😊`;
            } else if (lq.includes('precio') || lq.includes('costo') || lq.includes('cuánto')) {
                botResp = `¡Con gusto! Un asesor de ${business} te comparte precios y disponibilidad en breve por este mismo chat. 🙌`;
            } else if (lq.includes('hola') || lq.includes('buenos')) {
                botResp = `¡Hola! 👋 Soy ${name} de ${business}. ¿En qué puedo ayudarte hoy?`;
            } else {
                botResp = `Entiendo tu consulta sobre "${query}". Basándome en mi conocimiento, te puedo orientar mejor si me das más detalles. ¿En qué aspecto específicamente necesitas ayuda? 🤔`;
            }

            res.json({ response: botResp, source: 'simulated', docsUsed: matchedDocs.length });
        }
    } catch (err) {
        console.error('Error en test-search:', err);
        res.status(500).json({ error: 'Error al generar respuesta: ' + err.message });
    }
});

// Chat APIs
app.get('/api/chats', (req, res) => {
    if (clientStatus !== 'ready') return res.json([]);

    // Expert logic: Match WhatsApp Mobile sorting
    // 1. Filter out archived chats by default
    // 2. Sort by Pin status (descending pinIndex)
    // 3. Sort by Timestamp (descending)

    const chatList = Object.values(conversations)
        .filter(c => !c.isArchived) // Don't show archived chats in main list
        .map(c => ({
            id: c.id,
            name: c.name,
            lastMessage: c.lastMessage,
            timestamp: c.timestamp,
            isPinned: c.isPinned || false,
            unreadCount: c.unreadCount || 0,
            formattedTime: new Date(c.timestamp * 1000).toLocaleString()
        }))
        .sort((a, b) => {
            // Sort by pinned status first
            if (a.isPinned && !b.isPinned) return -1;
            if (!a.isPinned && b.isPinned) return 1;
            // If both pinned or both not pinned, sort by time
            return b.timestamp - a.timestamp;
        });

    res.json(chatList);
});

app.get('/api/chats/:id', async (req, res) => {
    if (clientStatus !== 'ready') {
        return res.status(503).json({ error: "WhatsApp not connected" });
    }
    const chatId = req.params.id;
    if (conversations[chatId]) {
        // Lazy-load messages if we haven't fetched them yet
        if (conversations[chatId].messages.length === 0) {
            try {
                const waChat = await client.getChatById(chatId);
                const messages = await waChat.fetchMessages({ limit: 30 });
                for (const m of messages) {
                    const msgData = {
                        id: m.id._serialized,
                        body: m.body || (m.hasMedia ? "📷 Archivo" : ""),
                        fromMe: m.fromMe,
                        timestamp: m.timestamp,
                        type: m.type,
                        formattedTime: new Date(m.timestamp * 1000).toLocaleTimeString()
                    };
                    const isDuplicate = conversations[chatId].messages.some(existing => existing.id === msgData.id);
                    if (!isDuplicate) {
                        conversations[chatId].messages.push(msgData);
                    }
                }
                conversations[chatId].synced = true;
                saveHistory(); // Optional but nice caching
            } catch (e) {
                console.error("Could not lazy-load messages:", e.message);
            }
        }
        res.json(conversations[chatId]);
    } else {
        res.status(404).json({ error: "Chat not found" });
    }
});

app.post('/api/send-message', async (req, res) => {
    if (clientStatus !== 'ready') {
        return res.status(503).json({ error: "WhatsApp not connected" });
    }
    const { chatId, message } = req.body;
    if (!chatId || !message) return res.status(400).json({ error: "Missing chatId or message" });

    try {
        await client.sendMessage(chatId, message);
        res.json({ success: true });
    } catch (err) {
        console.error("Send error:", err);
        res.status(500).json({ error: "Failed to send message" });
    }
});

app.post('/api/send-template', async (req, res) => {
    if (clientStatus !== 'ready') {
        return res.status(503).json({ error: "WhatsApp not connected" });
    }
    const { chatIds, templateText } = req.body;
    if (!chatIds || !Array.isArray(chatIds) || !templateText) {
        return res.status(400).json({ error: "Missing chatIds or templateText" });
    }

    let successCount = 0;
    try {
        for (const cid of chatIds) {
            await client.sendMessage(cid, templateText);
            successCount++;
        }
        res.json({ success: true, count: successCount });
    } catch (err) {
        console.error("Template send error:", err);
        res.status(500).json({ error: "Failed to send templates to some or all contacts", details: err.message });
    }
});



// Socket.io Connection
io.on('connection', (socket) => {
    console.log('Frontend connected');

    // Always send full current state on connect
    const logic = (clientStatus === 'qr_ready' && qrCodeData) ? qrCodeData : null;
    socket.emit('status_update', { status: clientStatus, logic });
    socket.emit('bot_status_changed', { enabled: isBotEnabled });

    // Allow frontend to request current status at any time
    socket.on('request_status', () => {
        const logic = (clientStatus === 'qr_ready' && qrCodeData) ? qrCodeData : null;
        socket.emit('status_update', { status: clientStatus, logic });
    });
});

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => {
    console.log(`Server running on http://localhost:${PORT}`);
});
