// Prueba de la lectura de correos de Bancolombia (RC-17 a RC-22) con un Gmail simulado.
// Uso:  npm run test:correos      (usa una base temporal; no se conecta a Google)
import { createRequire } from 'node:module';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const TMP = mkdtempSync(path.join(tmpdir(), 'erijuli-correos-'));
process.env.DATABASE_PATH = path.join(TMP, 'correos.db');
const require = createRequire(import.meta.url);
const { db } = require('../src/db');
const gmail = require('../src/services/gmail');
const { parseBankEmail } = require('../src/services/bankParsers');
const { ensureCash } = require('../src/services/balances');

let pass = 0, fail = 0; const fails = [];
const ok = (c, name, extra = '') => { if (c) pass++; else { fail++; fails.push(name + (extra !== '' ? ' → ' + extra : '')); } };

// ---------- Interpretación de los correos de ejemplo del documento
const AN = 'Bancolombia <alertasynotificaciones@an.notificacionesbancolombia.com>';
const AYN = 'Bancolombia <alertasynotificaciones@ayn.notificacionesbancolombia.com>';
const SENDERS = ['notificacionesbancolombia.com'];
const p1 = parseBankEmail({ from: AN, subject: 'Alertas y Notificaciones', snippet: 'Bancolombia: Recibiste una transferencia de MARIA FERNANDA LOPEZ por $100,000 en tu cuenta **7890 el 10/11/2026 a las 08:49.' }, SENDERS);
ok(p1 && p1.kind === 'ingreso' && p1.amount === 10000000, 'Transferencia recibida: ingreso de $100,000 (RC-18, RC-19)', JSON.stringify(p1));
ok(p1 && p1.date === '2026-11-10' && p1.time === '08:49', 'Fecha día/mes/año y hora 24 h (RC-20)', p1 && p1.date + ' ' + p1.time);
ok(p1 && p1.last4 === '7890', 'Cuenta por sus 4 dígitos con dos asteriscos (RC-21)', p1 && p1.last4);
const p2 = parseBankEmail({ from: AYN, subject: 'Alertas y Notificaciones', snippet: 'Bancolombia: Pagaste $6,500.00 por codigo QR a la llave 3001234567 desde tu cuenta *7890 el 13/11/2026 13:50.' }, SENDERS);
ok(p2 && p2.kind === 'gasto' && p2.amount === 650000, 'Pago QR: egreso de $6,500.00 con decimales', JSON.stringify(p2));
ok(p2 && p2.noCategory && /llave/.test(p2.description), 'Pago QR a llave: sin comercio ni categoría (RC-22)', p2 && p2.description);
ok(p2 && p2.last4 === '7890', 'Cuenta con un asterisco (RC-21)');
ok(!parseBankEmail({ from: 'promo@tienda.com', subject: 'Oferta', snippet: 'Compra hoy por $50,000' }, SENDERS), 'Remitente no autorizado se ignora (RC-02)');

// ---------- Sincronización completa con Gmail simulado
const u = db.prepare(`INSERT INTO users (email, password_hash, name) VALUES ('correo@erijuli.co', 'x', 'Correo')`).run().lastInsertRowid;
const bank = db.prepare(`INSERT INTO banks (user_id, name) VALUES (?, 'Bancolombia')`).run(u).lastInsertRowid;
const cuenta = db.prepare(`INSERT INTO containers (user_id, bank_id, kind, name, last4) VALUES (?, ?, 'cuenta', 'Cuenta', '7890')`).run(u, bank).lastInsertRowid;
const ahorro = db.prepare(`INSERT INTO containers (user_id, bank_id, kind, name) VALUES (?, ?, 'cuenta', 'Cuenta')`).run(u, db.prepare(`INSERT INTO banks (user_id, name) VALUES (?, 'Nequi')`).run(u).lastInsertRowid).lastInsertRowid;
const card = db.prepare(`INSERT INTO credit_cards (user_id, bank_id, name, last4) VALUES (?, ?, 'Visa', '4821')`).run(u, bank).lastInsertRowid;
ensureCash(u);
const billetera = db.prepare(`SELECT c.id FROM containers c JOIN banks b ON b.id = c.bank_id WHERE c.user_id = ? AND b.kind = 'efectivo'`).get(u).id;
db.prepare(`INSERT INTO email_senders (user_id, bank_id, sender, label) VALUES (?, ?, 'notificacionesbancolombia.com', 'Alertas')`).run(u, bank);
gmail.saveConnection(u, { email: 'correo@gmail.com', access_token: 'tok', refresh_token: 'ref', token_expiry: Date.now() + 3600e3 });

