'use strict';
/**
 * Bandeja de revisión de movimientos propuestos (desde Gmail o creados a mano).
 * Nada afecta saldos hasta que se acepte, edite o descarte (RC-07).
 * La lectura automática de Gmail se activa cuando se configuren GOOGLE_CLIENT_ID,
 * GOOGLE_CLIENT_ID y GOOGLE_CLIENT_SECRET (ver src/services/gmail.js).
 */
const express = require('express');
const { db } = require('../db');
const { setFlash } = require('../middleware');
const { parseAmount, formatMoney } = require('../utils/money');
const { todayISO, formatDate, monthLabel } = require('../utils/dates');
const { ensurePeriod } = require('../services/periods');
const { log } = require('../services/audit');
const { gmailStatus, listSenders, listIgnores, normText } = require('../services/gmail');

const router = express.Router();
// Vuelve a la Bandeja en el mismo mes que se estaba viendo
const back = (req) => {
  const m = String((req.body && req.body.mes) || '');
  return m === 'todos' || /^\d{4}-\d{2}$/.test(m) ? `/bandeja?mes=${m}` : '/bandeja';
};

router.get('/bandeja', (req, res) => {
  // Por defecto solo el mes actual; se pueden ver otros meses o todos (?mes=2026-11 | ?mes=todos)
  const current = todayISO().slice(0, 7);
  const month = req.query.mes === 'todos' ? 'todos' : (/^\d{4}-\d{2}$/.test(String(req.query.mes || '')) ? req.query.mes : current);
  const months = db.prepare(`SELECT substr(date, 1, 7) AS m, COUNT(*) AS n FROM proposed_movements
    WHERE user_id = ? AND status IN ('propuesto','sin_procesar') GROUP BY m ORDER BY m DESC`).all(req.user.id)
    .map((r) => ({ ...r, label: monthLabel(Number(r.m.slice(0, 4)), Number(r.m.slice(5, 7)) - 1) }));
  if (!months.some((m) => m.m === current)) months.unshift({ m: current, n: 0, label: monthLabel(Number(current.slice(0, 4)), Number(current.slice(5, 7)) - 1) });
  if (month !== 'todos' && !months.some((m) => m.m === month)) months.push({ m: month, n: 0, label: monthLabel(Number(month.slice(0, 4)), Number(month.slice(5, 7)) - 1) });
  const pendingTotal = months.reduce((a, m) => a + m.n, 0);
  const items = db.prepare(`
    SELECT p.*, c.name AS category_name, s.name AS source_name, cf.name AS from_name, ct.name AS to_name
    FROM proposed_movements p
    LEFT JOIN categories c ON c.id = p.category_id
    LEFT JOIN income_sources s ON s.id = p.income_source_id
    LEFT JOIN containers cf ON cf.id = p.container_from_id
    LEFT JOIN containers ct ON ct.id = p.container_to_id
    WHERE p.user_id = ? AND p.status IN ('propuesto','sin_procesar') ${month === 'todos' ? '' : "AND substr(p.date, 1, 7) = ?"}
    ORDER BY p.date DESC, p.id DESC
  `).all(...(month === 'todos' ? [req.user.id] : [req.user.id, month]));

  const rules = db.prepare('SELECT * FROM email_rules WHERE user_id = ? ORDER BY id DESC').all(req.user.id);

  res.render('inbox/index', {
    title: 'Bandeja de revisión', items, rules, formatMoney,
    gmail: gmailStatus(req.user.id),
    senders: listSenders(req.user.id),
    banks: db.prepare('SELECT * FROM banks WHERE user_id = ? ORDER BY name').all(req.user.id),
    containers: db.prepare(`SELECT c.*, b.name AS bank_name FROM containers c JOIN banks b ON b.id = c.bank_id
      WHERE c.user_id = ? AND c.archived = 0 ORDER BY b.name, c.kind DESC, c.name`).all(req.user.id),
    categories: db.prepare('SELECT * FROM categories WHERE user_id = ? AND archived = 0 ORDER BY kind, name').all(req.user.id),
    sources: db.prepare('SELECT * FROM income_sources WHERE user_id = ? AND archived = 0 ORDER BY name').all(req.user.id),
    cards: db.prepare('SELECT * FROM credit_cards WHERE user_id = ? AND archived = 0 ORDER BY name').all(req.user.id),
    pushCount: db.prepare('SELECT COUNT(*) AS n FROM push_subscriptions WHERE user_id = ?').get(req.user.id).n,
    ignores: listIgnores(req.user.id),
    month, currentMonth: current, months, pendingTotal,
  });
});

