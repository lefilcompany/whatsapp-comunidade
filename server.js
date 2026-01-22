const { Client, LocalAuth } = require('whatsapp-web.js');
const express = require('express');
const { WebSocketServer } = require('ws');
const cors = require('cors');
const QRCode = require('qrcode');
const path = require('path');
const os = require('os');

const app = express();
app.use(cors());
app.use(express.json());

const PORT = process.env.PORT || 3001;
const server = app.listen(PORT, () => console.log(`Server running on port ${PORT}`));
const wss = new WebSocketServer({ server, path: '/ws' });

// Usar pasta temporária do sistema ao invés do OneDrive
const AUTH_PATH = process.env.AUTH_PATH || path.join(os.tmpdir(), 'whatsapp-auth-data');
console.log(`Auth data path: ${AUTH_PATH}`);

let client = null;
let isInitializing = false;
let conversations = new Map();
let contacts = new Map();
let messages = new Map();

const broadcast = (data) => {
  const message = JSON.stringify(data);
  wss.clients.forEach(ws => {
    if (ws.readyState === 1) ws.send(message);
  });
};

// Funções de formatação (mantidas iguais)
const formatMessage = (msg, conversationId) => ({
  id: msg.id._serialized || msg.id.id,
  conversationId: conversationId || msg.from || msg.to,
  fromMe: msg.fromMe,
  contactId: msg.fromMe ? msg.to : msg.from,
  type: msg.type || 'text',
  content: msg.body,
  mediaUrl: msg.hasMedia ? msg.mediaKey : null,
  status: 'delivered',
  timestamp: new Date(msg.timestamp * 1000 || Date.now())
});

const formatContact = (contact) => ({
  id: contact.id._serialized,
  phone: contact.id.user,
  name: contact.name || contact.pushname || contact.id.user,
  pushName: contact.pushname,
  avatarUrl: null,
  isOnline: false,
  status: 'active',
  createdAt: new Date(),
  updatedAt: new Date()
});

const formatConversation = (chat, lastMsg) => ({
  id: chat.id._serialized,
  contact: {
    id: chat.id._serialized,
    phone: chat.id.user,
    name: chat.name || chat.id.user,
    pushName: chat.name,
    status: 'active',
    createdAt: new Date(),
    updatedAt: new Date()
  },
  lastMessage: lastMsg,
  unreadCount: chat.unreadCount || 0,
  isPinned: chat.pinned || false,
  isArchived: chat.archived || false,
  updatedAt: new Date()
});

function createClient() {
  return new Client({
    authStrategy: new LocalAuth({ 
      dataPath: AUTH_PATH,
      clientId: 'main'
    }),
    puppeteer: {
      headless: true,
      args: [
        '--no-sandbox',
        '--disable-setuid-sandbox',
        '--disable-dev-shm-usage',
        '--disable-accelerated-2d-canvas',
        '--disable-gpu',
        '--single-process'
      ]
    },
    webVersionCache: {
      type: 'remote',
      remotePath: 'https://raw.githubusercontent.com/ArnoldSmith86/whatsapp-web-versions/main/html/2.2412.54.html'
    }
  });
}

async function initializeClient() {
  if (isInitializing) return;
  isInitializing = true;

  try {
    if (client) {
      try {
        await client.destroy();
      } catch (e) {
        console.log('Error destroying old client:', e.message);
      }
    }

    client = createClient();

    client.on('qr', async (qr) => {
      console.log('QR Code recebido');
      const qrDataUrl = await QRCode.toDataURL(qr);
      broadcast({ type: 'qr', qr: qrDataUrl });
    });

    client.on('ready', async () => {
      console.log('WhatsApp conectado!');
      broadcast({ type: 'connected' });
      await loadInitialData();
    });

    client.on('disconnected', (reason) => {
      console.log('WhatsApp desconectado:', reason);
      broadcast({ type: 'disconnected' });
      // Não tenta logout automático para evitar EBUSY
    });

    client.on('auth_failure', (msg) => {
      console.log('Falha na autenticação:', msg);
      broadcast({ type: 'auth_failure' });
    });

    client.on('message', async (msg) => {
      console.log('Mensagem recebida:', msg.from);
      const conversationId = msg.from;
      const formattedMsg = formatMessage(msg, conversationId);
      
      if (!messages.has(conversationId)) {
        messages.set(conversationId, []);
      }
      messages.get(conversationId).push(formattedMsg);
      
      const chat = await msg.getChat();
      const contact = await msg.getContact();
      
      conversations.set(conversationId, {
        id: conversationId,
        contact: formatContact(contact),
        lastMessage: formattedMsg,
        unreadCount: chat.unreadCount || 1,
        isPinned: false,
        isArchived: false,
        updatedAt: new Date()
      });
      
      broadcast({ type: 'message', message: formattedMsg });
    });

    client.on('message_ack', (msg, ack) => {
      const statusMap = { 0: 'pending', 1: 'sent', 2: 'delivered', 3: 'read', 4: 'read' };
      const formattedMsg = formatMessage(msg, msg.to);
      formattedMsg.status = statusMap[ack] || 'sent';
      broadcast({ type: 'message_status', message: formattedMsg });
    });

    await client.initialize();
    
  } catch (error) {
    console.error('Erro na inicialização:', error);
    broadcast({ type: 'auth_failure' });
  } finally {
    isInitializing = false;
  }
}