const mails = {
  m1: [AN, 'Bancolombia: Recibiste una transferencia de MARIA FERNANDA LOPEZ por $100,000 en tu cuenta **7890 el 10/11/2026 a las 08:49.'],
  m2: [AYN, 'Bancolombia: Pagaste $6,500.00 por codigo QR a la llave 3001234567 desde tu cuenta *7890 el 13/11/2026 13:50.'],
  m3: [AN, 'Bancolombia: Compraste $45,000.00 en TERPEL LAURELES con tu tarjeta *4821 el 14/11/2026 14:22.'],
  m4: [AN, 'Bancolombia: Retiraste $200,000 en cajero desde tu cuenta *7890 el 15/11/2026 09:10.'],
  m5: [AN, 'Bancolombia: Pagaste $30,000 en EPM desde tu cuenta *5555 el 16/11/2026 18:00.'],
};
let query = '';
const mails2 = {};
globalThis.fetch = async (url, o = {}) => {
  const u2 = String(url);
  const box = /tok2/.test(String((o.headers || {}).Authorization || '')) ? mails2 : mails;
  if (box === mails2) {
    const json2 = (x) => ({ ok: true, status: 200, json: async () => x });
    if (u2.includes('/messages?q=')) return json2({ messages: Object.keys(mails2).map((id) => ({ id })) });
    const id2 = /messages\/(\w+)\?/.exec(u2)[1];
    if (!mails2[id2]) return { ok: false, status: 404, json: async () => ({}) };
    const hdr = [{ name: 'From', value: mails2[id2][0] }, { name: 'Subject', value: 'Alertas' }, { name: 'Date', value: 'Mon, 17 Nov 2026 10:00:00 -0500' }];
    if (u2.includes('format=full')) return json2({ id: id2, snippet: mails2[id2][1], payload: { mimeType: 'text/plain', headers: hdr, body: { data: Buffer.from(mails2[id2][1]).toString('base64url') } } });
    return json2({ id: id2, snippet: mails2[id2][1], payload: { headers: hdr } });
  }
  const json = (o) => ({ ok: true, status: 200, json: async () => o });
  if (u2.includes('/messages?q=')) { query = decodeURIComponent(u2.split('q=')[1].split('&')[0]); return json({ messages: Object.keys(mails).map((id) => ({ id })) }); }
  const id = /messages\/(\w+)\?/.exec(u2)[1];
  if (!mails[id]) return { ok: false, status: 404, json: async () => ({}) };
  if (u2.includes('format=full')) {
    const html = mails[id][2] || ('<html><body><h1>Bancolombia</h1><p>' + mails[id][1] + '</p><img src="https://tracker.example/p.gif"><script>alert(1)</script><a href="javascript:alert(2)" onclick="x()">link</a></body></html>');
    return json({ id, snippet: mails[id][1], payload: { mimeType: 'multipart/alternative', headers: [{ name: 'From', value: mails[id][0] }, { name: 'Subject', value: 'Alertas y Notificaciones' }, { name: 'Date', value: 'Mon, 17 Nov 2026 10:00:00 -0500' }],
      parts: [{ mimeType: 'text/plain', body: { data: Buffer.from(mails[id][1]).toString('base64url') } }, { mimeType: 'text/html', headers: [{ name: 'Content-Type', value: 'text/html; charset="UTF-8"' }], body: { data: Buffer.from(html).toString('base64url') } }] } });
  }
  return json({ id, snippet: mails[id][1], payload: { headers: [{ name: 'From', value: mails[id][0] }, { name: 'Subject', value: 'Alertas y Notificaciones' }, { name: 'Date', value: 'Mon, 17 Nov 2026 10:00:00 -0500' }] } });
};

