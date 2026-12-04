'use strict';
const express = require('express');
const { db } = require('../db');
const { setFlash } = require('../middleware');
const { parseAmount, formatMoney } = require('../utils/money');
const { todayISO, formatDate } = require('../utils/dates');
const { ensurePeriod, listPeriods, periodById, periodPendingFixed, generateFixedInstances } = require('../services/periods');
const { log } = require('../services/audit');
const { listDebitCards, resolveDebit } = require('../services/debitCards');

const router = express.Router();

/** "Salen de": una cuenta/bolsillo (id) o una tarjeta de crédito ("tarjeta:ID"). Solo las de esta persona. */
function readSource(userId, value) {
  const v = String(value || '');
  if (v.startsWith('tarjeta:')) {
    const card = db.prepare('SELECT id FROM credit_cards WHERE user_id = ? AND id = ? AND archived = 0').get(userId, v.slice(8));
    return { container_id: null, card_id: card ? card.id : null, debit_card_id: null };
  }
  if (v.startsWith('debito:')) {
    // Tarjeta débito: sale de la cuenta asociada
    const r = resolveDebit(userId, v);
    return r && !r.error ? { container_id: r.container.id, card_id: null, debit_card_id: r.debit.id } : { container_id: null, card_id: null, debit_card_id: null };
  }
  const c = v ? db.prepare('SELECT id FROM containers WHERE user_id = ? AND id = ?').get(userId, v) : null;
  return { container_id: c ? c.id : null, card_id: null, debit_card_id: null };
}
const sourceValue = (f) => (f.card_id ? 'tarjeta:' + f.card_id : f.debit_card_id ? 'debito:' + f.debit_card_id : f.container_id);

router.get('/gastos-fijos', (req, res) => {
  const user = req.user;
  const period = ensurePeriod(user);
  const selected = req.query.periodo ? periodById(user, Number(req.query.periodo)) || period : period;

  const instances = db.prepare(`
    SELECT fi.*, c.name AS category_name, ct.name AS container_name, fe.container_id, fe.card_id, fe.debit_card_id, fe.auto_pay, k.name AS card_name, dc.name AS debit_name, dc.last4 AS debit_last4,
      t.card_id AS paid_card_id
    FROM fixed_instances fi
    LEFT JOIN fixed_expenses fe ON fe.id = fi.fixed_expense_id
    LEFT JOIN categories c ON c.id = fe.category_id
    LEFT JOIN containers ct ON ct.id = fe.container_id
    LEFT JOIN credit_cards k ON k.id = fe.card_id
    LEFT JOIN debit_cards dc ON dc.id = fe.debit_card_id
    LEFT JOIN transactions t ON t.id = fi.transaction_id
    WHERE fi.user_id = ? AND fi.period_id = ? ORDER BY fi.status, fi.due_date
  `).all(user.id, selected.id);

  const templates = db.prepare(`
    SELECT fe.*, c.name AS category_name, ct.name AS container_name, k.name AS card_name, dc.name AS debit_name, dc.last4 AS debit_last4
    FROM fixed_expenses fe
    LEFT JOIN debit_cards dc ON dc.id = fe.debit_card_id
    LEFT JOIN categories c ON c.id = fe.category_id
    LEFT JOIN containers ct ON ct.id = fe.container_id
    LEFT JOIN credit_cards k ON k.id = fe.card_id
    WHERE fe.user_id = ? ORDER BY fe.active DESC, fe.due_day
  `).all(user.id);

  const pending = periodPendingFixed(selected.id);
  const paid = db.prepare(`SELECT COALESCE(SUM(amount),0) AS total FROM fixed_instances WHERE period_id = ? AND status = 'pagado'`).get(selected.id).total;

  res.render('expenses/fixed', {
    title: 'Gastos fijos', period, selected, instances, templates, pending, paid,
    periods: listPeriods(user, 12),
    categories: db.prepare(`SELECT * FROM categories WHERE user_id = ? AND kind = 'gasto' AND archived = 0 ORDER BY name`).all(user.id),
    containers: db.prepare(`SELECT c.*, b.name AS bank_name FROM containers c JOIN banks b ON b.id = c.bank_id
      WHERE c.user_id = ? AND c.archived = 0 ORDER BY b.name, c.name`).all(user.id),
    cards: db.prepare('SELECT * FROM credit_cards WHERE user_id = ? AND archived = 0 ORDER BY name').all(user.id),
    debitCards: listDebitCards(user.id),
    formatMoney,
  });
});

