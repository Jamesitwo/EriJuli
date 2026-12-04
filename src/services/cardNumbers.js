'use strict';
/**
 * Otros números de una misma tarjeta: la versión virtual o una adicional.
 * No son tarjetas aparte: comparten el cupo y la deuda (crédito) o la cuenta (débito),
 * y sirven para reconocer la tarjeta en los correos del banco por sus últimos 4 dígitos.
 */
const { db } = require('../db');

const clean = (v) => String(v || '').replace(/\D/g, '').slice(-4);

function numbersFor(userId, type, cardId) {
  return db.prepare('SELECT * FROM card_numbers WHERE user_id = ? AND card_type = ? AND card_id = ? ORDER BY id').all(userId, type, cardId);
}

/** Todos los números extra de la persona agrupados: { credito: Map(cardId -> []), debito: Map(...) } */
function numbersByCard(userId) {
  const out = { credito: new Map(), debito: new Map() };
  for (const n of db.prepare('SELECT * FROM card_numbers WHERE user_id = ? ORDER BY id').all(userId)) {
    const m = out[n.card_type];
    if (!m.has(n.card_id)) m.set(n.card_id, []);
    m.get(n.card_id).push(n);
  }
  return out;
}

/** ¿Ya hay una tarjeta (o versión) activa con esos 4 dígitos? Devuelve su nombre o null. */
function last4Owner(userId, last4, { ignoreType = null, ignoreId = null, ignoreNumberId = null } = {}) {
  if (!last4) return null;
  const cc = db.prepare('SELECT id, name FROM credit_cards WHERE user_id = ? AND last4 = ? AND archived = 0').all(userId, last4)
    .find((c) => !(ignoreType === 'credito' && c.id === ignoreId));
  if (cc) return cc.name;
  const dc = db.prepare('SELECT id, name FROM debit_cards WHERE user_id = ? AND last4 = ? AND archived = 0').all(userId, last4)
    .find((d) => !(ignoreType === 'debito' && d.id === ignoreId));
  if (dc) return dc.name;
  const n = db.prepare('SELECT * FROM card_numbers WHERE user_id = ? AND last4 = ?').all(userId, last4).find((x) => x.id !== ignoreNumberId);
  if (n) {
    const t = n.card_type === 'credito' ? db.prepare('SELECT name FROM credit_cards WHERE id = ?').get(n.card_id) : db.prepare('SELECT name FROM debit_cards WHERE id = ?').get(n.card_id);
    return t ? `${t.name} (${n.label.toLowerCase()})` : null;
  }
  return null;
}

/** Busca por últimos 4 dígitos entre los números extra: { type, card_id, label } o null. */
function findByLast4(userId, last4) {
  const n = db.prepare('SELECT * FROM card_numbers WHERE user_id = ? AND last4 = ? ORDER BY id LIMIT 1').get(userId, clean(last4));
  return n ? { type: n.card_type, card_id: n.card_id, label: n.label } : null;
}

function removeAllFor(type, cardId) {
  db.prepare('DELETE FROM card_numbers WHERE card_type = ? AND card_id = ?').run(type, cardId);
}

module.exports = { clean, numbersFor, numbersByCard, last4Owner, findByLast4, removeAllFor };