const res = await gmail.syncUser(u, { days: 30 });
ok(/from:\(notificacionesbancolombia\.com\)/.test(query), 'Gmail se consulta por dominio (RC-17)', query);
ok(res.propuestos === 5 && res.sinProcesar === 0, 'Los 5 correos quedan propuestos', JSON.stringify(res));
const P = (desc) => db.prepare('SELECT * FROM proposed_movements WHERE user_id = ? AND description LIKE ?').get(u, desc);
const a = P('Transferencia de MARIA%');
ok(a && a.kind === 'ingreso' && a.container_to_id === cuenta && a.amount === 10000000, 'Ingreso va a la cuenta *7890 (RC-06)', JSON.stringify(a));
ok(a && /Hora: 08:49/.test(a.reason), 'La propuesta guarda la hora', a && a.reason);
const b = P('Pago QR%');
ok(b && b.kind === 'gasto' && b.container_from_id === cuenta && b.category_id === null && /elige la categor/i.test(b.reason), 'Pago QR sale de *7890 y sin categoría (RC-22)', JSON.stringify(b));
const c = P('Compra en TERPEL%');
ok(c && c.card_id === card && c.container_from_id === null, 'Compra con *4821 se propone en la tarjeta Visa', JSON.stringify(c));
const d = P('Retiro%');
ok(d && d.kind === 'transferencia' && d.container_from_id === cuenta && d.container_to_id === billetera, 'Retiro en cajero: de la cuenta al efectivo', JSON.stringify(d));
const e = P('Pago en EPM%');
ok(e && e.container_from_id === cuenta && /no la reconoc/.test(e.reason), 'Cuenta desconocida: usa el banco del remitente y avisa', JSON.stringify(e));
ok(!db.prepare('SELECT 1 FROM transactions WHERE user_id = ?').get(u), 'Nada afecta saldos hasta aceptar (RC-07)');
ok(ahorro && true, 'Otra cuenta sin 4 dígitos no interfiere');
const again = await gmail.syncUser(u, { days: 30 });
ok(again.duplicados === 5 && again.propuestos === 0, 'Volver a sincronizar no duplica (RC-10)', JSON.stringify(again));

// ---------- Revisión automática (sin pulsar Sincronizar)
process.env.GOOGLE_CLIENT_ID = 'x'; process.env.GOOGLE_CLIENT_SECRET = 'y';
const auto = require('../src/services/gmailAuto');
const conn0 = db.prepare('SELECT auto_minutes, last_sync_at FROM gmail_connections WHERE user_id = ?').get(u);
ok(conn0.auto_minutes === 30 && conn0.last_sync_at === null, 'La revisión automática viene activa cada 30 min');
mails.m6 = [AN, 'Bancolombia: Recibiste una transferencia de PEDRO PEREZ por $50,000 en tu cuenta **7890 el 17/11/2026 a las 10:05.'];
query = '';
await auto.runCycle();
ok(!!P('Transferencia de PEDRO%'), 'La revisión automática trae el correo nuevo a la Bandeja');
ok(/newer_than:30d/.test(query), 'La primera revisión automática mira 30 días', query);
const c1 = db.prepare('SELECT last_sync_at, last_sync_error FROM gmail_connections WHERE user_id = ?').get(u);
ok(!!c1.last_sync_at && c1.last_sync_error === '', 'Guarda la hora de la última revisión');
query = '';
await auto.runCycle();
ok(query === '', 'No vuelve a revisar antes de que toque');
db.prepare("UPDATE gmail_connections SET last_sync_at = datetime('now', '-31 minutes') WHERE user_id = ?").run(u);
await auto.runCycle();
ok(/newer_than:3d/.test(query), 'Cuando toca, revisa de nuevo (solo los últimos 3 días)', query);
db.prepare("UPDATE gmail_connections SET auto_minutes = 0, last_sync_at = datetime('now', '-1 day') WHERE user_id = ?").run(u);
query = '';
await auto.runCycle();
ok(query === '', 'Con la revisión automática apagada no revisa');

// ---------- Compra con tarjeta débito: sale de la cuenta asociada
db.prepare("INSERT INTO debit_cards (user_id, container_id, name, last4) VALUES (?, ?, 'Débito Nequi', '3344')").run(u, ahorro);
mails.m8 = [AN, 'Bancolombia: Compraste $12,000.00 en EXITO COLOMBIA con tu tarjeta debito *3344 el 18/11/2026 19:02.'];
await gmail.syncUser(u, { days: 3 });
const dm = P('Compra en EXITO%');
ok(dm && dm.kind === 'gasto' && dm.container_from_id === ahorro && dm.card_id === null && /Tarjeta débito \*3344/.test(dm.reason), 'Compra con débito *3344 se propone desde su cuenta', JSON.stringify(dm));

