'use strict';
/**
 * Compresión sin dependencias (zlib de Node):
 * - Páginas HTML y JSON: gzip al vuelo (un HTML de 25 KB queda en ~5 KB).
 * - CSS, JS, SVG y manifest: brotli/gzip una sola vez y guardados en memoria.
 */
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

const TYPES = { '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.svg': 'image/svg+xml', '.webmanifest': 'application/manifest+json' };
const cache = new Map(); // ruta -> { mtime, raw, br, gz }

function pickEncoding(req) {
  const ae = String(req.headers['accept-encoding'] || '');
  return /\bbr\b/.test(ae) ? 'br' : /\bgzip\b/.test(ae) ? 'gzip' : null;
}

/** Archivos estáticos de texto comprimidos y en memoria. Los que llevan ?v= se guardan un año en el navegador. */
function staticText(root) {
  return (req, res, next) => {
    if (req.method !== 'GET' && req.method !== 'HEAD') return next();
    const ext = path.extname(req.path);
    if (!TYPES[ext] || req.path.includes('..')) return next();
    const enc = pickEncoding(req);
    if (!enc) return next();
    const file = path.join(root, req.path);
    let st;
    try { st = fs.statSync(file); } catch { return next(); }
    if (!st.isFile()) return next();
    let entry = cache.get(file);
    if (!entry || entry.mtime !== st.mtimeMs) {
      const raw = fs.readFileSync(file);
      entry = {
        mtime: st.mtimeMs,
        br: zlib.brotliCompressSync(raw, { params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 11 } }),
        gz: zlib.gzipSync(raw, { level: 9 }),
        etag: `"${st.size.toString(16)}-${Math.floor(st.mtimeMs).toString(16)}"`,
      };
      cache.set(file, entry);
    }
    const versioned = 'v' in req.query;
    res.set({
      'Content-Type': TYPES[ext],
      'Content-Encoding': enc,
      Vary: 'Accept-Encoding',
      ETag: entry.etag + (enc === 'br' ? '-br' : '-gz'),
      'Cache-Control': /sw\.js$|\.webmanifest$/.test(req.path) ? 'no-cache' : versioned ? 'public, max-age=31536000, immutable' : 'public, max-age=86400',
    });
    if (req.headers['if-none-match'] === res.get('ETag')) return res.status(304).end();
    const body = enc === 'br' ? entry.br : entry.gz;
    res.set('Content-Length', String(body.length));
    return req.method === 'HEAD' ? res.end() : res.end(body);
  };
}

/** Comprime las respuestas HTML/JSON que arma la app (res.send con texto). */
function dynamic() {
  return (req, res, next) => {
    const enc = pickEncoding(req);
    if (!enc) return next();
    const send = res.send.bind(res);
    res.send = (body) => {
      const type = String(res.get('Content-Type') || '');
      const isText = typeof body === 'string' || (body && typeof body === 'object' && !Buffer.isBuffer(body));
      if (!isText || res.get('Content-Encoding') || (type && !/html|json|text\/plain|csv/.test(type))) return send(body);
      if (typeof body === 'object') { if (!type) res.type('json'); body = JSON.stringify(body); }
      if (Buffer.byteLength(body) < 1024) return send(body);
      if (!type) res.type('html');
      const out = enc === 'br'
        ? zlib.brotliCompressSync(body, { params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 4 } })
        : zlib.gzipSync(body, { level: 6 });
      res.set('Content-Encoding', enc);
      res.vary('Accept-Encoding');
      res.removeHeader('Content-Length');
      return send(out);
    };
    next();
  };
}

module.exports = { staticText, dynamic };
