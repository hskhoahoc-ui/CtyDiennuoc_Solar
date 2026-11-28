require('dotenv').config();
const express = require('express');
const { Pool } = require('pg');
const cors = require('cors');
const path = require('path');
const multer = require('multer');
const XLSX = require('xlsx');
const { GoogleGenerativeAI } = require('@google/generative-ai');

const app = express();
const port = process.env.PORT || 3000;

app.use(cors());
app.use(express.json());
app.use(express.urlencoded({ extended: true }));
app.use(express.static(path.join(__dirname, 'public')));

// PostgreSQL Connection
const pool = new Pool({
  connectionString: process.env.DATABASE_URL || 'postgresql://postgres:postgres@localhost:5432/angiang_solar',
  ssl: process.env.DATABASE_URL ? { rejectUnauthorized: false } : false
});

// Initialize Database Tables (giữ nguyên các bảng cũ + bổ sung bảng phục vụ gói trọn gói, trạng thái & chatbot theo IP)
pool.query(`
  CREATE TABLE IF NOT EXISTS package_quotations (
      id SERIAL PRIMARY KEY,
      image_url TEXT,
      package_name VARCHAR(255) NOT NULL,
      power VARCHAR(100),
      battery_warranty VARCHAR(100),
      inverter_warranty VARCHAR(100),
      accu_warranty VARCHAR(100),
      package_price NUMERIC(15,2) DEFAULT 0,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
  );

  CREATE TABLE IF NOT EXISTS solar_products (
      id SERIAL PRIMARY KEY,
      image_url TEXT,
      brand VARCHAR(255) NOT NULL,
      power VARCHAR(100),
      category VARCHAR(255),
      catalog_link TEXT,
      stock INTEGER DEFAULT 0,
      unit VARCHAR(50) DEFAULT 'Tấm',
      import_price NUMERIC(15,2) DEFAULT 0,
      selling_price NUMERIC(15,2) DEFAULT 0,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
  );

  CREATE TABLE IF NOT EXISTS materials (
      id SERIAL PRIMARY KEY,
      image_url TEXT,
      name VARCHAR(255) NOT NULL,
      category VARCHAR(255),
      stock INTEGER DEFAULT 0,
      unit VARCHAR(50) DEFAULT 'Kg',
      import_price NUMERIC(15,2) DEFAULT 0,
      selling_price NUMERIC(15,2) DEFAULT 0,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
  );

  CREATE TABLE IF NOT EXISTS equipment (
      id SERIAL PRIMARY KEY,
      image_url TEXT,
      brand VARCHAR(255) NOT NULL,
      power VARCHAR(100),
      category VARCHAR(255),
      catalog_link TEXT,
      stock INTEGER DEFAULT 0,
      unit VARCHAR(50) DEFAULT 'Bộ',
      import_price NUMERIC(15,2) DEFAULT 0,
      selling_price NUMERIC(15,2) DEFAULT 0,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
  );

  CREATE TABLE IF NOT EXISTS customers (
      id SERIAL PRIMARY KEY,
      name VARCHAR(255) NOT NULL,
      address TEXT,
      link TEXT,
      status VARCHAR(50) DEFAULT 'Hoạt động',
      is_online BOOLEAN DEFAULT true,
      last_status_change TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
  );

  CREATE TABLE IF NOT EXISTS services (
      id SERIAL PRIMARY KEY,
      service_type VARCHAR(255) NOT NULL,
      description TEXT,
      unit VARCHAR(50) DEFAULT 'Gói',
      price NUMERIC(15,2) DEFAULT 0,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
  );

  CREATE TABLE IF NOT EXISTS quotations (
      id SERIAL PRIMARY KEY,
      code VARCHAR(50) UNIQUE,
      power_kw VARCHAR(100),
      customer_name VARCHAR(255),
      items JSONB,
      install_cost NUMERIC(15,2) DEFAULT 0,
      design_cost NUMERIC(15,2) DEFAULT 0,
      total_amount NUMERIC(15,2) DEFAULT 0,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
  );

  CREATE TABLE IF NOT EXISTS sales (
      id SERIAL PRIMARY KEY,
      invoice_code VARCHAR(50) UNIQUE,
      customer_name VARCHAR(255),
      phone VARCHAR(50),
      address TEXT,
      content TEXT,
      items JSONB,
      total_amount NUMERIC(15,2) DEFAULT 0,
      total_import_cost NUMERIC(15,2) DEFAULT 0,
      profit NUMERIC(15,2) DEFAULT 0,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
  );

  CREATE TABLE IF NOT EXISTS expenses (
      id SERIAL PRIMARY KEY,
      customer_name VARCHAR(255),
      content TEXT,
      cost NUMERIC(15,2) DEFAULT 0,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
  );

  CREATE TABLE IF NOT EXISTS admins (
      id SERIAL PRIMARY KEY,
      username VARCHAR(100) UNIQUE NOT NULL,
      password VARCHAR(255) NOT NULL,
      full_name VARCHAR(255),
      role VARCHAR(50) DEFAULT 'Quản trị viên',
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
  );

  CREATE TABLE IF NOT EXISTS chatbot_leads (
      id SERIAL PRIMARY KEY,
      client_ip VARCHAR(100),
      session_token VARCHAR(120),
      customer_name VARCHAR(255) DEFAULT 'Khách vãng lai',
      phone VARCHAR(50),
      chat_content TEXT,
      messages_json JSONB DEFAULT '[]'::jsonb,
      status VARCHAR(50) DEFAULT 'Chưa tư vấn',
      last_active_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
  );

  ALTER TABLE materials ADD COLUMN IF NOT EXISTS image_url TEXT;
  ALTER TABLE customers ADD COLUMN IF NOT EXISTS is_online BOOLEAN DEFAULT true;
  ALTER TABLE customers ADD COLUMN IF NOT EXISTS last_status_change TIMESTAMP DEFAULT CURRENT_TIMESTAMP;
  ALTER TABLE chatbot_leads ADD COLUMN IF NOT EXISTS client_ip VARCHAR(100);
  ALTER TABLE chatbot_leads ADD COLUMN IF NOT EXISTS session_token VARCHAR(120);
  ALTER TABLE chatbot_leads ADD COLUMN IF NOT EXISTS messages_json JSONB DEFAULT '[]'::jsonb;
  ALTER TABLE chatbot_leads ADD COLUMN IF NOT EXISTS last_active_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP;
`).then(() => console.log("Database tables verified/created.")).catch(err => console.error("DB Init Error:", err));