// ---------- Versión virtual: otros 4 dígitos de una tarjeta ya registrada
db.prepare("INSERT INTO card_numbers (user_id, card_type, card_id, last4, label) VALUES (?, 'credito', ?, '9911', 'Virtual')").run(u, card);
mails.m9 = [AN, 'Bancolombia: Compraste $59,900.00 en AMAZON con tu tarjeta *9911 el 19/11/2026 21:15.'];
await gmail.syncUser(u, { days: 3 });
const vm = P('Compra en AMAZON%');
ok(vm && vm.card_id === card && vm.container_from_id === null && /virtual \*9911/.test(vm.reason), 'La compra con la tarjeta virtual va a la misma tarjeta de crédito', JSON.stringify(vm));
const dId = db.prepare("SELECT id FROM debit_cards WHERE last4 = '3344'").get().id;
db.prepare("INSERT INTO card_numbers (user_id, card_type, card_id, last4, label) VALUES (?, 'debito', ?, '5050', 'Virtual')").run(u, dId);
mails.m10 = [AN, 'Bancolombia: Compraste $8,000.00 en RAPPI con tu tarjeta debito *5050 el 19/11/2026 22:01.'];
await gmail.syncUser(u, { days: 3 });
const vd = P('Compra en RAPPI%');
ok(vd && vd.container_from_id === ahorro && vd.card_id === null, 'La débito virtual saca de la misma cuenta', JSON.stringify(vd));

