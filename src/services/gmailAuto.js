'use strict';
/**
 * Revisión automática de Gmail (RC-13): cada pocos minutos busca a quién le toca revisar
 * según la frecuencia que eligió, trae los correos nuevos del banco a la Bandeja y avisa
 * con una notificación al celular cuando hay movimientos por revisar.
 */
const { db } = require('../db');
const { tzStore } = require('../utils/dates');

const TICK_MS = 5 * 60 * 1000;          // cada 5 minutos se mira a quién le toca
const OPTIONS = [0, 15, 30, 60, 180];   // minutos; 0 = solo manual
let running = false;

const configured = () => Boolean(process.env.GOOGLE_CLIENT_ID && process.env.GOOGLE_CLIENT_SECRET);

/** Guarda cómo le fue a una revisión (manual o automática). */
function recordSync(userId, error = '', connectionId = null) {
  db.prepare(`UPDATE gmail_connections SET last_sync_at = datetime('now'), last_sync_error = ? WHERE user_id = ? ${connectionId ? 'AND id = ?' : ''}`)
    .run(String(error || '').slice(0, 300), userId, ...(connectionId ? [connectionId] : []));
}

/** Revisa el correo de una persona. La primera vez mira 30 días; después solo los últimos 3 (los repetidos se ignoran). */
async function syncOne(conn) {
  const gmail = require('./gmail');
  const user = db.prepare('SELECT * FROM users WHERE id = ?').get(conn.user_id);
  if (!user) return null;
  return tzStore.run(user.timezone || 'America/Bogota', async () => {
    try {
      const r = await gmail.syncUser(user.id, { days: conn.last_sync_at ? 3 : 30, connectionId: conn.id });
      recordSync(user.id, '', conn.id);
      if (r.propuestos + r.sinProcesar > 0) {
        const n = r.propuestos + r.sinProcesar;
        require('./audit').log(user.id, 'gmail', null, 'revisión automática', `${r.leidos} leídos, ${r.propuestos} propuestos, ${r.sinProcesar} sin procesar`);
        if (user.notify_push) {
          await require('./push').sendToUser(user.id, {
            title: 'EriJuli · Bandeja',
            body: n === 1 ? 'Llegó 1 movimiento nuevo de tu banco para revisar.' : `Llegaron ${n} movimientos nuevos de tu banco para revisar.`,
            url: '/bandeja',
          }).catch(() => 0);
        }
      }
      return r;
    } catch (e) {
      recordSync(user.id, e.message, conn.id);
      return null;
    }
  });
}

/** Una vuelta: revisa a quienes ya les toca según su frecuencia. */
async function runCycle() {
  if (running || !configured()) return;
  running = true;
  try {
    const due = db.prepare(`SELECT * FROM gmail_connections WHERE auto_minutes > 0
      AND EXISTS (SELECT 1 FROM email_senders s WHERE s.user_id = gmail_connections.user_id AND s.active = 1)
      AND (last_sync_at IS NULL OR last_sync_at <= datetime('now', '-' || auto_minutes || ' minutes', '+1 minute'))`).all();
    for (const conn of due) await syncOne(conn);
  } finally {
    running = false;
  }
}

function scheduleGmailSync() {
  if (process.env.GMAIL_AUTO_DISABLED === 'true') return;
  setTimeout(() => runCycle().catch((e) => console.error('Gmail automático:', e.message)), 90 * 1000).unref();
  setInterval(() => runCycle().catch((e) => console.error('Gmail automático:', e.message)), TICK_MS).unref();
}

module.exports = { scheduleGmailSync, runCycle, syncOne, recordSync, OPTIONS };