async function loadInitialData() {
  try {
    const allContacts = await client.getContacts();
    allContacts.forEach(c => {
      if (c.isMyContact || c.isWAContact) {
        contacts.set(c.id._serialized, formatContact(c));
      }
    });
    
    const chats = await client.getChats();
    for (const chat of chats.slice(0, 50)) {
      const chatMessages = await chat.fetchMessages({ limit: 1 });
      const lastMsg = chatMessages[0] ? formatMessage(chatMessages[0], chat.id._serialized) : null;
      conversations.set(chat.id._serialized, formatConversation(chat, lastMsg));
    }
    console.log(`Carregados ${contacts.size} contatos e ${conversations.size} conversas`);
  } catch (error) {
    console.error('Erro ao carregar dados:', error);
  }
}

// ============ ENDPOINTS REST ============
// (mantidos iguais ao original)

app.get('/health', (req, res) => {
  const info = client?.info;
  if (info) {
    res.json({ status: 'connected', phone: info.wid.user, name: info.pushname });
  } else {
    res.json({ status: 'qr_required' });
  }
});

app.get('/api/contacts', (req, res) => res.json(Array.from(contacts.values())));
app.get('/api/contacts/:id', (req, res) => {
  const contact = contacts.get(req.params.id);
  contact ? res.json(contact) : res.status(404).json({ error: 'Not found' });
});

app.post('/api/contacts/sync', async (req, res) => {
  try {
    const allContacts = await client.getContacts();
    contacts.clear();
    allContacts.forEach(c => {
      if (c.isMyContact || c.isWAContact) {
        contacts.set(c.id._serialized, formatContact(c));
      }
    });
    res.json({ synced: contacts.size });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

app.get('/api/conversations', (req, res) => {
  const convList = Array.from(conversations.values());
  convList.sort((a, b) => new Date(b.updatedAt) - new Date(a.updatedAt));
  res.json(convList);
});

app.get('/api/conversations/:id', (req, res) => {
  const conv = conversations.get(req.params.id);
  conv ? res.json(conv) : res.status(404).json({ error: 'Not found' });
});

app.post('/api/conversations/:id/read', async (req, res) => {
  try {
    const chat = await client.getChatById(req.params.id);
    await chat.sendSeen();
    const conv = conversations.get(req.params.id);
    if (conv) {
      conv.unreadCount = 0;
      conversations.set(req.params.id, conv);
    }
    res.json({ success: true });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

app.get('/api/messages/:conversationId', async (req, res) => {
  const { conversationId } = req.params;
  const limit = parseInt(req.query.limit) || 50;
  
  try {
    let msgList = messages.get(conversationId) || [];
    if (msgList.length === 0) {
      const chat = await client.getChatById(conversationId);
      const chatMessages = await chat.fetchMessages({ limit });
      msgList = chatMessages.map(m => formatMessage(m, conversationId));
      messages.set(conversationId, msgList);
    }
    res.json(msgList.slice(-limit));
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

app.post('/api/messages/send', async (req, res) => {
  const { to, content, type = 'text' } = req.body;
  if (!to || !content) {
    return res.status(400).json({ error: 'to and content are required' });
  }
  
  try {
    let chatId = to;
    if (!to.includes('@')) {
      chatId = `${to.replace(/\D/g, '')}@c.us`;
    }
    
    const msg = await client.sendMessage(chatId, content);
    const formattedMsg = formatMessage(msg, chatId);
    
    if (!messages.has(chatId)) {
      messages.set(chatId, []);
    }
    messages.get(chatId).push(formattedMsg);
    broadcast({ type: 'message', message: formattedMsg });
    res.json(formattedMsg);
  } catch (error) {
    console.error('Erro ao enviar:', error);
    res.status(500).json({ error: error.message });
  }
});

// ============ WEBSOCKET ============
wss.on('connection', (ws) => {
  console.log('Cliente WebSocket conectado');
  if (client?.info) {
    ws.send(JSON.stringify({ type: 'connected' }));
  }
  ws.on('close', () => console.log('Cliente WebSocket desconectado'));
});

// ============ GRACEFUL SHUTDOWN ============
process.on('SIGINT', async () => {
  console.log('\nEncerrando servidor...');
  try {
    if (client) {
      await client.destroy();
    }
  } catch (e) {
    console.log('Erro ao encerrar cliente:', e.message);
  }
  server.close(() => {
    console.log('Servidor encerrado');
    process.exit(0);
  });
});

// Iniciar
console.log('Iniciando cliente WhatsApp...');
initializeClient();
