'use strict';
/**
 * Integración con Gmail (RC-01..RC-13).
 *
 * - Conexión por OAuth de solo lectura (gmail.readonly); nunca se pide la contraseña.
 * - Se leen SOLO los correos de los remitentes que la persona autoriza (RC-02).
 * - Del correo se lee el comienzo para sacar valor, comercio, tarjeta y fecha; el cuerpo
 *   NO se guarda en la base de datos (RC-14).
 * - Cada movimiento detectado queda como PROPUESTO en la bandeja; nada afecta
 *   saldos hasta que se acepte, edite o descarte (RC-07).
 * - Evita duplicados entre correos y registros manuales (RC-10) y guarda el
 *   enlace al correo original para auditoría (RC-11).
 * - Lo que no se pueda interpretar queda "sin procesar" para registrarlo a mano (RC-12).
 */
const crypto = require('crypto');
const { db } = require('../db');
const { encrypt, decrypt } = require('../utils/crypto');
const { parseBankEmail } = require('./bankParsers');
const { todayISO, addDays } = require('../utils/dates');

const SCOPES = ['https://www.googleapis.com/auth/gmail.readonly'];
const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const REVOKE_URL = 'https://oauth2.googleapis.com/revoke';
const GMAIL_API = 'https://gmail.googleapis.com/gmail/v1/users/me';

function redirectUri(req) {
  const base = require('../utils/url').publicUrl(req);
  return `${base.replace(/\/$/, '')}/gmail/callback`;
}

function gmailStatus(userId) {
  const configured = Boolean(process.env.GOOGLE_CLIENT_ID && process.env.GOOGLE_CLIENT_SECRET);
  const accounts = userId ? db.prepare(`SELECT id, email, auto_minutes, last_sync_at, last_sync_error, created_at
    FROM gmail_connections WHERE user_id = ? ORDER BY id`).all(userId) : [];
  const first = accounts[0] || null;
  const last = accounts.map((a) => a.last_sync_at).filter(Boolean).sort().pop() || null;
  const errored = accounts.filter((a) => a.last_sync_error);
  return {
    configured,
    connected: accounts.length > 0,
    accounts,
    email: first ? first.email : '',
    autoMinutes: first ? Number(first.auto_minutes) : 0,
    lastSyncAt: last,
    lastSyncError: errored.map((a) => (accounts.length > 1 ? `${a.email}: ` : '') + a.last_sync_error).join(' · '),
    message: !configured
      ? 'Gmail no está conectado. Puedes registrar movimientos a mano o importarlos por CSV mientras tanto.'
      : accounts.length === 1
        ? `Gmail conectado como ${first.email}.`
        : accounts.length > 1
          ? `${accounts.length} cuentas de Gmail conectadas: ${accounts.map((a) => a.email).join(', ')}.`
          : 'Credenciales de Google listas. Conecta tu cuenta de Gmail para leer los avisos de tu banco.',
    scopes: SCOPES,
  };
}

// ---------- conexión (una persona puede conectar varias cuentas de Gmail) ----------
const decryptRow = (row) => (row ? { ...row, access_token: decrypt(row.access_token), refresh_token: decrypt(row.refresh_token) } : null);

function listConnections(userId) {
  return db.prepare('SELECT * FROM gmail_connections WHERE user_id = ? ORDER BY id').all(userId).map(decryptRow);
}

/** Una conexión concreta (por id) o la primera de la persona. */
function getConnection(userId, connectionId = null) {
  const row = connectionId
    ? db.prepare('SELECT * FROM gmail_connections WHERE user_id = ? AND id = ?').get(userId, connectionId)
    : db.prepare('SELECT * FROM gmail_connections WHERE user_id = ? ORDER BY id LIMIT 1').get(userId);
  return decryptRow(row);
}