router.post('/gastos-fijos', (req, res) => {
  const description = String(req.body.description || '').trim();
  const amount = parseAmount(req.body.amount);
  if (!description || amount <= 0) { setFlash(req, 'error', 'Necesitas descripción y un valor mayor que cero.'); return res.redirect('/gastos-fijos'); }
  const src = readSource(req.user.id, req.body.container_id);
  const autoPay = req.body.auto_pay && (src.card_id || src.container_id) ? 1 : 0;
  if (req.body.auto_pay && !autoPay) { setFlash(req, 'error', 'Para el cobro automático elige de qué cuenta o tarjeta sale.'); return res.redirect('/gastos-fijos'); }
  const info = db.prepare(`INSERT INTO fixed_expenses (user_id, description, amount, category_id, container_id, card_id, debit_card_id, auto_pay, auto_since, due_day, frequency, payment_method)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(req.user.id, description, amount, req.body.category_id || null, src.container_id, src.card_id, src.debit_card_id, autoPay, autoPay ? todayISO() : null,
      Math.min(Math.max(1, Number(req.body.due_day) || 1), 31), req.body.frequency === 'quincenal' ? 'quincenal' : 'mensual',
      String(req.body.payment_method || '').trim());
  log(req.user.id, 'fixed_expense', info.lastInsertRowid, 'crear', `${description} · ${formatMoney(amount, req.user.currency)}`);
  const period = ensurePeriod(req.user);
  generateFixedInstances(req.user, period);
  const doneNow = autoPay ? require('../services/fixedAuto').runForUser(req.user) : [];
  setFlash(req, 'success', autoPay
    ? `Gasto fijo "${description}" creado con cobro automático: se registrará solo cada día ${Math.min(Math.max(1, Number(req.body.due_day) || 1), 31)}.${doneNow.length ? ' Hoy vence, así que ya quedó registrado.' : ''}`
    : `Gasto fijo "${description}" creado. Aparecerá como pendiente cada periodo.`);
  res.redirect('/gastos-fijos');
});

router.post('/gastos-fijos/:id/editar', (req, res) => {
  const f = db.prepare('SELECT * FROM fixed_expenses WHERE user_id = ? AND id = ?').get(req.user.id, req.params.id);
  if (!f) return res.redirect('/gastos-fijos');
  const src = readSource(req.user.id, req.body.container_id);
  const autoPay = req.body.auto_pay && (src.card_id || src.container_id) ? 1 : 0;
  if (req.body.auto_pay && !autoPay) { setFlash(req, 'error', 'Para el cobro automático elige de qué cuenta o tarjeta sale.'); return res.redirect('/gastos-fijos'); }
  // Al activarlo, solo se registran solos los cobros desde hoy (los anteriores se marcan a mano)
  const autoSince = autoPay ? (f.auto_pay ? f.auto_since : todayISO()) : null;
  db.prepare(`UPDATE fixed_expenses SET description = ?, amount = ?, category_id = ?, container_id = ?, card_id = ?, debit_card_id = ?, auto_pay = ?, auto_since = ?, due_day = ?, frequency = ?, payment_method = ?, active = ? WHERE id = ?`)
    .run(String(req.body.description || f.description).trim(), parseAmount(req.body.amount) || f.amount,
      req.body.category_id || null, src.container_id, src.card_id, src.debit_card_id, autoPay, autoSince,
      Math.min(Math.max(1, Number(req.body.due_day) || f.due_day), 31),
      req.body.frequency === 'quincenal' ? 'quincenal' : 'mensual',
      String(req.body.payment_method || '').trim(), req.body.active ? 1 : 0, f.id);
  log(req.user.id, 'fixed_expense', f.id, 'editar', req.body.description || f.description);
  if (autoPay) require('../services/fixedAuto').runForUser(req.user);
  setFlash(req, 'success', 'Gasto fijo actualizado.');
  res.redirect('/gastos-fijos');
});

router.post('/gastos-fijos/:id/eliminar', (req, res) => {
  const f = db.prepare('SELECT * FROM fixed_expenses WHERE user_id = ? AND id = ?').get(req.user.id, req.params.id);
  if (!f) return res.redirect('/gastos-fijos');
  db.prepare('DELETE FROM fixed_expenses WHERE id = ?').run(f.id);
  db.prepare('DELETE FROM fixed_instances WHERE fixed_expense_id = ?').run(f.id);
  log(req.user.id, 'fixed_expense', f.id, 'eliminar', f.description);
  setFlash(req, 'success', 'Gasto fijo eliminado.');
  res.redirect('/gastos-fijos');
});

// Marcar un gasto fijo como pagado: descuenta del contenedor elegido y queda con trazabilidad
router.post('/gastos-fijos/instancia/:id/pagar', (req, res) => {
  const inst = db.prepare('SELECT * FROM fixed_instances WHERE user_id = ? AND id = ?').get(req.user.id, req.params.id);
  if (!inst) return res.redirect('/gastos-fijos');
  if (inst.status === 'pagado') { setFlash(req, 'error', 'Ese gasto ya estaba pagado.'); return res.redirect('/gastos-fijos'); }

  const fe = db.prepare('SELECT * FROM fixed_expenses WHERE id = ?').get(inst.fixed_expense_id);
  const chosen = req.body.container_id || (fe && sourceValue(fe));
  const src = readSource(req.user.id, chosen);
  if (!src.card_id && !src.container_id) { setFlash(req, 'error', 'Elige de qué cuenta, bolsillo o tarjeta salió el dinero.'); return res.redirect('/gastos-fijos'); }
  const date = req.body.date || todayISO();
  require('../services/fixedAuto').payInstance(req.user, inst, { ...src, date, notes: String(req.body.notes || inst.payment_method || '').trim() });
  const card = src.card_id ? db.prepare('SELECT name FROM credit_cards WHERE id = ?').get(src.card_id) : null;
  const container = src.container_id ? db.prepare('SELECT name FROM containers WHERE id = ?').get(src.container_id) : null;
  log(req.user.id, 'fixed_instance', inst.id, 'pagar', `${inst.description} · ${formatMoney(inst.amount, req.user.currency)} ${card ? 'con la tarjeta ' + card.name : 'desde ' + container.name}`);
  setFlash(req, 'success', `"${inst.description}" marcado como pagado.`);
  res.redirect(req.body.back || '/gastos-fijos');
});

// Deshacer el pago (vuelve a pendiente y elimina el movimiento asociado)
router.post('/gastos-fijos/instancia/:id/despagar', (req, res) => {
  const inst = db.prepare('SELECT * FROM fixed_instances WHERE user_id = ? AND id = ?').get(req.user.id, req.params.id);
  if (!inst) return res.redirect('/gastos-fijos');
  if (inst.transaction_id) db.prepare('DELETE FROM transactions WHERE id = ?').run(inst.transaction_id);
  db.prepare(`UPDATE fixed_instances SET status = 'pendiente', paid_date = NULL, transaction_id = NULL, auto_skip = 1 WHERE id = ?`).run(inst.id);
  log(req.user.id, 'fixed_instance', inst.id, 'deshacer pago', inst.description);
  setFlash(req, 'success', 'El pago se deshizo y el gasto fijo volvió a estar pendiente.');
  res.redirect('/gastos-fijos');
});

module.exports = router;
