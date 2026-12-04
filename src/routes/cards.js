'use strict';
const express = require('express');
const { db } = require('../db');
const { setFlash } = require('../middleware');
const { parseAmount, formatMoney } = require('../utils/money');
const { todayISO } = require('../utils/dates');
const { ensurePeriod } = require('../services/periods');
const { containerBalances } = require('../services/balances');
const { listCards, cardById, cardStatus } = require('../services/cards');
const { log } = require('../services/audit');
const { listDebitCards, debitCardById } = require('../services/debitCards');
const cardNumbers = require('../services/cardNumbers');

const router = express.Router();
const day = (v, d) => Math.min(Math.max(1, Number(v) || d), 31);

router.get('/tarjetas', (req, res) => {
  res.render('cards/index', {
    title: 'Tarjetas',
    cards: listCards(req.user.id),
    debitCards: listDebitCards(req.user.id),
    accounts: containerBalances(req.user.id),
    banks: db.prepare('SELECT * FROM banks WHERE user_id = ? ORDER BY name').all(req.user.id),
    formatMoney,
  });
});

router.post('/tarjetas', (req, res) => {
  const name = String(req.body.name || '').trim();
  if (!name) { setFlash(req, 'error', 'Ponle un nombre a la tarjeta.'); return res.redirect('/tarjetas'); }
  const bank = req.body.bank_id ? db.prepare('SELECT id FROM banks WHERE user_id = ? AND id = ?').get(req.user.id, req.body.bank_id) : null;
  const info = db.prepare(`INSERT INTO credit_cards (user_id, bank_id, name, last4, credit_limit, initial_debt, cut_day, due_day, color)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(req.user.id, bank ? bank.id : null, name,
    String(req.body.last4 || '').replace(/\D/g, '').slice(-4), Math.max(0, parseAmount(req.body.credit_limit)),
    Math.max(0, parseAmount(req.body.initial_debt)), day(req.body.cut_day, 30), day(req.body.due_day, 15), req.body.color || '#14231c');
  log(req.user.id, 'credit_card', info.lastInsertRowid, 'crear', name);
  setFlash(req, 'success', `Tarjeta "${name}" creada. Ya puedes registrar compras con ella.`);
  res.redirect(`/tarjetas/${info.lastInsertRowid}`);
});

router.get('/tarjetas/:id', (req, res) => {
  const card = cardById(req.user.id, req.params.id);
  if (!card) return res.redirect('/tarjetas');
  const movements = db.prepare(`SELECT t.*, c.name AS category_name, cf.name AS from_name FROM transactions t
    LEFT JOIN categories c ON c.id = t.category_id LEFT JOIN containers cf ON cf.id = t.container_from_id
    WHERE t.user_id = ? AND t.card_id = ? ORDER BY t.date DESC, t.id DESC LIMIT 200`).all(req.user.id, card.id);
  res.render('cards/detail', {
    title: card.name, card, status: cardStatus(card), movements,
    numbers: cardNumbers.numbersFor(req.user.id, 'credito', card.id),
    containers: containerBalances(req.user.id),
    banks: db.prepare('SELECT * FROM banks WHERE user_id = ? ORDER BY name').all(req.user.id),
    formatMoney,
  });
});

router.post('/tarjetas/:id/editar', (req, res) => {
  const card = cardById(req.user.id, req.params.id);
  if (!card) return res.redirect('/tarjetas');
  const bank = req.body.bank_id ? db.prepare('SELECT id FROM banks WHERE user_id = ? AND id = ?').get(req.user.id, req.body.bank_id) : null;
  db.prepare(`UPDATE credit_cards SET name = ?, bank_id = ?, last4 = ?, credit_limit = ?, initial_debt = ?, cut_day = ?, due_day = ?, color = ?, archived = ? WHERE id = ?`)
    .run(String(req.body.name || card.name).trim(), bank ? bank.id : null, String(req.body.last4 || '').replace(/\D/g, '').slice(-4),
      Math.max(0, parseAmount(req.body.credit_limit)), Math.max(0, parseAmount(req.body.initial_debt)),
      day(req.body.cut_day, card.cut_day), day(req.body.due_day, card.due_day), req.body.color || card.color, req.body.archived ? 1 : 0, card.id);
  log(req.user.id, 'credit_card', card.id, 'editar', req.body.name || card.name);
  setFlash(req, 'success', 'Tarjeta actualizada.');
  res.redirect(`/tarjetas/${card.id}`);
});

router.post('/tarjetas/:id/pagar', (req, res) => {
  const card = cardById(req.user.id, req.params.id);
  if (!card) return res.redirect('/tarjetas');
  const amount = parseAmount(req.body.amount);
  const from = db.prepare('SELECT * FROM containers WHERE user_id = ? AND id = ?').get(req.user.id, req.body.container_from_id);
  if (amount <= 0 || !from) { setFlash(req, 'error', 'Indica el valor y de qué cuenta o bolsillo sale el pago.'); return res.redirect(`/tarjetas/${card.id}`); }
  const available = containerBalances(req.user.id).find((c) => c.id === from.id).balance;
  if (amount > available) { setFlash(req, 'error', `En "${from.name}" solo hay ${formatMoney(Math.max(0, available), req.user.currency)}. Elige otra cuenta o paga un valor menor.`); return res.redirect(`/tarjetas/${card.id}`); }
  const date = req.body.date || todayISO();
  const period = ensurePeriod(req.user, date);
  db.prepare(`INSERT INTO transactions (user_id, kind, amount, date, description, container_from_id, container_to_id, card_id, period_id, origin, notes)
    VALUES (?, 'transferencia', ?, ?, ?, ?, NULL, ?, ?, 'manual', ?)`)
    .run(req.user.id, amount, date, `Pago tarjeta ${card.name}`, from.id, card.id, period.id, String(req.body.notes || '').trim());
  log(req.user.id, 'credit_card', card.id, 'pago', formatMoney(amount, req.user.currency));
  setFlash(req, 'success', `Pago de ${formatMoney(amount, req.user.currency)} registrado. Salió de ${from.name}.`);
  res.redirect(`/tarjetas/${card.id}`);
});

router.post('/tarjetas/:id/eliminar', (req, res) => {
  const card = cardById(req.user.id, req.params.id);
  if (!card) return res.redirect('/tarjetas');
  const used = db.prepare('SELECT COUNT(*) AS n FROM transactions WHERE card_id = ?').get(card.id).n;
  if (used) {
    db.prepare('UPDATE credit_cards SET archived = 1 WHERE id = ?').run(card.id);
    setFlash(req, 'success', `Tarjeta archivada (tiene ${used} movimientos, que se conservan).`);
  } else {
    db.prepare('DELETE FROM credit_cards WHERE id = ?').run(card.id);
    setFlash(req, 'success', 'Tarjeta eliminada.');
  }
  cardNumbers.removeAllFor('credito', card.id);
  log(req.user.id, 'credit_card', card.id, 'eliminar', card.name);
  res.redirect('/tarjetas');
});

// ---------- Tarjetas débito (asociadas a una cuenta) ----------
const last4Of = (v) => String(v || '').replace(/\D/g, '').slice(-4);
const back = (req) => (String(req.body.back || '').startsWith('/') ? req.body.back : '/tarjetas#debito');

router.post('/tarjetas-debito', (req, res) => {
  const container = db.prepare('SELECT * FROM containers WHERE user_id = ? AND id = ? AND archived = 0').get(req.user.id, req.body.container_id);
  if (!container) { setFlash(req, 'error', 'Elige la cuenta de la que saca la plata esta tarjeta débito.'); return res.redirect(back(req)); }
  const last4 = last4Of(req.body.last4);
  const name = String(req.body.name || '').trim() || 'Débito';
  const owner = cardNumbers.last4Owner(req.user.id, last4);
  if (owner) { setFlash(req, 'error', `Los dígitos ${last4} ya son de "${owner}".`); return res.redirect(back(req)); }
  const info = db.prepare('INSERT INTO debit_cards (user_id, container_id, name, last4) VALUES (?, ?, ?, ?)').run(req.user.id, container.id, name, last4);
  log(req.user.id, 'debit_card', info.lastInsertRowid, 'crear', `${name}${last4 ? ' •••• ' + last4 : ''} → ${container.name}`);
  setFlash(req, 'success', `Tarjeta débito "${name}" asociada a ${container.name}. Lo que pagues con ella saldrá de esa cuenta.`);
  res.redirect(back(req));
});

router.post('/tarjetas-debito/:id/editar', (req, res) => {
  const d = debitCardById(req.user.id, req.params.id);
  if (!d) return res.redirect('/tarjetas#debito');
  const container = db.prepare('SELECT * FROM containers WHERE user_id = ? AND id = ? AND archived = 0').get(req.user.id, req.body.container_id);
  if (!container) { setFlash(req, 'error', 'Elige una cuenta válida.'); return res.redirect('/tarjetas#debito'); }
  const last4 = last4Of(req.body.last4);
  const owner = cardNumbers.last4Owner(req.user.id, last4, { ignoreType: 'debito', ignoreId: d.id });
  if (owner) { setFlash(req, 'error', `Los dígitos ${last4} ya son de "${owner}".`); return res.redirect('/tarjetas#debito'); }
  db.prepare('UPDATE debit_cards SET name = ?, last4 = ?, container_id = ? WHERE id = ?')
    .run(String(req.body.name || '').trim() || d.name, last4, container.id, d.id);
  log(req.user.id, 'debit_card', d.id, 'editar', `${req.body.name || d.name} → ${container.name}`);
  setFlash(req, 'success', 'Tarjeta débito actualizada. Los movimientos anteriores se quedan en la cuenta donde se registraron.');
  res.redirect('/tarjetas#debito');
});

router.post('/tarjetas-debito/:id/eliminar', (req, res) => {
  const d = debitCardById(req.user.id, req.params.id);
  if (!d) return res.redirect('/tarjetas#debito');
  const used = db.prepare('SELECT COUNT(*) AS n FROM transactions WHERE debit_card_id = ?').get(d.id).n;
  if (used) db.prepare('UPDATE debit_cards SET archived = 1 WHERE id = ?').run(d.id);
  else db.prepare('DELETE FROM debit_cards WHERE id = ?').run(d.id);
  cardNumbers.removeAllFor('debito', d.id);
  db.prepare('UPDATE fixed_expenses SET debit_card_id = NULL WHERE debit_card_id = ?').run(d.id);
  log(req.user.id, 'debit_card', d.id, 'eliminar', d.name);
  setFlash(req, 'success', used ? `Tarjeta débito archivada (sus ${used} movimientos se conservan).` : 'Tarjeta débito eliminada.');
  res.redirect('/tarjetas#debito');
});

// ---------- Otros números de una tarjeta (virtual, adicional) ----------
function addNumber(req, res, type, card, backUrl) {
  const last4 = cardNumbers.clean(req.body.last4);
  if (last4.length !== 4) { setFlash(req, 'error', 'Escribe los últimos 4 dígitos de la otra versión de la tarjeta.'); return res.redirect(backUrl); }
  if (last4 === card.last4) { setFlash(req, 'error', 'Esos son los dígitos principales de esta misma tarjeta.'); return res.redirect(backUrl); }
  const owner = cardNumbers.last4Owner(req.user.id, last4);
  if (owner) { setFlash(req, 'error', `Los dígitos ${last4} ya son de "${owner}".`); return res.redirect(backUrl); }
  const label = String(req.body.label || '').trim().slice(0, 30) || 'Virtual';
  db.prepare('INSERT INTO card_numbers (user_id, card_type, card_id, last4, label) VALUES (?, ?, ?, ?, ?)').run(req.user.id, type, card.id, last4, label);
  log(req.user.id, type === 'credito' ? 'credit_card' : 'debit_card', card.id, 'agregar número', `${label} •••• ${last4}`);
  setFlash(req, 'success', `${label} •••• ${last4} quedó como parte de "${card.name}": ${type === 'credito' ? 'comparte el mismo cupo y la misma deuda' : 'saca de la misma cuenta'}.`);
  res.redirect(backUrl);
}

router.post('/tarjetas/:id/numeros', (req, res) => {
  const card = cardById(req.user.id, req.params.id);
  if (!card) return res.redirect('/tarjetas');
  addNumber(req, res, 'credito', card, `/tarjetas/${card.id}#numeros`);
});

router.post('/tarjetas-debito/:id/numeros', (req, res) => {
  const d = debitCardById(req.user.id, req.params.id);
  if (!d) return res.redirect('/tarjetas#debito');
  addNumber(req, res, 'debito', d, '/tarjetas#debito');
});

router.post('/tarjetas-numeros/:id/eliminar', (req, res) => {
  const n = db.prepare('SELECT * FROM card_numbers WHERE user_id = ? AND id = ?').get(req.user.id, req.params.id);
  if (!n) return res.redirect('/tarjetas');
  db.prepare('DELETE FROM card_numbers WHERE id = ?').run(n.id);
  log(req.user.id, n.card_type === 'credito' ? 'credit_card' : 'debit_card', n.card_id, 'quitar número', `${n.label} •••• ${n.last4}`);
  setFlash(req, 'success', `Se quitó ${n.label} •••• ${n.last4}.`);
  res.redirect(n.card_type === 'credito' ? `/tarjetas/${n.card_id}#numeros` : '/tarjetas#debito');
});

module.exports = router;