const upload = multer({ storage: multer.memoryStorage() });

// --- Helper lấy IP thực tế & quản lý phiên chat theo IP ---
function getClientIp(req) {
  const forwarded = req.headers['x-forwarded-for'];
  let rawIp = '';
  if (forwarded) {
    rawIp = String(forwarded).split(',')[0].trim();
  } else {
    rawIp = req.socket?.remoteAddress || req.ip || 'unknown-ip';
  }
  return rawIp.replace(/^::ffff:/i, '');
}

function extractPhone(text) {
  const match = String(text || '').match(/(?:\+84|0)(?:3|5|7|8|9)\d{8}\b/);
  return match ? match[0] : null;
}

function extractCustomerName(text) {
  const str = String(text || '');
  const m = str.match(/(?:tôi tên là|mình tên là|tên em là|anh tên|chị tên|em tên)\s+([A-Za-zÀ-ỹ\s]{2,35})/i);
  return m ? m[1].trim() : null;
}

async function buildStoreContext() {
  const [pkgs, prods, mats, eqs, servs, custs] = await Promise.all([
    pool.query('SELECT * FROM package_quotations ORDER BY id DESC LIMIT 20').catch(() => ({ rows: [] })),
    pool.query('SELECT * FROM solar_products ORDER BY id DESC LIMIT 25').catch(() => ({ rows: [] })),
    pool.query('SELECT * FROM materials ORDER BY id DESC LIMIT 25').catch(() => ({ rows: [] })),
    pool.query('SELECT * FROM equipment ORDER BY id DESC LIMIT 25').catch(() => ({ rows: [] })),
    pool.query('SELECT * FROM services ORDER BY id DESC LIMIT 20').catch(() => ({ rows: [] })),
    pool.query('SELECT name, address, status, is_online FROM customers ORDER BY id DESC LIMIT 15').catch(() => ({ rows: [] }))
  ]);

  return `
THÔNG TIN DOANH NGHIỆP:
- Tên đơn vị: CÔNG TY CP ĐIỆN NƯỚC AN GIANG (POWACO) - Mảng Điện Năng Lượng Mặt Trời
- Địa chỉ: 821 Trần Hưng Đạo – Tổ 13 – Khóm Bình Thới 1 – Phường Bình Đức – Tỉnh An Giang
- Hotline: 0296 3603 382 | Zalo: http://zalo.me/385561373292339133?src=qr
- Website: https://ctydiennuocag-solar.onrender.com/

KỊCH BẢN TƯ VẤN:
1. Chào hỏi thân thiện, xưng hô lịch sự (Quý khách / Anh/Chị), tư vấn đúng trọng tâm hệ thống điện mặt trời hòa lưới / hybrid / lưu trữ, công suất theo nhu cầu tiêu thụ điện (kWh/tháng), chế độ bảo hành và khảo sát thực tế tại An Giang.
2. Luôn ưu tiên báo giá, thông số, bảo hành và tồn kho có trong dữ liệu hệ thống bên dưới. Nếu khách hỏi mặt hàng/mức giá chưa có trong dữ liệu, báo rõ chưa có thông tin niêm yết chính thức và mời để lại SĐT hoặc gọi Hotline 0296 3603 382 để kỹ thuật báo giá chính xác.
3. Khéo léo hỏi nhu cầu hóa đơn tiền điện hàng tháng, loại mái (mái tôn, mái bê tông...) và SĐT liên hệ nếu khách muốn khảo sát / báo giá chi tiết.
4. Trả lời ngắn gọn, rõ ràng, dễ đọc trên điện thoại, dùng tiếng Việt tự nhiên.

DỮ LIỆU GÓI TRỌN GÓI:
${pkgs.rows.length ? pkgs.rows.map(r => `- ${r.package_name}: CS ${r.power}, Giá ${Number(r.package_price || 0).toLocaleString('vi-VN')} VNĐ, BH Pin: ${r.battery_warranty || 'N/A'}, BH Biến tần: ${r.inverter_warranty || 'N/A'}, BH Accu: ${r.accu_warranty || 'N/A'}`).join('\n') : '(Chưa có dữ liệu)'}

DỮ LIỆU PIN NLMT:
${prods.rows.length ? prods.rows.map(r => `- ${r.brand} ${r.power} (${r.category || 'Pin NLMT'}): Giá ${Number(r.selling_price || 0).toLocaleString('vi-VN')} VNĐ/${r.unit || 'Tấm'}, Tồn: ${r.stock}`).join('\n') : '(Chưa có dữ liệu)'}

DỮ LIỆU THIẾT BỊ (INVERTER / BIẾN TẦN / LƯU TRỮ):
${eqs.rows.length ? eqs.rows.map(r => `- ${r.brand} ${r.power} (${r.category || 'Thiết bị'}): Giá ${Number(r.selling_price || 0).toLocaleString('vi-VN')} VNĐ/${r.unit || 'Bộ'}, Tồn: ${r.stock}`).join('\n') : '(Chưa có dữ liệu)'}

DỮ LIỆU VẬT TƯ:
${mats.rows.length ? mats.rows.map(r => `- ${r.name} (${r.category || 'Vật tư'}): Giá ${Number(r.selling_price || 0).toLocaleString('vi-VN')} VNĐ/${r.unit || 'Mét'}, Tồn: ${r.stock}`).join('\n') : '(Chưa có dữ liệu)'}

BẢNG GIÁ DỊCH VỤ:
${servs.rows.length ? servs.rows.map(r => `- ${r.service_type}: ${r.description || ''} | Giá ${Number(r.price || 0).toLocaleString('vi-VN')} VNĐ/${r.unit || 'Gói'}`).join('\n') : '(Chưa có dữ liệu)'}

DỰ ÁN / KHÁCH HÀNG TIÊU BIỂU:
${custs.rows.length ? custs.rows.map(r => `- ${r.name} (${r.address || 'An Giang'}) - Trạng thái: ${r.status || 'Hoạt động'}`).join('\n') : '(Chưa có dữ liệu)'}
`.trim();
}