/** Guarda (o actualiza) la cuenta por su correo. Devuelve { id, isNew }. */
function saveConnection(userId, data) {
  const email = String(data.email || '').toLowerCase();
  const existing = db.prepare('SELECT id FROM gmail_connections WHERE user_id = ? AND email = ?').get(userId, email);
  if (existing) {
    db.prepare('UPDATE gmail_connections SET access_token = ?, refresh_token = ?, token_expiry = ? WHERE id = ?')
      .run(encrypt(data.access_token || ''), encrypt(data.refresh_token || ''), Number(data.token_expiry) || 0, existing.id);
    return { id: existing.id, isNew: false };
  }
  // La cuenta nueva hereda la frecuencia de revisión que ya tenía la persona
  const first = db.prepare('SELECT auto_minutes FROM gmail_connections WHERE user_id = ? ORDER BY id LIMIT 1').get(userId);
  const info = db.prepare(`INSERT INTO gmail_connections (user_id, email, access_token, refresh_token, token_expiry, auto_minutes)
    VALUES (?, ?, ?, ?, ?, ?)`)
    .run(userId, email, encrypt(data.access_token || ''), encrypt(data.refresh_token || ''), Number(data.token_expiry) || 0, first ? first.auto_minutes : 30);
  return { id: info.lastInsertRowid, isNew: true };
}

function deleteConnection(userId, connectionId = null) {
  if (connectionId) db.prepare('DELETE FROM gmail_connections WHERE user_id = ? AND id = ?').run(userId, connectionId);
  else db.prepare('DELETE FROM gmail_connections WHERE user_id = ?').run(userId);
}

/** URL de autorización de Google (RC-01). */
function authUrl(req, state) {
  const params = new URLSearchParams({
    client_id: process.env.GOOGLE_CLIENT_ID || '',
    redirect_uri: redirectUri(req),
    response_type: 'code',
    scope: SCOPES.join(' '),
    access_type: 'offline',
    prompt: 'consent select_account', // deja elegir otra cuenta de Google
    state: state || '',
  });
  return `https://accounts.google.com/o/oauth2/v2/auth?${params.toString()}`;
}

/** Intercambia el código de autorización por tokens. */
async function exchangeCode(req, code) {
  const res = await fetch(TOKEN_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      code,
      client_id: process.env.GOOGLE_CLIENT_ID || '',
      client_secret: process.env.GOOGLE_CLIENT_SECRET || '',
      redirect_uri: redirectUri(req),
      grant_type: 'authorization_code',
    }),
  });
  if (!res.ok) throw new Error(`Google rechazó la autorización (${res.status})`);
  const data = await res.json();

  // Correo de la cuenta conectada (perfil básico)
  let email = '';
  try {
    const profile = await fetch(`${GMAIL_API}/profile`, { headers: { Authorization: `Bearer ${data.access_token}` } });
    if (profile.ok) email = (await profile.json()).emailAddress || '';
  } catch (e) { /* opcional */ }

  return {
    email,
    access_token: data.access_token,
    refresh_token: data.refresh_token || '',
    token_expiry: Date.now() + (Number(data.expires_in || 3600) * 1000),
  };
}

/** Token vigente, refrescando si venció (RN-03: revocable en cualquier momento). */
async function getAccessToken(userId, connectionId = null) {
  const conn = getConnection(userId, connectionId);
  if (!conn) throw new Error('Gmail no está conectado.');
  if (conn.token_expiry - 60000 > Date.now() && conn.access_token) return conn.access_token;
  if (!conn.refresh_token) throw new Error('La sesión de Gmail venció. Vuelve a conectar.');
  const res = await fetch(TOKEN_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      client_id: process.env.GOOGLE_CLIENT_ID || '',
      client_secret: process.env.GOOGLE_CLIENT_SECRET || '',
      refresh_token: conn.refresh_token,
      grant_type: 'refresh_token',
    }),
  });
  if (!res.ok) throw new Error(`No se pudo renovar el acceso a ${conn.email || 'Gmail'}. Vuelve a conectar esa cuenta.`);
  const data = await res.json();
  db.prepare('UPDATE gmail_connections SET access_token = ?, refresh_token = ?, token_expiry = ? WHERE id = ?')
    .run(encrypt(data.access_token || ''), encrypt(conn.refresh_token || data.refresh_token || ''), Date.now() + (Number(data.expires_in || 3600) * 1000), conn.id);
  return data.access_token;
}