// Aceptar propuesta: crea el movimiento real y lo marca como aceptado
/**
 * Acepta una propuesta: crea el movimiento real y la marca como aceptada.
 * "input" trae lo que la persona cambió en el formulario; en la aprobación masiva va vacío (se usa lo propuesto).
 * Devuelve { txId, amount } o { error }.
 */
function acceptProposal(user, p, input = {}) {
  if (p.status !== 'propuesto' && p.status !== 'sin_procesar') return { error: 'Esa propuesta ya fue revisada.' };
  const amount = parseAmount(input.amount) || p.amount;
  if (!amount || amount <= 0) return { error: 'Falta el valor.' };
  const kind = ['ingreso', 'gasto', 'transferencia'].includes(input.kind) ? input.kind : p.kind;
  const date = input.date || p.date || todayISO();
  let fromId = input.container_from_id || p.container_from_id;
  const toId = input.container_to_id || p.container_to_id;
  // Compra con tarjeta de crédito: "tarjeta:ID" (o la tarjeta que reconoció el correo)
  let card = null;
  const cardRef = String(input.container_from_id || (p.card_id && !input.container_from_id ? 'tarjeta:' + p.card_id : ''));
  if (cardRef.startsWith('tarjeta:') && kind !== 'ingreso') {
    card = db.prepare('SELECT * FROM credit_cards WHERE user_id = ? AND id = ?').get(user.id, cardRef.slice(8)) || null;
    fromId = null;
  } else if (cardRef.startsWith('tarjeta:')) fromId = null;
  if (card && kind !== 'gasto') return { error: 'Con una tarjeta de crédito solo se registran compras (gastos).' };

  const from = fromId ? db.prepare('SELECT * FROM containers WHERE user_id = ? AND id = ?').get(user.id, fromId) : null;
  const to = toId ? db.prepare('SELECT * FROM containers WHERE user_id = ? AND id = ?').get(user.id, toId) : null;
  if ((kind === 'gasto' && !from && !card) || (kind === 'transferencia' && !from)) return { error: 'Falta elegir de qué cuenta, bolsillo o tarjeta salió el dinero.' };
  if ((kind === 'ingreso' || kind === 'transferencia') && !to) return { error: 'Falta elegir a qué cuenta o bolsillo entra el dinero.' };

  const categoryId = input.category_id !== undefined && input.category_id !== '' ? input.category_id : (p.category_id || null);
  const period = ensurePeriod(user, date);
  return db.tx(() => {
    const info = db.prepare(`INSERT INTO transactions
      (user_id, kind, amount, date, description, category_id, income_source_id, container_from_id, container_to_id, card_id, expense_type, period_id, origin, email_link, notes)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'variable', ?, 'email', ?, ?)`)
      .run(user.id, kind, amount, date,
        String(input.description || p.description || 'Movimiento desde correo').trim(),
        categoryId,
        kind === 'ingreso' ? (input.income_source_id || p.income_source_id || null) : null,
        kind === 'ingreso' || card ? null : from.id, kind === 'gasto' ? null : to.id, card ? card.id : null,
        period.id, p.email_link || '', String(input.notes || '').trim());
    db.prepare(`UPDATE proposed_movements SET status = 'aceptado', transaction_id = ?, category_id = ?, container_from_id = ?, container_to_id = ?, card_id = ? WHERE id = ?`)
      .run(info.lastInsertRowid, categoryId, kind === 'ingreso' || card ? null : from.id, kind === 'gasto' ? null : to.id, card ? card.id : null, p.id);
    // Aprendizaje (RC-09): si se pidió, guarda la regla "este comercio → esta categoría y cuenta"
    const merchant = (p.description || '').trim();
    if (merchant && input.learn_rule) {
      db.prepare(`INSERT INTO email_rules (user_id, merchant_pattern, kind, category_id, income_source_id, container_from_id, container_to_id)
        VALUES (?, ?, ?, ?, ?, ?, ?)`)
        .run(user.id, merchant.slice(0, 80), kind, input.category_id || null, input.income_source_id || null,
          kind === 'ingreso' || card ? null : from.id, kind === 'gasto' ? null : to.id);
    }
    log(user.id, 'transaction', info.lastInsertRowid, 'aceptar propuesta', `${p.description} · ${formatMoney(amount, user.currency)}`);
    return { txId: info.lastInsertRowid, amount };
  });
}