function buildFallbackReply(userMessage, storeContext) {
  const msg = String(userMessage || '').toLowerCase();
  if (/(0\d{9})/.test(msg)) {
    return "Dạ em đã ghi nhận số điện thoại của Quý khách vào hệ thống hỗ trợ. Nhân viên kỹ thuật CÔNG TY CP ĐIỆN NƯỚC AN GIANG sẽ liên hệ tư vấn sớm nhất hoặc Quý khách có thể gọi trực tiếp Hotline 0296 3603 382 ạ.";
  }
  if (msg.includes('giá') || msg.includes('trọn gói') || msg.includes('kw')) {
    return "Dạ Quý khách vui lòng cho em biết hóa đơn tiền điện hàng tháng khoảng bao nhiêu tiền hoặc công suất mong muốn (ví dụ 3kW, 5kW, 10kW...) để em tư vấn gói phù hợp, hoặc liên hệ Hotline 0296 3603 382 / Zalo để nhận báo giá chi tiết ạ.";
  }
  return `Xin chào Quý khách! Em là trợ lý tư vấn Điện Năng Lượng Mặt Trời - CÔNG TY CP ĐIỆN NƯỚC AN GIANG (821 Trần Hưng Đạo, P. Bình Đức, An Giang). Quý khách cần tư vấn gói trọn gói, pin NLMT, biến tần hay dịch vụ lắp đặt? Hotline hỗ trợ: 0296 3603 382.\n\n${storeContext.slice(0, 600)}...`;
}

