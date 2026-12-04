'use strict';
/**
 * Gastos fijos: registrar un pago (desde una cuenta o con tarjeta de crédito) y
 * cobros automáticos: el día que vence, la app registra sola el pago de los gastos
 * fijos marcados como "cobro automático" (débito automático o cargo a la tarjeta).
 */
const { db } = require('../db');
const { tzStore, todayISO } = require('../utils/dates');
const { ensurePeriod } = require('./periods');
const { formatMoney } = require('../utils/money');

/** Crea el movimiento del pago y deja el gasto fijo como pagado. Con tarjeta: compra en la tarjeta (no saca de cuentas). */
function payInstance(user, inst, { container_id = null, card_id = null, debit_card_id = null, date, notes = '', origin = 'manual' }) {
  const fe = db.prepare('SELECT * FROM fixed_expenses WHERE id = ?').get(inst.fixed_expense_id) || {};
  const period = ensurePeriod(user, date);
  return db.tx(() => {
    const info = db.prepare(`INSERT INTO transactions (user_id, kind, amount, date, description, category_id, container_from_id, card_id, debit_card_id,
      expense_type, fixed_instance_id, period_id, origin, notes)
      VALUES (?, 'gasto', ?, ?, ?, ?, ?, ?, ?, 'fijo', ?, ?, ?, ?)`)
      .run(user.id, inst.amount, date, inst.description, fe.category_id || null, card_id ? null : container_id, card_id || null, card_id ? null : (debit_card_id || null),
        inst.id, period.id, origin, notes);
    db.prepare(`UPDATE fixed_instances SET status = 'pagado', paid_date = ?, transaction_id = ? WHERE id = ?`).run(date, info.lastInsertRowid, inst.id);
    return info.lastInsertRowid;
  });
}

/** Registra los cobros automáticos que ya vencieron para una persona. Devuelve los que registró. */
function runForUser(user) {
  return tzStore.run(user.timezone || 'America/Bogota', () => {
    const today = todayISO();
    ensurePeriod(user); // asegura los pendientes del periodo actual
    const due = db.prepare(`
      SELECT fi.*, fe.card_id, fe.container_id, fe.debit_card_id
      FROM fixed_instances fi
      JOIN fixed_expenses fe ON fe.id = fi.fixed_expense_id
      LEFT JOIN credit_cards k ON k.id = fe.card_id
      LEFT JOIN containers c ON c.id = fe.container_id
      WHERE fi.user_id = ? AND fi.status = 'pendiente' AND fi.auto_skip = 0
        AND fe.auto_pay = 1 AND fe.active = 1
        AND fi.due_date <= ? AND fi.due_date >= COALESCE(fe.auto_since, '9999-12-31')
        AND ((fe.card_id IS NOT NULL AND k.archived = 0) OR (fe.card_id IS NULL AND c.id IS NOT NULL AND c.archived = 0))
      ORDER BY fi.due_date`).all(user.id, today);
    const done = [];
    for (const inst of due) {
      const id = payInstance(user, inst, { container_id: inst.container_id, card_id: inst.card_id, debit_card_id: inst.debit_card_id, date: inst.due_date, notes: 'Cobro automático', origin: 'automatico' });
      require('./audit').log(user.id, 'fixed_instance', inst.id, 'cobro automático', `${inst.description} · ${formatMoney(inst.amount, user.currency)}`);
      done.push({ ...inst, transaction_id: id });
    }
    return done;
  });
}

/** Avisa al celular lo que se registró solo. */
async function notify(user, done) {
  if (!done.length || !user.notify_push) return;
  const body = done.length === 1
    ? `Se registró el cobro automático de ${done[0].description} (${formatMoney(done[0].amount, user.currency)}).`
    : `Se registraron ${done.length} cobros automáticos: ${done.map((d) => d.description).join(', ')}.`;
  await require('./push').sendToUser(user.id, { title: 'EriJuli · Gastos fijos', body, url: '/gastos-fijos' }).catch(() => 0);
}

async function runAll() {
  const users = db.prepare(`SELECT DISTINCT u.* FROM users u JOIN fixed_expenses fe ON fe.user_id = u.id WHERE fe.auto_pay = 1 AND fe.active = 1`).all();
  for (const u of users) {
    try { await notify(u, runForUser(u)); } catch (e) { console.error('Cobros automáticos:', e.message); }
  }
}

function scheduleAutoPay() {
  if (process.env.AUTOPAY_DISABLED === 'true') return;
  setTimeout(() => runAll().catch(() => {}), 45 * 1000).unref();
  setInterval(() => runAll().catch(() => {}), 60 * 60 * 1000).unref();
}

module.exports = { payInstance, runForUser, runAll, scheduleAutoPay };