router.post('/bandeja/:id/aceptar', (req, res) => {
  const p = db.prepare('SELECT * FROM proposed_movements WHERE user_id = ? AND id = ?').get(req.user.id, req.params.id);
  if (!p) return res.redirect(back(req));
  const r = acceptProposal(req.user, p, req.body);
  if (r.error) { setFlash(req, 'error', r.error); return res.redirect(back(req)); }
  setFlash(req, 'success', `Movimiento aceptado: ${formatMoney(r.amount, req.user.currency)}.`);
  res.redirect(back(req));
});

// Aprobar o descartar varias propuestas a la vez (con lo que propuso la app)
router.post('/bandeja/masivo', (req, res) => {
  const ids = [].concat(req.body.ids || []).map(Number).filter(Boolean);
  const action = req.body.accion === 'descartar' ? 'descartar' : 'aceptar';
  if (!ids.length) { setFlash(req, 'error', 'Selecciona al menos una propuesta.'); return res.redirect(back(req)); }
  let done = 0, total = 0;
  const skipped = [];
  for (const id of ids) {
    const p = db.prepare('SELECT * FROM proposed_movements WHERE user_id = ? AND id = ?').get(req.user.id, id);
    if (!p || !['propuesto', 'sin_procesar'].includes(p.status)) continue;
    if (action === 'descartar') {
      db.prepare(`UPDATE proposed_movements SET status = 'descartado' WHERE id = ?`).run(p.id);
      log(req.user.id, 'proposed_movement', p.id, 'descartar', p.description);
      done++;
      continue;
    }
    const r = acceptProposal(req.user, p, {});
    if (r.error) skipped.push(`${p.description || 'Correo'}: ${r.error.replace(/^Falta/, 'falta')}`);
    else { done++; total += r.amount; }
  }
  if (action === 'descartar') setFlash(req, 'success', `${done} ${done === 1 ? 'propuesta descartada' : 'propuestas descartadas'}. No afectaron tus saldos.`);
  else {
    const msg = `${done} ${done === 1 ? 'movimiento aceptado' : 'movimientos aceptados'} (${formatMoney(total, req.user.currency)}).`;
    setFlash(req, skipped.length ? 'warning' : 'success', skipped.length
      ? `${msg} ${skipped.length} quedaron en la Bandeja para completarlos a mano: ${skipped.slice(0, 3).join(' | ')}${skipped.length > 3 ? ' …' : ''}`
      : msg);
  }
  res.redirect(back(req));
});

router.post('/bandeja/:id/descartar', (req, res) => {
  const p = db.prepare('SELECT * FROM proposed_movements WHERE user_id = ? AND id = ?').get(req.user.id, req.params.id);
  if (!p) return res.redirect(back(req));
  db.prepare(`UPDATE proposed_movements SET status = 'descartado' WHERE id = ?`).run(p.id);
  log(req.user.id, 'proposed_movement', p.id, 'descartar', p.description);
  setFlash(req, 'success', 'Propuesta descartada. No afectó tus saldos.');
  res.redirect(back(req));
});

