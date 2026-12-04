'use strict';
/**
 * Tarjetas débito: no tienen saldo propio; cada una está asociada a una cuenta (o bolsillo)
 * de la app y lo que se paga con ella sale de esa cuenta.
 */
const { db } = require('../db');

function listDebitCards(userId, { withArchived = false } = {}) {
  const extra = require('./cardNumbers').numbersByCard(userId).debito;
  return db.prepare(`SELECT d.*, c.name AS container_name, c.archived AS container_archived, b.name AS bank_name, b.kind AS bank_kind
    FROM debit_cards d JOIN containers c ON c.id = d.container_id JOIN banks b ON b.id = c.bank_id
    WHERE d.user_id = ? ${withArchived ? '' : 'AND d.archived = 0 AND c.archived = 0'}
    ORDER BY b.name, d.name`).all(userId).map((d) => ({ ...d, numbers: extra.get(d.id) || [] }));
}

function debitCardById(userId, id) {
  return db.prepare(`SELECT d.*, c.name AS container_name, b.name AS bank_name FROM debit_cards d
    JOIN containers c ON c.id = d.container_id JOIN banks b ON b.id = c.bank_id
    WHERE d.user_id = ? AND d.id = ?`).get(userId, Number(id) || 0);
}

/** "debito:ID" -> { debit, container } (o null si no es una tarjeta débito válida de esta persona). */
function resolveDebit(userId, value) {
  const m = /^debito:(\d+)$/.exec(String(value || ''));
  if (!m) return null;
  const debit = debitCardById(userId, m[1]);
  if (!debit || debit.archived) return { error: 'Esa tarjeta débito no existe o está archivada.' };
  const container = db.prepare('SELECT * FROM containers WHERE user_id = ? AND id = ? AND archived = 0').get(userId, debit.container_id);
  if (!container) return { error: `La cuenta de la tarjeta débito "${debit.name}" ya no está activa.` };
  return { debit, container };
}

module.exports = { listDebitCards, debitCardById, resolveDebit };