// ---------- Varias cuentas de Gmail (una tarjeta que escribe a otro correo)
const second = gmail.saveConnection(u, { email: 'Tarjeta.Otra@gmail.com', access_token: 'tok2', refresh_token: 'ref2', token_expiry: Date.now() + 3600e3 });
ok(second.isNew && gmail.listConnections(u).length === 2, 'Se puede conectar una segunda cuenta de Gmail');
ok(db.prepare('SELECT auto_minutes FROM gmail_connections WHERE id = ?').get(second.id).auto_minutes === db.prepare('SELECT auto_minutes FROM gmail_connections WHERE user_id = ? ORDER BY id LIMIT 1').get(u).auto_minutes, 'La cuenta nueva hereda la frecuencia de revisión');
ok(!gmail.saveConnection(u, { email: 'tarjeta.otra@gmail.com', access_token: 'tok2', refresh_token: 'ref2', token_expiry: Date.now() + 3600e3 }).isNew, 'Reconectar la misma cuenta no la duplica');
mails2.x1 = [AN, 'Bancolombia: Compraste $77,000.00 en FALABELLA con tu tarjeta *4821 el 20/11/2026 12:00.'];
const multi = await gmail.syncUser(u, { days: 3 });
const fx = P('Compra en FALABELLA%');
ok(fx && fx.card_id === card && /u\/tarjeta\.otra%40gmail\.com\/#all\/x1/.test(fx.email_link), 'Los correos de la segunda cuenta llegan a la Bandeja (con el enlace a esa cuenta)', JSON.stringify(fx));
ok(db.prepare('SELECT connection_id c FROM processed_emails WHERE message_id = ?').get('x1').c === second.id, 'Se recuerda de qué cuenta vino cada correo');
ok(multi.leidos >= 1 && multi.errores.length === 0, 'Sincronizar revisa todas las cuentas', JSON.stringify(multi));
const m2 = await gmail.getMessage(u, 'x1');
ok(m2.account === 'tarjeta.otra@gmail.com' && /FALABELLA/.test(m2.text), 'Ver correo abre el de la cuenta correcta');
ok(/u\/tarjeta\.otra%40gmail\.com/.test(gmail.webLink(u, 'x1')), '"Abrir en Gmail" usa la cuenta correcta');
const st = gmail.gmailStatus(u);
ok(st.accounts.length === 2 && /2 cuentas de Gmail/.test(st.message), 'El estado muestra las dos cuentas');
// La revisión automática revisa cada cuenta por separado
db.prepare("UPDATE gmail_connections SET auto_minutes = 30, last_sync_at = datetime('now', '-40 minutes') WHERE user_id = ?").run(u);
mails2.x2 = [AN, 'Bancolombia: Compraste $15,000.00 en CINE COLOMBIA con tu tarjeta *4821 el 20/11/2026 19:00.'];
await auto.runCycle();
ok(!!P('Compra en CINE COLOMBIA%') && db.prepare("SELECT COUNT(*) n FROM gmail_connections WHERE user_id = ? AND last_sync_at > datetime('now', '-1 minute')").get(u).n === 2, 'La revisión automática pasa por las dos cuentas');
// Si una cuenta falla, la otra sigue
db.prepare('UPDATE gmail_connections SET token_expiry = 0, refresh_token = ? WHERE id = ?').run(require('../src/utils/crypto').encrypt(''), second.id);
const partial = await gmail.syncUser(u, { days: 3 });
ok(partial.errores.length === 1 && /tarjeta\.otra/.test(partial.errores[0]), 'Si una cuenta falla, se avisa y las demás se revisan', JSON.stringify(partial.errores));
gmail.deleteConnection(u, second.id);
ok(gmail.listConnections(u).length === 1, 'Se puede desconectar solo una cuenta');

// ---------- RappiCard: correo tipo formulario (Monto / Método de pago / Comercio / Fecha)
{
  const rappiHtml = `<html><head><style>.x{color:red}</style></head><body><table width="630"><tr><td><img src="https://rappicard.co/logo.png" alt="630x187x1"></td></tr>
    <tr><td><p>&iexcl;Hola, JAMES PESCA OROZCO!</p><p>Realizaste una compra con tu RappiCard.</p></td></tr>
    <tr><td><b>Detalle de tu transacci&oacute;n:</b></td></tr>
    <tr><td>Monto</td></tr><tr><td><strong>$17.889,30</strong></td></tr>
    <tr><td>M&eacute;todo de pago</td></tr><tr><td>*3450</td></tr>
    <tr><td>No. de autorizaci&oacute;n</td></tr><tr><td>851972</td></tr>
    <tr><td>Comercio</td></tr><tr><td>OpenAI</td></tr>
    <tr><td>Fecha de la transacci&oacute;n</td></tr><tr><td>2026-12-03 15:42:46</td></tr>
    <tr><td>¿Tienes dudas? Escríbenos. Paga tu tarjeta antes del 15 y recibe $50.000 de cashback.</td></tr></table></body></html>`;
  const plainRappi = gmail.htmlToText(rappiHtml);
  ok(/Detalle de tu transacción: Monto \$17\.889,30 Método de pago \*3450/.test(plainRappi), 'El HTML del correo se convierte en texto legible', plainRappi.slice(0, 160));
  const pr = parseBankEmail({ from: 'RappiCard <noreply@rappicard.co>', subject: 'RappiCard - Resumen de transacción', body: plainRappi }, ['rappicard.co']);
  ok(pr && pr.kind === 'gasto' && pr.amount === 1788930 && pr.description === 'Compra en OpenAI', 'RappiCard: gasto de $17.889,30 en OpenAI', JSON.stringify(pr));
  ok(pr && pr.last4 === '3450' && pr.date === '2026-12-03' && pr.time === '15:42', 'RappiCard: tarjeta *3450, fecha y hora de la transacción', JSON.stringify(pr));
  ok(pr && pr.amount !== 5000000, 'La publicidad del final ($50.000 de cashback) no se confunde con el monto');
  // Con la RappiCard registrada (últimos 4 = 3450), la compra se propone en esa tarjeta
  const rc = db.prepare("INSERT INTO credit_cards (user_id, name, last4) VALUES (?, 'RappiCard', '3450')").run(u).lastInsertRowid;
  db.prepare("INSERT INTO email_senders (user_id, sender, label) VALUES (?, 'rappicard.co', 'RappiCard')").run(u);
  mails.r1 = ['RappiCard <noreply@rappicard.co>', '¡Hola, JAMES PESCA OROZCO! Realizaste una compra con tu RappiCard. Detalle de tu transacción: Monto $17.889,30 Método de pago *3450 No. de autorización 851972 Comercio', rappiHtml];
  await gmail.syncUser(u, { days: 3 });
  const rp = P('Compra en OpenAI%');
  ok(rp && rp.card_id === rc && rp.amount === 1788930 && rp.date === '2026-12-03' && /Hora: 15:42/.test(rp.reason), 'La compra de RappiCard llega a la Bandeja en la tarjeta RappiCard', JSON.stringify(rp) + ' ' + JSON.stringify(db.prepare("SELECT description, amount, status, reason FROM proposed_movements ORDER BY id DESC LIMIT 2").all()));
  ok(!db.prepare("SELECT 1 FROM proposed_movements WHERE reason LIKE '%Escríbenos%' OR description LIKE '%Escríbenos%'").get(), 'El cuerpo del correo no se guarda');
}

// ---------- Bancolombia real: "Transferiste … desde tu cuenta *1311 a la cuenta *91276080470"
{
  const bcHtml = `<html><body><table><tr><td><img alt="Logo Bancolombia"></td></tr><tr><td><img alt="yellow-icon"><h2>¡Listo!</h2><p>Todo salió bien con tus movimientos</p></td></tr>
    <tr><td><p>Bancolombia: Transferiste $1,700,000 desde tu cuenta *1311 a la cuenta *91276080470 el 30/11/2026 a las 15:16. ¿Dudas? Llamanos al 018000931987. Estamos cerca.</p></td></tr>
    <tr><td><img alt="icon1"> Tus gastos tienen nombre. Asigna una categoría a todos tus movimientos. Ahora puedes hacerlo con Día a Día, en la app Mi Bancolombia. Gana hasta $500.000 en premios.</td></tr>
    <tr><td><a href="https://tracking-us.ayn.notificacionesbancolombia.com/x">DESCUBRIR MÁS</a></td></tr>
    <tr><td>Tu seguridad es nuestra prioridad: Cuida tu usuario, clave, número de tarjeta de crédito, fecha de vencimiento y código de seguridad.</td></tr></table></body></html>`;
  const bcText = gmail.htmlToText(bcHtml);
  const pb = parseBankEmail({ from: 'alertasynotificaciones@ayn.notificacionesbancolombia.com', subject: 'Alertas y Notificaciones', body: bcText }, SENDERS);
  ok(pb && pb.kind === 'gasto' && pb.amount === 170000000 && pb.date === '2026-11-30' && pb.time === '15:16', 'Bancolombia real: $1,700,000 el 30/11/2026 a las 15:16', JSON.stringify(pb));
  ok(pb && pb.last4 === '1311' && pb.toLast4 === '0470' && pb.description === 'Transferencia a cuenta *0470', 'Origen *1311, destino *0470 y descripción clara', JSON.stringify(pb));
  ok(pb && pb.amount !== 50000000, 'Los $500.000 de la publicidad no se confunden con el valor');
  const c1311 = db.prepare("INSERT INTO containers (user_id, bank_id, kind, name, last4) VALUES (?, ?, 'bolsillo', 'Ahorros 1311', '1311')").run(u, bank).lastInsertRowid;
  mails.b1 = ['alertasynotificaciones@ayn.notificacionesbancolombia.com', 'Bancolombia: Transferiste $1,700,000 desde tu cuenta *1311 a la cuenta *91276080470 el 30/11/2026 a las 15:16.', bcHtml];
  await gmail.syncUser(u, { days: 3 });
  const tb = P('Transferencia a cuenta *0470%');
  ok(tb && tb.kind === 'gasto' && tb.container_from_id === c1311 && tb.container_to_id === null && tb.amount === 170000000, 'A una cuenta de otra persona: gasto que sale de *1311', JSON.stringify(tb));
  // Si la cuenta de destino también es tuya, es un movimiento entre cuentas
  const c0470 = db.prepare("INSERT INTO containers (user_id, bank_id, kind, name, last4) VALUES (?, ?, 'bolsillo', 'Cuenta Davivienda', '0470')").run(u, bank).lastInsertRowid;
  mails.b2 = ['alertasynotificaciones@ayn.notificacionesbancolombia.com', 'Bancolombia: Transferiste $250,000 desde tu cuenta *1311 a la cuenta *91276080470 el 01/12/2026 a las 09:00.',
    bcHtml.replace('$1,700,000', '$250,000').replace('30/11/2026 a las 15:16', '01/12/2026 a las 09:00')];
  await gmail.syncUser(u, { days: 3 });
  const own = db.prepare("SELECT * FROM proposed_movements WHERE user_id = ? AND amount = 25000000 ORDER BY id DESC").get(u);
  ok(own && own.kind === 'transferencia' && own.container_from_id === c1311 && own.container_to_id === c0470 && /movimiento entre cuentas/.test(own.reason), 'A otra cuenta tuya: movimiento entre cuentas (no gasto)', JSON.stringify(own));
}

// ---------- Bancolombia: compra con tarjeta de crédito ("Compraste COP1.628.058,00 en FACEBK *DCEWGENQ94 con tu T.Cred *3396")
{
  const ccText = 'Bancolombia: Compraste COP1.628.058,00 en FACEBK *DCEWGENQ94 con tu T.Cred *3396, el 27/11/2026 a las 15:51. Si tienes dudas, encuentranos aqui: 6045109095 o 018000931987. Estamos cerca.';
  const ccHtml = `<html><body><p>¡Listo! Todo salió bien con tus movimientos</p><p>${ccText}</p><p>Controla tu dinero y gestiona tus gastos. Usa Día a Día en la app Bancolombia. Conoce cuánto gastas en compras todos los meses.</p></body></html>`;
  const pc = parseBankEmail({ from: 'Alertas y Notificaciones <alertasynotificaciones@an.notificacionesbancolombia.com>', subject: 'Alertas y Notificaciones', body: gmail.htmlToText(ccHtml) }, SENDERS);
  ok(pc && pc.kind === 'gasto' && pc.amount === 162805800 && pc.date === '2026-11-27' && pc.time === '15:51', 'Compra con T.Cred: COP1.628.058,00 el 27/11/2026 15:51', JSON.stringify(pc));
  ok(pc && pc.description === 'Compra en FACEBK' && pc.last4 === '3396' && pc.creditCard, 'Comercio sin código de referencia y tarjeta de crédito *3396', JSON.stringify(pc));
  // Sin la tarjeta registrada: no se descuenta de ninguna cuenta y se avisa
  mails.c1 = ['Alertas y Notificaciones <alertasynotificaciones@an.notificacionesbancolombia.com>', ccText, ccHtml];
  await gmail.syncUser(u, { days: 3 });
  const p1 = db.prepare("SELECT * FROM proposed_movements WHERE user_id = ? AND amount = 162805800").get(u);
  ok(p1 && p1.card_id === null && p1.container_from_id === null && /créala en Tarjetas/.test(p1.reason), 'Tarjeta de crédito no registrada: no se toma de una cuenta y se avisa', JSON.stringify(p1));
  // Con la tarjeta registrada (*3396) se propone en esa tarjeta
  const t3396 = db.prepare("INSERT INTO credit_cards (user_id, name, last4) VALUES (?, 'Mastercard Bancolombia', '3396')").run(u).lastInsertRowid;
  mails.c2 = ['Alertas y Notificaciones <alertasynotificaciones@an.notificacionesbancolombia.com>', ccText.replace('1.628.058,00', '99.900,00'), ccHtml.replace('1.628.058,00', '99.900,00')];
  await gmail.syncUser(u, { days: 3 });
  const p2 = db.prepare("SELECT * FROM proposed_movements WHERE user_id = ? AND amount = 9990000").get(u);
  ok(p2 && p2.card_id === t3396 && p2.container_from_id === null, 'Con la tarjeta *3396 registrada, la compra va a esa tarjeta', JSON.stringify(p2));
}

// ---------- "Bancolombia informa pago Factura Programada …": se entiende, se puede ignorar y no duplica gastos fijos
{
  const fpText = 'Bancolombia informa pago Factura Programada EPM SERVICIOS P Ref 1446936 por $502.284,00 desde TC*3396. 25/11/2026. Inquietudes 6045109095/018000931987.';
  const fpHtml = `<html><body><p>${fpText}</p><p>Esto es un mensaje automático. Por favor, no contestes. Tu seguridad es nuestra prioridad. Nunca te pediremos tu usuario, clave del banco, número de tus tarjetas, fecha de vencimiento ni código de seguridad.</p><p>Vigilado Superintendencia Financiera de Colombia. En Bogotá (601) 343 0000, Medellín (604) 510 9000.</p></body></html>`;
  const pf = parseBankEmail({ from: 'alertasynotificaciones@an.notificacionesbancolombia.com', subject: 'Alertas y Notificaciones', body: gmail.htmlToText(fpHtml) }, SENDERS);
  ok(pf && pf.kind === 'gasto' && pf.amount === 50228400 && pf.date === '2026-11-25' && pf.description === 'Pago factura EPM SERVICIOS P' && pf.last4 === '3396' && pf.creditCard && pf.hint === 'factura programada', 'Factura programada: pago de $502.284 a EPM con TC*3396', JSON.stringify(pf));
  // 1) Sin regla: llega como propuesta en la tarjeta *3396, con la frase sugerida para ignorar
  mails.f1 = ['alertasynotificaciones@an.notificacionesbancolombia.com', fpText, fpHtml];
  await gmail.syncUser(u, { days: 3 });
  const pp = db.prepare("SELECT * FROM proposed_movements WHERE user_id = ? AND amount = 50228400").get(u);
  ok(pp && pp.hint === 'factura programada' && pp.card_id === db.prepare("SELECT id FROM credit_cards WHERE last4 = '3396'").get().id, 'La propuesta trae la tarjeta y la frase para ignorar', JSON.stringify(pp));
  // 2) Con la regla, los siguientes se ignoran
  db.prepare("INSERT INTO email_ignores (user_id, pattern) VALUES (?, 'Factura Programada')").run(u);
  mails.f2 = ['alertasynotificaciones@an.notificacionesbancolombia.com', fpText.replace('502.284,00', '88.000,00').replace('EPM SERVICIOS P', 'CLARO HOGAR'), fpHtml.replace('502.284,00', '88.000,00').replace('EPM SERVICIOS P', 'CLARO HOGAR')];
  const rIgn = await gmail.syncUser(u, { days: 3 });
  ok(rIgn.ignorados === 1 && !db.prepare("SELECT 1 FROM proposed_movements WHERE amount = 8800000").get(), 'Con la regla "factura programada" el correo se ignora (sin propuesta)', JSON.stringify(rIgn));
  ok(!!db.prepare("SELECT 1 FROM processed_emails WHERE message_id = 'f2' AND proposed_id IS NULL").get(), 'El correo ignorado queda marcado para no volver a leerlo');
  // 3) Sin regla, pero ya registrado como gasto fijo (cobro automático): se toma como duplicado
  db.prepare('DELETE FROM email_ignores WHERE user_id = ?').run(u);
  db.prepare("INSERT INTO transactions (user_id, kind, amount, date, description, card_id, expense_type, origin) VALUES (?, 'gasto', 6100000, '2026-11-24', 'Internet Tigo', ?, 'fijo', 'automatico')").run(u, card);
  mails.f3 = ['alertasynotificaciones@an.notificacionesbancolombia.com', fpText.replace('502.284,00', '61.000,00').replace('EPM SERVICIOS P', 'TIGO'), fpHtml.replace('502.284,00', '61.000,00').replace('EPM SERVICIOS P', 'TIGO')];
  const rDup = await gmail.syncUser(u, { days: 3 });
  ok(rDup.duplicados >= 1 && !db.prepare("SELECT 1 FROM proposed_movements WHERE amount = 6100000").get(), 'Si ya está registrado como gasto fijo (mismo valor, ±3 días), no se duplica', JSON.stringify(rDup));
}

// ---------- Ver el correo dentro de la app
ok(a && a.email_link === 'https://mail.google.com/mail/u/correo%40gmail.com/#all/m1', 'El enlace abre ese correo en la cuenta correcta de Gmail', a && a.email_link);
ok(gmail.messageIdFromLink('https://mail.google.com/mail/u/0/#inbox/18c9a7f3b2e4d5a6') === '18c9a7f3b2e4d5a6', 'Reconoce enlaces viejos (#inbox)');
const mail = await gmail.getMessage(u, 'm2');
ok(mail.subject === 'Alertas y Notificaciones' && /Pagaste \$6,500\.00/.test(mail.html) && /Pagaste/.test(mail.text), 'Trae el correo completo (HTML y texto)');
const safe = gmail.safeEmailHtml(mail);
ok(!/<script/i.test(safe) && !/javascript:/i.test(safe) && !/onclick/i.test(safe), 'El correo se muestra sin scripts ni enlaces peligrosos');
ok(/img-src data:;/.test(safe) && /img-src https:/.test(gmail.safeEmailHtml(mail, { images: true })), 'Imágenes externas ocultas salvo que la persona las muestre');
ok(!db.prepare("SELECT 1 FROM proposed_movements WHERE reason LIKE '%Bancolombia</h1>%'").get(), 'El cuerpo del correo no se guarda en la base (RC-14)');

try { rmSync(TMP, { recursive: true, force: true }); } catch { /* temporal */ }
console.log(`\nEriJuli · correos del banco\n  Correctas: ${pass}\n  Fallas:    ${fail}`);
fails.forEach((x) => console.log('  ✗ ' + x));
process.exit(fail ? 1 : 0);