// Ignorar correos como este: guarda la frase y descarta las propuestas pendientes que la tengan
function addIgnore(req, pattern) {
  const clean = String(pattern || '').replace(/\s+/g, ' ').trim().slice(0, 80);
  if (normText(clean).length < 4) return { error: 'Escribe una frase de al menos 4 letras que aparezca en esos correos (ej. "factura programada").' };
  db.prepare('INSERT OR IGNORE INTO email_ignores (user_id, pattern) VALUES (?, ?)').run(req.user.id, clean);
  const pat = normText(clean);
  let discarded = 0;
  for (const p of db.prepare(`SELECT * FROM proposed_movements WHERE user_id = ? AND status IN ('propuesto','sin_procesar')`).all(req.user.id)) {
    if ([p.description, p.hint, p.email_subject].some((v) => normText(v).includes(pat))) {
      db.prepare(`UPDATE proposed_movements SET status = 'descartado' WHERE id = ?`).run(p.id);
      discarded++;
    }
  }
  log(req.user.id, 'email_ignore', null, 'ignorar correos', clean);
  return { clean, discarded };
}

router.post('/bandeja/:id/ignorar', (req, res) => {
  const p = db.prepare('SELECT * FROM proposed_movements WHERE user_id = ? AND id = ?').get(req.user.id, req.params.id);
  if (!p) return res.redirect(back(req));
  const r = addIgnore(req, req.body.pattern);
  if (r.error) { setFlash(req, 'error', r.error); return res.redirect(back(req)); }
  db.prepare(`UPDATE proposed_movements SET status = 'descartado' WHERE id = ? AND status IN ('propuesto','sin_procesar')`).run(p.id);
  setFlash(req, 'success', `Listo: los correos con "${r.clean}" se ignorarán de ahora en adelante.${r.discarded > 1 ? ` Se descartaron ${r.discarded} propuestas que ya estaban en la Bandeja.` : ''}`);
  res.redirect(back(req));
});

router.post('/bandeja/ignorados', (req, res) => {
  const r = addIgnore(req, req.body.pattern);
  if (r.error) { setFlash(req, 'error', r.error); return res.redirect('/bandeja'); }
  setFlash(req, 'success', `Los correos con "${r.clean}" se ignorarán.${r.discarded ? ` Se descartaron ${r.discarded} propuestas pendientes.` : ''}`);
  res.redirect('/bandeja');
});

router.post('/bandeja/ignorados/:id/eliminar', (req, res) => {
  const i = db.prepare('SELECT * FROM email_ignores WHERE user_id = ? AND id = ?').get(req.user.id, req.params.id);
  if (i) {
    db.prepare('DELETE FROM email_ignores WHERE id = ?').run(i.id);
    log(req.user.id, 'email_ignore', i.id, 'dejar de ignorar', i.pattern);
    setFlash(req, 'success', `Los correos con "${i.pattern}" volverán a leerse (los nuevos que lleguen).`);
  }
  res.redirect('/bandeja');
});

// Registrar a mano un correo que no se pudo interpretar (RC-12)
router.post('/bandeja', (req, res) => {
  const amount = parseAmount(req.body.amount);
  const date = req.body.date || todayISO();
  if (amount <= 0) { setFlash(req, 'error', 'El valor debe ser mayor que cero.'); return res.redirect('/bandeja'); }
  const status = req.body.status === 'sin_procesar' ? 'sin_procesar' : 'propuesto';
  const info = db.prepare(`INSERT INTO proposed_movements (user_id, status, kind, amount, date, description, category_id, income_source_id, container_from_id, container_to_id, email_sender, email_subject, email_link, reason)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(req.user.id, status, ['ingreso', 'gasto', 'transferencia'].includes(req.body.kind) ? req.body.kind : 'gasto',
      amount, date, String(req.body.description || '').trim(), req.body.category_id || null, req.body.income_source_id || null,
      req.body.container_from_id || null, req.body.container_to_id || null,
      String(req.body.email_sender || '').trim(), String(req.body.email_subject || '').trim(),
      String(req.body.email_link || '').trim(), String(req.body.reason || '').trim());
  log(req.user.id, 'proposed_movement', info.lastInsertRowid, 'crear propuesta', req.body.description || '');
  setFlash(req, 'success', 'Movimiento propuesto agregado a la bandeja.');
  res.redirect('/bandeja');
});

module.exports = router;