// --- API CHATBOT THEO IP + GEMINI AI ---
app.post('/api/chat', async (req, res) => {
  try {
    const { message, history } = req.body || {};
    const cleanMsg = String(message || '').trim();
    if (!cleanMsg) {
      return res.status(400).json({ error: 'Nội dung tin nhắn trống' });
    }

    const clientIp = getClientIp(req);
    const now = new Date();
    const timeoutMinutes = 30; // Hết phiên nếu mất kết nối / không chat quá 30 phút

    // Tìm phiên chat gần nhất của cùng IP
    const existingRes = await pool.query(
      'SELECT * FROM chatbot_leads WHERE client_ip = $1 ORDER BY last_active_at DESC, id DESC LIMIT 1',
      [clientIp]
    );

    let lead = existingRes.rows[0] || null;
    const isSessionExpired = lead && lead.last_active_at
      ? ((now - new Date(lead.last_active_at)) / (1000 * 60)) > timeoutMinutes
      : false;

    const storeContext = await buildStoreContext();
    let botReply = '';

    if (process.env.GEMINI_API_KEY) {
      try {
        const genAI = new GoogleGenerativeAI(process.env.GEMINI_API_KEY);
        const model = genAI.getGenerativeModel({
          model: process.env.GEMINI_MODEL || 'gemini-2.5-flash',
          systemInstruction: storeContext
        });

        const formattedHistory = Array.isArray(history)
          ? history
              .slice(-12)
              .filter(h => h && h.parts && h.parts[0] && typeof h.parts[0].text === 'string')
              .map(h => ({
                role: h.role === 'model' ? 'model' : 'user',
                parts: [{ text: h.parts[0].text }]
              }))
          : [];

        // Nếu history cuối cùng đã chứa chính tin nhắn hiện tại thì bỏ phần tử cuối để startChat + sendMessage không lặp
        if (
          formattedHistory.length > 0 &&
          formattedHistory[formattedHistory.length - 1].role === 'user' &&
          formattedHistory[formattedHistory.length - 1].parts[0].text === cleanMsg
        ) {
          formattedHistory.pop();
        }

        const chatSession = model.startChat({ history: formattedHistory });
        const result = await chatSession.sendMessage(cleanMsg);
        botReply = result.response.text() || buildFallbackReply(cleanMsg, storeContext);
      } catch (aiErr) {
        console.error('Gemini AI error:', aiErr.message);
        botReply = buildFallbackReply(cleanMsg, storeContext);
      }
    } else {
      botReply = buildFallbackReply(cleanMsg, storeContext);
    }

    const detectedPhone = extractPhone(cleanMsg);
    const detectedName = extractCustomerName(cleanMsg);
    const timeStr = now.toLocaleTimeString('vi-VN', { hour: '2-digit', minute: '2-digit' });
    const entryLine = `[${timeStr}] Khách (${clientIp}): ${cleanMsg}\n[${timeStr}] AI: ${botReply}`;

    if (!lead || isSessionExpired) {
      const sessionToken = `IP-${clientIp}-${Date.now()}`;
      const initMessages = [
        { sender: 'user', text: cleanMsg, time: now.toISOString(), ip: clientIp },
        { sender: 'bot', text: botReply, time: now.toISOString(), ip: clientIp }
      ];
      const inserted = await pool.query(
        `INSERT INTO chatbot_leads (client_ip, session_token, customer_name, phone, chat_content, messages_json, status, last_active_at)
         VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7, $8) RETURNING *`,
        [
          clientIp,
          sessionToken,
          detectedName || 'Khách vãng lai',
          detectedPhone,
          entryLine,
          JSON.stringify(initMessages),
          'Đang chat',
          now
        ]
      );
      lead = inserted.rows[0];
    } else {
      let msgList = Array.isArray(lead.messages_json) ? lead.messages_json : [];
      if (typeof lead.messages_json === 'string') {
        try { msgList = JSON.parse(lead.messages_json); } catch (_) { msgList = []; }
      }
      msgList.push(
        { sender: 'user', text: cleanMsg, time: now.toISOString(), ip: clientIp },
        { sender: 'bot', text: botReply, time: now.toISOString(), ip: clientIp }
      );

      const updatedContent = lead.chat_content
        ? `${lead.chat_content}\n${entryLine}`
        : entryLine;

      const updatedName = detectedName || (lead.customer_name && lead.customer_name !== 'Khách vãng lai' ? lead.customer_name : 'Khách vãng lai');
      const updatedPhone = detectedPhone || lead.phone || null;
      const updatedStatus = lead.status === 'Đã tư vấn' ? 'Đang chat' : (lead.status || 'Đang chat');

      const updated = await pool.query(
        `UPDATE chatbot_leads
         SET customer_name = $1, phone = $2, chat_content = $3, messages_json = $4::jsonb, status = $5, last_active_at = $6
         WHERE id = $7 RETURNING *`,
        [updatedName, updatedPhone, updatedContent, JSON.stringify(msgList), updatedStatus, now, lead.id]
      );
      lead = updated.rows[0];
    }

    const diffSeconds = Math.max(0, Math.floor((new Date() - new Date(lead.last_active_at)) / 1000));
    const chatStatus = diffSeconds <= 180 ? 'Đang hoạt động (Online)' : 'Tạm nghỉ / Chờ phản hồi';

    res.json({
      reply: botReply,
      session: {
        id: lead.id,
        client_ip: lead.client_ip,
        session_token: lead.session_token,
        customer_name: lead.customer_name,
        phone: lead.phone,
        status: lead.status,
        live_status: chatStatus,
        last_active_at: lead.last_active_at
      }
    });
  } catch (err) {
    console.error('POST /api/chat error:', err);
    res.status(500).json({ error: err.message });
  }
});