/** Revoca el acceso en Google y borra las credenciales locales (RC-15). */
async function revoke(userId, connectionId = null) {
  const conns = connectionId ? [getConnection(userId, connectionId)].filter(Boolean) : listConnections(userId);
  for (const conn of conns) {
    if (!conn.access_token) continue;
    try {
      await fetch(REVOKE_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ token: conn.access_token }),
      });
    } catch (e) { /* mejor esfuerzo */ }
  }
  deleteConnection(userId, connectionId);
}

// ---------- correos ignorados ----------
const normText = (v) => String(v || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/\s+/g, ' ').trim();
function listIgnores(userId) {
  return db.prepare('SELECT * FROM email_ignores WHERE user_id = ? ORDER BY id DESC').all(userId);
}

// ---------- lectura de correos ----------
/** Lista remitentes autorizados por la persona (RC-02). */
function listSenders(userId) {
  return db.prepare(`SELECT es.*, b.name AS bank_name FROM email_senders es
    LEFT JOIN banks b ON b.id = es.bank_id
    WHERE es.user_id = ? AND es.active = 1 ORDER BY es.id DESC`).all(userId);
}

async function fetchBankEmails(userId, { days = 30, max = 50, connectionId = null } = {}) {
  const senders = listSenders(userId).map((s) => s.sender);
  if (!senders.length) return { messages: [], senders: [] };
  const token = await getAccessToken(userId, connectionId);
  const query = `from:(${senders.join(' OR ')}) newer_than:${days}d`;
  const listRes = await fetch(`${GMAIL_API}/messages?q=${encodeURIComponent(query)}&maxResults=${max}`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  if (!listRes.ok) throw new Error(`No se pudo leer el buzón (${listRes.status}).`);
  const list = await listRes.json();

  const messages = [];
  for (const item of (list.messages || [])) {
    // Se lee el correo para sacar valor, comercio, cuenta y fecha; el cuerpo NO se guarda (RC-14)
    const msgRes = await fetch(`${GMAIL_API}/messages/${item.id}?format=full`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    if (!msgRes.ok) continue;
    const msg = await msgRes.json();
    const headers = Object.fromEntries((msg.payload?.headers || []).map((h) => [h.name.toLowerCase(), h.value]));
    messages.push({
      id: msg.id,
      from: headers.from || '',
      subject: headers.subject || '',
      date: headers.date || '',
      snippet: msg.snippet || '',
      body: bodyText(msg.payload).slice(0, 4000),
    });
  }
  return { messages, senders };
}

// ---------- ver un correo dentro de la app ----------
/** Id del mensaje a partir del enlace guardado (…/#inbox/18c9… o …/#all/18c9…). */
function messageIdFromLink(link) {
  const m = /#[a-z]+\/([0-9a-f]{10,})\s*$/i.exec(String(link || ''));
  return m ? m[1] : null;
}

/** Enlace que abre ESE correo en Gmail, en la cuenta correcta aunque tengas varias abiertas. */
function webLink(userId, messageId, email = null) {
  if (!email) {
    const viaProcessed = db.prepare(`SELECT g.email FROM processed_emails p JOIN gmail_connections g ON g.id = p.connection_id
      WHERE p.user_id = ? AND p.message_id = ?`).get(userId, messageId);
    const conn = viaProcessed || db.prepare('SELECT email FROM gmail_connections WHERE user_id = ? ORDER BY id LIMIT 1').get(userId);
    email = conn && conn.email;
  }
  const who = email ? encodeURIComponent(email) : '0';
  return `https://mail.google.com/mail/u/${who}/#all/${messageId}`;
}

/** Texto legible del correo (texto plano o HTML sin etiquetas), solo para interpretarlo. */
function bodyText(payload) {
  let html = '', text = '';
  (function walk(part) {
    if (!part) return;
    const type = String(part.mimeType || '').toLowerCase();
    if (!part.filename && type === 'text/plain' && !text) text = decodePart(part);
    else if (!part.filename && type === 'text/html' && !html) html = decodePart(part);
    (part.parts || []).forEach(walk);
  })(payload);
  const plain = text.replace(/\s+/g, ' ').trim();
  const fromHtml = htmlToText(html);
  // Algunos remitentes mandan un texto plano incompleto ("ver en el navegador"): se usa la versión más completa
  return fromHtml.length > plain.length * 1.3 ? fromHtml : (plain || fromHtml);
}

function htmlToText(html) {
  return String(html || '')
    .replace(/<(script|style|head|title)[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<br\s*\/?>|<\/(p|div|tr|td|th|li|h\d|table)>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ').replace(/&amp;/gi, '&').replace(/&lt;/gi, '<').replace(/&gt;/gi, '>').replace(/&quot;/gi, '"').replace(/&#39;|&apos;/gi, "'")
    .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n)))
    .replace(/&([a-z])acute;/gi, (_, c) => c + '\u0301').replace(/&ntilde;/gi, 'ñ').replace(/&iexcl;/gi, '¡')
    .normalize('NFC').replace(/\s+/g, ' ').trim();
}

function decodePart(part) {
  if (!part || !part.body || !part.body.data) return '';
  const buf = Buffer.from(part.body.data, 'base64url');
  const ct = (part.headers || []).find((h) => h.name.toLowerCase() === 'content-type');
  const charset = (/charset="?([\w-]+)/i.exec(ct ? ct.value : '') || [])[1] || 'utf-8';
  try { return new TextDecoder(charset.toLowerCase()).decode(buf); } catch { return buf.toString('utf8'); }
}

/**
 * Trae un correo completo para mostrarlo en la app. No se guarda: se consulta a Gmail
 * cada vez que la persona lo abre (RC-14: el cuerpo nunca queda en la base de datos).
 */
async function getMessage(userId, messageId) {
  // Se busca en la cuenta de la que vino el correo; si no se sabe, se prueba en cada cuenta conectada
  const known = db.prepare('SELECT connection_id FROM processed_emails WHERE user_id = ? AND message_id = ?').get(userId, messageId);
  const conns = listConnections(userId).sort((a, b) => (b.id === (known && known.connection_id)) - (a.id === (known && known.connection_id)));
  if (!conns.length) throw new Error('Conecta Gmail para ver el correo dentro de la app.');
  let msg = null, lastStatus = 0, conn = null;
  for (const c of conns) {
    const token = await getAccessToken(userId, c.id);
    const r = await fetch(`${GMAIL_API}/messages/${encodeURIComponent(messageId)}?format=full`, { headers: { Authorization: `Bearer ${token}` } });
    if (r.ok) { msg = await r.json(); conn = c; break; }
    lastStatus = r.status;
  }
  if (!msg) throw new Error(lastStatus === 404 ? 'Ese correo ya no existe en tu Gmail (quizás lo borraste).' : `No se pudo abrir el correo (${lastStatus}).`);
  const headers = Object.fromEntries((msg.payload?.headers || []).map((h) => [h.name.toLowerCase(), h.value]));
  let html = '', text = '';
  const attachments = [];
  (function walk(part) {
    if (!part) return;
    const type = String(part.mimeType || '').toLowerCase();
    if (part.filename) attachments.push(part.filename);
    else if (type === 'text/html' && !html) html = decodePart(part);
    else if (type === 'text/plain' && !text) text = decodePart(part);
    (part.parts || []).forEach(walk);
  })(msg.payload);
  return {
    account: conn.email,
    id: msg.id, from: headers.from || '', to: headers.to || '', subject: headers.subject || '(sin asunto)',
    date: headers.date || '', html, text: text || msg.snippet || '', attachments,
  };
}

/** Deja el HTML del correo listo para un iframe aislado: sin scripts, sin formularios y, si se pide, sin imágenes externas. */
function safeEmailHtml(mail, { images = false } = {}) {
  let body = mail.html;
  if (!body) {
    const esc = (v) => String(v).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
    body = `<pre style="white-space:pre-wrap;font:15px/1.5 system-ui,sans-serif;margin:0">${esc(mail.text)}</pre>`;
  }
  body = body
    .replace(/<script[\s\S]*?<\/script>/gi, '')
    .replace(/<(iframe|object|embed|form|meta|base|link)\b[^>]*>/gi, '')
    .replace(/<\/(iframe|object|embed|form)>/gi, '')
    .replace(/\son\w+\s*=\s*("[^"]*"|'[^']*'|[^\s>]+)/gi, '')
    .replace(/(href|src)\s*=\s*(["'])\s*javascript:[^"']*\2/gi, '$1="#"');
  const img = images ? 'https: data: cid:' : 'data:';
  return `<!DOCTYPE html><html><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src ${img}; style-src 'unsafe-inline' https:; font-src https: data:">
<base target="_blank"><style>html,body{margin:0;padding:12px;background:#fff;color:#14231c;font-family:system-ui,sans-serif;overflow-wrap:anywhere}img{max-width:100%;height:auto}table{max-width:100%!important}</style>
</head><body>${body}</body></html>`;
}

/**
 * Busca la cuenta o tarjeta del correo: primero por los últimos 4 dígitos (RC-21),
 * luego por el banco asociado al remitente (RC-06). También ubica el efectivo para los retiros.
 */
function matchAccount(userId, parsed, from) {
  const out = {};
  if (parsed.last4) {
    out.card = db.prepare(`SELECT * FROM credit_cards WHERE user_id = ? AND last4 = ? AND archived = 0`).get(userId, parsed.last4) || null;
    // Versión virtual / adicional registrada como otro número de una tarjeta
    const alias = !out.card ? require('./cardNumbers').findByLast4(userId, parsed.last4) : null;
    if (alias && alias.type === 'credito') out.card = db.prepare('SELECT * FROM credit_cards WHERE user_id = ? AND id = ? AND archived = 0').get(userId, alias.card_id) || null;
    if (out.card && alias) out.alias = alias;
    if (!out.card) {
      // Tarjeta débito: la compra sale de la cuenta a la que está asociada
      out.debit = db.prepare(`SELECT d.* FROM debit_cards d JOIN containers c ON c.id = d.container_id
        WHERE d.user_id = ? AND d.last4 = ? AND d.archived = 0 AND c.archived = 0`).get(userId, parsed.last4) || null;
      if (!out.debit && alias && alias.type === 'debito') {
        out.debit = db.prepare(`SELECT d.* FROM debit_cards d JOIN containers c ON c.id = d.container_id
          WHERE d.user_id = ? AND d.id = ? AND d.archived = 0 AND c.archived = 0`).get(userId, alias.card_id) || null;
        if (out.debit) out.alias = alias;
      }
      if (out.debit) out.container = db.prepare('SELECT * FROM containers WHERE id = ?').get(out.debit.container_id) || null;
    }
    if (!out.card && !out.container) out.container = db.prepare(`SELECT * FROM containers WHERE user_id = ? AND last4 = ? AND archived = 0`).get(userId, parsed.last4) || null;
    out.byLast4 = Boolean(out.card || out.container);
  }
  // Compra con tarjeta de crédito que aún no está registrada: no se descuenta de ninguna cuenta
  if (!out.card && !out.container && !parsed.creditCard) {
    const sender = db.prepare(`SELECT * FROM email_senders WHERE user_id = ? AND active = 1 AND bank_id IS NOT NULL AND instr(lower(?), lower(replace(sender, '@', ''))) > 0`)
      .get(userId, String(from || '').replace(/@/g, '')) || null;
    if (sender) out.container = db.prepare(`SELECT * FROM containers WHERE user_id = ? AND bank_id = ? AND kind = 'cuenta' AND archived = 0`).get(userId, sender.bank_id) || null;
  }
  out.cash = db.prepare(`SELECT c.* FROM containers c JOIN banks b ON b.id = c.bank_id
    WHERE c.user_id = ? AND b.kind = 'efectivo' AND c.archived = 0 ORDER BY c.kind DESC, c.id LIMIT 1`).get(userId) || null;
  return out;
}

/**
 * Sincroniza el buzón: convierte correos en movimientos propuestos (RC-07).
 * Aplica reglas aprendidas (RC-09) y evita duplicados (RC-10).
 */
async function syncUser(userId, opts = {}) {
  // Todas las cuentas conectadas (o solo una, si se pide)
  const conns = opts.connectionId ? [getConnection(userId, opts.connectionId)].filter(Boolean) : listConnections(userId);
  const total = { leidos: 0, propuestos: 0, duplicados: 0, sinProcesar: 0, ignorados: 0, errores: [] };
  for (const conn of conns) {
    try {
      const r = await syncConnection(userId, conn, opts);
      for (const k of ['leidos', 'propuestos', 'duplicados', 'sinProcesar', 'ignorados']) total[k] += r[k] || 0;
    } catch (e) {
      total.errores.push(`${conn.email}: ${e.message}`);
      if (conns.length === 1) throw e;
    }
  }
  return total;
}

async function syncConnection(userId, conn, opts = {}) {
  const { messages, senders } = await fetchBankEmails(userId, { ...opts, connectionId: conn.id });
  const result = { leidos: messages.length, propuestos: 0, duplicados: 0, sinProcesar: 0, ignorados: 0 };
  const ignores = listIgnores(userId).map((i) => normText(i.pattern));
  const skip = (id) => db.prepare('INSERT OR IGNORE INTO processed_emails (user_id, message_id, proposed_id, connection_id) VALUES (?, ?, NULL, ?)').run(userId, id, conn.id);

  for (const msg of messages) {
    // Duplicado por mensaje ya procesado (RC-10)
    const seen = db.prepare('SELECT id FROM processed_emails WHERE user_id = ? AND message_id = ?').get(userId, msg.id);
    if (seen) { result.duplicados++; continue; }

    // Correos que la persona pidió ignorar (ej. "factura programada")
    const head = normText(`${msg.subject || ''} ${String(msg.body || msg.snippet || '').slice(0, 900)}`);
    if (ignores.some((pat) => pat && head.includes(pat))) { skip(msg.id); result.ignorados++; continue; }

    const parsed = parseBankEmail(msg, senders);
    const emailLink = webLink(userId, msg.id, conn.email);

    // Ya registrado como gasto fijo (pagado a mano o con cobro automático): mismo valor, ±3 días
    if (parsed && parsed.kind === 'gasto' && parsed.date) {
      const fixedDup = db.prepare(`SELECT id FROM transactions WHERE user_id = ? AND kind = 'gasto' AND expense_type = 'fijo' AND amount = ?
        AND date BETWEEN date(?, '-3 days') AND date(?, '+3 days')`).get(userId, parsed.amount, parsed.date, parsed.date);
      if (fixedDup) { skip(msg.id); result.duplicados++; continue; }
    }

    // Duplicado contra movimientos manuales (mismo día, valor y descripción)
    if (parsed && parsed.date) {
      const dup = db.prepare(`SELECT id FROM transactions WHERE user_id = ? AND date = ? AND amount = ?
        AND (description = ? OR email_link = ?)`).get(userId, parsed.date, parsed.amount, parsed.description, emailLink);
      if (dup) {
        db.prepare('INSERT OR IGNORE INTO processed_emails (user_id, message_id, proposed_id, connection_id) VALUES (?, ?, NULL, ?)').run(userId, msg.id, conn.id);
        result.duplicados++;
        continue;
      }
    }

    // Reglas aprendidas: "este comercio va a esta categoría y cuenta" (RC-09)
    let rule = null;
    if (parsed) {
      rule = db.prepare(`SELECT * FROM email_rules WHERE user_id = ? AND ? LIKE '%' || merchant_pattern || '%'`).get(userId, parsed.description) || null;
    }
    const m = parsed ? matchAccount(userId, parsed, msg.from) : {};
    let kind = parsed ? parsed.kind : 'gasto';
    let fromId = (rule && rule.container_from_id) || null;
    let toId = (rule && rule.container_to_id) || null;
    let cardId = null;
    // RC-06 / RC-21: los últimos 4 dígitos (o el banco del remitente) dicen de qué cuenta o tarjeta es
    if (m.card) { cardId = m.card.id; fromId = null; }
    else if (m.container) { if (kind === 'ingreso') toId = m.container.id; else fromId = m.container.id; }
    // Retiro en cajero: es un movimiento de la cuenta al efectivo, no un gasto
    if (parsed && parsed.cash && m.cash && !cardId) { kind = 'transferencia'; toId = m.cash.id; }
    // Transferencia a otra cuenta TUYA (por sus últimos 4): es un movimiento entre cuentas, no un gasto
    let ownDest = null;
    if (parsed && parsed.toLast4 && !cardId) {
      ownDest = db.prepare('SELECT * FROM containers WHERE user_id = ? AND last4 = ? AND archived = 0').get(userId, parsed.toLast4) || null;
      if (ownDest && ownDest.id !== fromId) { kind = 'transferencia'; toId = ownDest.id; } else ownDest = null;
    }
    if (kind === 'ingreso') fromId = null;
    if (kind === 'gasto') toId = null;

    const notes = [];
    if (parsed && parsed.time) notes.push(`Hora: ${parsed.time}`);
    if (parsed && parsed.creditCard && !m.card) notes.push(`Compra con tarjeta de crédito *${parsed.last4 || '----'}: créala en Tarjetas con esos 4 dígitos para que estas compras sumen a su deuda.`);
    else if (parsed && parsed.last4) notes.push(m.card && m.alias ? `Tarjeta ${m.card.name} (${m.alias.label.toLowerCase()} *${parsed.last4})` : m.debit ? `Tarjeta débito *${parsed.last4} (${m.debit.name}${m.alias ? ', ' + m.alias.label.toLowerCase() : ''})` : `Cuenta *${parsed.last4}${m.byLast4 ? '' : ' (no la reconocí: agrégale los 4 dígitos a tu cuenta o tarjeta)'}`);
    if (parsed && parsed.noCategory && !(rule && rule.category_id)) notes.push('Pago por QR sin comercio: elige la categoría.');
    if (ownDest) notes.push(`Va a tu cuenta ${ownDest.name} (*${parsed.toLast4}): se registra como movimiento entre cuentas, no como gasto.`);

    const status = parsed ? 'propuesto' : 'sin_procesar';
    const info = db.prepare(`INSERT INTO proposed_movements
      (user_id, status, kind, amount, date, description, category_id, income_source_id, container_from_id, container_to_id, card_id,
       email_sender, email_subject, email_date, email_link, reason, hint)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(userId, status, kind,
        parsed ? parsed.amount : 0,
        (parsed && parsed.date) || todayISO(),
        parsed ? parsed.description : (msg.subject || 'Correo sin interpretar'),
        rule ? rule.category_id : null,
        rule ? rule.income_source_id : null,
        fromId, toId, cardId,
        msg.from, msg.subject, msg.date, emailLink,
        parsed ? notes.join(' · ') : 'No se pudo interpretar este correo: regístralo a mano.',
        parsed ? (parsed.hint || '') : '');

    db.prepare('INSERT OR IGNORE INTO processed_emails (user_id, message_id, proposed_id, connection_id) VALUES (?, ?, ?, ?)').run(userId, msg.id, info.lastInsertRowid, conn.id);
    if (parsed) result.propuestos++; else result.sinProcesar++;
  }
  return result;
}

module.exports = {
  gmailStatus, authUrl, exchangeCode, getAccessToken, revoke, syncUser,
  getConnection, listConnections, saveConnection, deleteConnection, listSenders, listIgnores, normText, SCOPES, redirectUri, matchAccount,
  messageIdFromLink, webLink, getMessage, safeEmailHtml, htmlToText, bodyText,
};