// Lấy danh sách phiên chat / leads theo IP (mỗi IP/phiên là 1 khách hàng)
app.get('/api/chatbot-leads', async (req, res) => {
  try {
    const result = await pool.query('SELECT * FROM chatbot_leads ORDER BY last_active_at DESC, id DESC');
    const now = new Date();
    const rows = result.rows.map(r => {
      const lastActive = r.last_active_at || r.created_at;
      const diffMinutes = lastActive ? (now - new Date(lastActive)) / (1000 * 60) : 999;
      const isOnlineSession = diffMinutes <= 3;
      const isSessionOpen = diffMinutes <= 30;
      return {
        ...r,
        is_online_session: isOnlineSession,
        is_session_open: isSessionOpen,
        session_state_label: isOnlineSession
          ? 'Đang chat trực tuyến'
          : (isSessionOpen ? 'Phiên đang mở (cùng IP)' : 'Hết phiên / Mất kết nối')
      };
    });
    res.json(rows);
  } catch (err) { res.status(500).json({ error: err.message }); }
});

app.put('/api/chatbot-leads/:id', async (req, res) => {
  try {
    const { id } = req.params;
    const { status, customer_name, phone } = req.body;
    const result = await pool.query(
      `UPDATE chatbot_leads
       SET status = COALESCE($1, status),
           customer_name = COALESCE($2, customer_name),
           phone = COALESCE($3, phone)
       WHERE id = $4 RETURNING *`,
      [status, customer_name, phone, id]
    );
    res.json(result.rows[0]);
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// 0. Package Quotations (Báo giá trọn gói)
app.get('/api/package-quotations', async (req, res) => {
  try {
    const result = await pool.query('SELECT * FROM package_quotations ORDER BY id DESC');
    res.json(result.rows);
  } catch (err) { res.status(500).json({ error: err.message }); }
});

app.post('/api/package-quotations', async (req, res) => {
  try {
    const { image_url, package_name, power, battery_warranty, inverter_warranty, accu_warranty, package_price } = req.body;
    const result = await pool.query(
      `INSERT INTO package_quotations (image_url, package_name, power, battery_warranty, inverter_warranty, accu_warranty, package_price)
       VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING *`,
      [image_url, package_name, power, battery_warranty, inverter_warranty, accu_warranty, package_price || 0]
    );
    res.json(result.rows[0]);
  } catch (err) { res.status(500).json({ error: err.message }); }
});

app.put('/api/package-quotations/:id', async (req, res) => {
  try {
    const { id } = req.params;
    const { image_url, package_name, power, battery_warranty, inverter_warranty, accu_warranty, package_price } = req.body;
    const result = await pool.query(
      `UPDATE package_quotations SET image_url=$1, package_name=$2, power=$3, battery_warranty=$4, inverter_warranty=$5, accu_warranty=$6, package_price=$7 WHERE id=$8 RETURNING *`,
      [image_url, package_name, power, battery_warranty, inverter_warranty, accu_warranty, package_price || 0, id]
    );
    res.json(result.rows[0]);
  } catch (err) { res.status(500).json({ error: err.message }); }
});

app.delete('/api/package-quotations/:id', async (req, res) => {
  try {
    await pool.query('DELETE FROM package_quotations WHERE id=$1', [req.params.id]);
    res.json({ success: true });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// 1. Solar Products
app.get('/api/solar-products', async (req, res) => {
  try {
    const result = await pool.query('SELECT * FROM solar_products ORDER BY id DESC');
    res.json(result.rows);
  } catch (err) { res.status(500).json({ error: err.message }); }
});

app.post('/api/solar-products', async (req, res) => {
  try {
    const { image_url, brand, power, category, catalog_link, stock, unit, import_price, selling_price } = req.body;
    const result = await pool.query(
      `INSERT INTO solar_products (image_url, brand, power, category, catalog_link, stock, unit, import_price, selling_price) 
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) RETURNING *`,
      [image_url, brand, power, category, catalog_link, stock || 0, unit || 'Tấm', import_price || 0, selling_price || 0]
    );
    res.json(result.rows[0]);
  } catch (err) { res.status(500).json({ error: err.message }); }
});

app.put('/api/solar-products/:id', async (req, res) => {
  try {
    const { id } = req.params;
    const { image_url, brand, power, category, catalog_link, stock, unit, import_price, selling_price } = req.body;
    const result = await pool.query(
      `UPDATE solar_products SET image_url=$1, brand=$2, power=$3, category=$4, catalog_link=$5, stock=$6, unit=$7, import_price=$8, selling_price=$9 WHERE id=$10 RETURNING *`,
      [image_url, brand, power, category, catalog_link, stock, unit, import_price, selling_price, id]
    );
    res.json(result.rows[0]);
  } catch (err) { res.status(500).json({ error: err.message }); }
});

app.delete('/api/solar-products/:id', async (req, res) => {
  try {
    await pool.query('DELETE FROM solar_products WHERE id=$1', [req.params.id]);
    res.json({ success: true });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// 2. Materials
app.get('/api/materials', async (req, res) => {
  try {
    const result = await pool.query('SELECT * FROM materials ORDER BY id DESC');
    res.json(result.rows);
  } catch (err) { res.status(500).json({ error: err.message }); }
});

app.post('/api/materials', async (req, res) => {
  try {
    const { image_url, name, category, stock, unit, import_price, selling_price } = req.body;
    const result = await pool.query(
      `INSERT INTO materials (image_url, name, category, stock, unit, import_price, selling_price) VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING *`,
      [image_url, name, category, stock || 0, unit || 'Kg', import_price || 0, selling_price || 0]
    );
    res.json(result.rows[0]);
  } catch (err) { res.status(500).json({ error: err.message }); }
});

app.put('/api/materials/:id', async (req, res) => {
  try {
    const { id } = req.params;
    const { image_url, name, category, stock, unit, import_price, selling_price } = req.body;
    const result = await pool.query(
      `UPDATE materials SET image_url=$1, name=$2, category=$3, stock=$4, unit=$5, import_price=$6, selling_price=$7 WHERE id=$8 RETURNING *`,
      [image_url, name, category, stock, unit, import_price, selling_price, id]
    );
    res.json(result.rows[0]);
  } catch (err) { res.status(500).json({ error: err.message }); }
});

app.delete('/api/materials/:id', async (req, res) => {
  try {
    await pool.query('DELETE FROM materials WHERE id=$1', [req.params.id]);
    res.json({ success: true });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

app.post('/api/materials/import', upload.single('file'), async (req, res) => {
  try {
    if (!req.file) return res.status(400).json({ error: 'Chưa tải lên file xlsx' });
    const workbook = XLSX.read(req.file.buffer, { type: 'buffer' });
    const sheetName = workbook.SheetNames[0];
    const rows = XLSX.utils.sheet_to_json(workbook.Sheets[sheetName]);
    
    for (let r of rows) {
      const name = r['Tên vật tư'] || r['name'] || 'Vật tư mới';
      const category = r['Loại vật tư'] || r['category'] || 'Chung';
      const stock = parseInt(r['Số lượng'] || r['stock'] || 10);
      const unit = r['Đơn vị tính'] || r['unit'] || 'Kg';
      const import_price = parseFloat(r['Giá nhập'] || r['import_price'] || 0);
      const selling_price = parseFloat(r['Giá bán'] || r['selling_price'] || 0);
      
      await pool.query(
        `INSERT INTO materials (name, category, stock, unit, import_price, selling_price) VALUES ($1, $2, $3, $4, $5, $6)`,
        [name, category, stock, unit, import_price, selling_price]
      );
    }
    res.json({ success: true, count: rows.length });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// 3. Equipment
app.get('/api/equipment', async (req, res) => {
  try {
    const result = await pool.query('SELECT * FROM equipment ORDER BY id DESC');
    res.json(result.rows);
  } catch (err) { res.status(500).json({ error: err.message }); }
});

app.post('/api/equipment', async (req, res) => {
  try {
    const { image_url, brand, power, category, catalog_link, stock, unit, import_price, selling_price } = req.body;
    const result = await pool.query(
      `INSERT INTO equipment (image_url, brand, power, category, catalog_link, stock, unit, import_price, selling_price) 
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) RETURNING *`,
      [image_url, brand, power, category, catalog_link, stock || 0, unit || 'Bộ', import_price || 0, selling_price || 0]
    );
    res.json(result.rows[0]);
  } catch (err) { res.status(500).json({ error: err.message }); }
});

app.put('/api/equipment/:id', async (req, res) => {
  try {
    const { id } = req.params;
    const { image_url, brand, power, category, catalog_link, stock, unit, import_price, selling_price } = req.body;
    const result = await pool.query(
      `UPDATE equipment SET image_url=$1, brand=$2, power=$3, category=$4, catalog_link=$5, stock=$6, unit=$7, import_price=$8, selling_price=$9 WHERE id=$10 RETURNING *`,
      [image_url, brand, power, category, catalog_link, stock, unit, import_price, selling_price, id]
    );
    res.json(result.rows[0]);
  } catch (err) { res.status(500).json({ error: err.message }); }
});

app.delete('/api/equipment/:id', async (req, res) => {
  try {
    await pool.query('DELETE FROM equipment WHERE id=$1', [req.params.id]);
    res.json({ success: true });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// 4. Customers
app.get('/api/customers', async (req, res) => {
  try {
    const result = await pool.query('SELECT * FROM customers ORDER BY id DESC');
    res.json(result.rows);
  } catch (err) { res.status(500).json({ error: err.message }); }
});

app.post('/api/customers', async (req, res) => {
  try {
    const { name, address, link, status } = req.body;
    const result = await pool.query(
      `INSERT INTO customers (name, address, link, status) VALUES ($1, $2, $3, $4) RETURNING *`,
      [name, address, link, status || 'Hoạt động']
    );
    res.json(result.rows[0]);
  } catch (err) { res.status(500).json({ error: err.message }); }
});

app.put('/api/customers/:id', async (req, res) => {
  try {
    const { id } = req.params;
    const { name, address, link, status } = req.body;
    const result = await pool.query(
      `UPDATE customers SET name=$1, address=$2, link=$3, status=$4 WHERE id=$5 RETURNING *`,
      [name, address, link, status, id]
    );
    res.json(result.rows[0]);
  } catch (err) { res.status(500).json({ error: err.message }); }
});

app.delete('/api/customers/:id', async (req, res) => {
  try {
    await pool.query('DELETE FROM customers WHERE id=$1', [req.params.id]);
    res.json({ success: true });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// 5. Services
app.get('/api/services', async (req, res) => {
  try {
    const result = await pool.query('SELECT * FROM services ORDER BY id DESC');
    res.json(result.rows);
  } catch (err) { res.status(500).json({ error: err.message }); }
});

app.post('/api/services', async (req, res) => {
  try {
    const { service_type, description, unit, price } = req.body;
    const result = await pool.query(
      `INSERT INTO services (service_type, description, unit, price) VALUES ($1, $2, $3, $4) RETURNING *`,
      [service_type, description, unit || 'Gói', price || 0]
    );
    res.json(result.rows[0]);
  } catch (err) { res.status(500).json({ error: err.message }); }
});

app.delete('/api/services/:id', async (req, res) => {
  try {
    await pool.query('DELETE FROM services WHERE id=$1', [req.params.id]);
    res.json({ success: true });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// 6. Sales
app.get('/api/sales', async (req, res) => {
  try {
    const result = await pool.query('SELECT * FROM sales ORDER BY id DESC');
    res.json(result.rows);
  } catch (err) { res.status(500).json({ error: err.message }); }
});

app.post('/api/sales', async (req, res) => {
  try {
    const { invoice_code, customer_name, phone, address, content, items, total_amount, total_import_cost, profit } = req.body;
    
    for (let item of items) {
      if (item.type === 'product') {
        await pool.query('UPDATE solar_products SET stock = stock - $1 WHERE id = $2', [item.quantity, item.id]);
      } else if (item.type === 'material') {
        await pool.query('UPDATE materials SET stock = stock - $1 WHERE id = $2', [item.quantity, item.id]);
      } else if (item.type === 'equipment') {
        await pool.query('UPDATE equipment SET stock = stock - $1 WHERE id = $2', [item.quantity, item.id]);
      }
    }

    const result = await pool.query(
      `INSERT INTO sales (invoice_code, customer_name, phone, address, content, items, total_amount, total_import_cost, profit) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) RETURNING *`,
      [invoice_code, customer_name, phone, address, content, JSON.stringify(items), total_amount, total_import_cost, profit]
    );
    res.json(result.rows[0]);
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// 7. Expenses
app.get('/api/expenses', async (req, res) => {
  try {
    const result = await pool.query('SELECT * FROM expenses ORDER BY id DESC');
    res.json(result.rows);
  } catch (err) { res.status(500).json({ error: err.message }); }
});

app.post('/api/expenses', async (req, res) => {
  try {
    const { customer_name, content, cost } = req.body;
    const result = await pool.query(
      `INSERT INTO expenses (customer_name, content, cost) VALUES ($1, $2, $3) RETURNING *`,
      [customer_name, content, cost || 0]
    );
    res.json(result.rows[0]);
  } catch (err) { res.status(500).json({ error: err.message }); }
});

app.delete('/api/expenses/:id', async (req, res) => {
  try {
    await pool.query('DELETE FROM expenses WHERE id=$1', [req.params.id]);
    res.json({ success: true });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// 8. Admins (Quản lý tài khoản quản trị)
app.get('/api/admins', async (req, res) => {
  try {
    const result = await pool.query('SELECT id, username, full_name, role, created_at FROM admins ORDER BY id DESC');
    res.json(result.rows);
  } catch (err) { res.status(500).json({ error: err.message }); }
});

app.post('/api/admins', async (req, res) => {
  try {
    const { username, password, full_name, role } = req.body;
    const result = await pool.query(
      `INSERT INTO admins (username, password, full_name, role) VALUES ($1, $2, $3, $4) RETURNING id, username, full_name, role`,
      [username, password || '123456', full_name, role || 'Quản trị viên']
    );
    res.json(result.rows[0]);
  } catch (err) { res.status(500).json({ error: err.message }); }
});

app.put('/api/admins/:id', async (req, res) => {
  try {
    const { id } = req.params;
    const { username, password, full_name, role } = req.body;
    let query = `UPDATE admins SET username=$1, full_name=$2, role=$3`;
    let params = [username, full_name, role, id];
    
    if (password && password.trim() !== '') {
      query = `UPDATE admins SET username=$1, full_name=$2, role=$3, password=$4 WHERE id=$5`;
      params = [username, full_name, role, password, id];
    } else {
      query += ` WHERE id=$4`;
    }

    await pool.query(query, params);
    res.json({ success: true });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

app.delete('/api/admins/:id', async (req, res) => {
  try {
    await pool.query('DELETE FROM admins WHERE id=$1', [req.params.id]);
    res.json({ success: true });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// 9. Export Reports
app.get('/api/export/inventory-report', async (req, res) => {
  try {
    const pRes = await pool.query('SELECT * FROM solar_products');
    const mRes = await pool.query('SELECT * FROM materials');
    const eRes = await pool.query('SELECT * FROM equipment');

    const wb = XLSX.utils.book_new();

    const pData = pRes.rows.map(r => ({ 'Mã': r.id, 'Thương hiệu': r.brand, 'Công suất': r.power, 'Chủng loại': r.category, 'Tồn kho': r.stock, 'ĐVT': r.unit, 'Giá nhập': r.import_price, 'Giá bán': r.selling_price }));
    const mData = mRes.rows.map(r => ({ 'Mã': r.id, 'Tên vật tư': r.name, 'Loại': r.category, 'Tồn kho': r.stock, 'ĐVT': r.unit, 'Giá nhập': r.import_price, 'Giá bán': r.selling_price }));
    const eData = eRes.rows.map(r => ({ 'Mã': r.id, 'Thương hiệu': r.brand, 'Công suất': r.power, 'Chủng loại': r.category, 'Tồn kho': r.stock, 'ĐVT': r.unit, 'Giá nhập': r.import_price, 'Giá bán': r.selling_price }));

    XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(pData), 'Pin NLMT');
    XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(mData), 'Vật tư');
    XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(eData), 'Thiết bị');

    const buffer = XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });
    res.setHeader('Content-Disposition', 'attachment; filename="BaoCaoTonKho.xlsx"');
    res.type('application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.send(buffer);
  } catch (err) { res.status(500).json({ error: err.message }); }
});

app.get('/api/export/revenue-report', async (req, res) => {
  try {
    const salesRes = await pool.query('SELECT * FROM sales');
    const expRes = await pool.query('SELECT * FROM expenses');

    let totalRev = 0, totalImp = 0, totalExp = 0;
    const sData = salesRes.rows.map(r => {
      totalRev += parseFloat(r.total_amount || 0);
      totalImp += parseFloat(r.total_import_cost || 0);
      return {
        'Mã Khách Hàng': 'KH-' + r.id,
        'Thời Gian Xuất': r.created_at,
        'Họ Tên Khách Hàng': r.customer_name,
        'Địa Chỉ': r.address,
        'Số Tiền (Doanh Thu)': r.total_amount,
        'Giá Vốn Nhập': r.total_import_cost,
        'Lợi Nhuận': r.profit
      };
    });

    const eData = expRes.rows.map(r => {
      totalExp += parseFloat(r.cost || 0);
      return {
        'Tên Khách Hàng / Nội Dung': r.customer_name,
        'Nội Dung Chi Phí': r.content,
        'Chi Phí': r.cost,
        'Thời Gian': r.created_at
      };
    });

    const summaryData = [{
      'Tổng Doanh Thu': totalRev,
      'Tổng Vốn Nhập': totalImp,
      'Tổng Chi Phí': totalExp,
      'Lợi Nhuận Thuần': totalRev - totalImp - totalExp
    }];

    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(summaryData), 'Tổng quan tài chính');
    XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(sData), 'Chi tiết phiếu xuất');
    XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(eData), 'Chi phí vận hành');

    const buffer = XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });
    res.setHeader('Content-Disposition', 'attachment; filename="BaoCaoDoanhThu_LoiNhuan.xlsx"');
    res.type('application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.send(buffer);
  } catch (err) { res.status(500).json({ error: err.message }); }
});

app.get('*', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

app.listen(port, () => {
  console.log(`Server is running on port ${port}`);
});
