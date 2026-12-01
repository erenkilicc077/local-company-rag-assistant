'use strict';
// Bağımlılıksız yerel web arayüzü sunucusu:  npm start  →  http://127.0.0.1:3000
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const P = require('./pipeline.cjs');

const INDEX = path.join(__dirname, '..', 'ui', 'index.html');
const MAX_BODY = 16 * 1024;

function send(res, status, body, type = 'application/json; charset=utf-8') {
  res.writeHead(status, {'content-type': type, 'cache-control': 'no-store',
    'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer'});
  res.end(typeof body === 'string' ? body : JSON.stringify(body));
}

function readJson(req) {
  return new Promise((resolve, reject) => {
    let size = 0; const parts = [];
    req.on('data', d => {
      size += d.length;
      if (size > MAX_BODY) { reject(new P.ServiceError('İstek çok büyük.', 413)); req.destroy(); }
      else parts.push(d);
    });
    req.on('end', () => {
      try { resolve(JSON.parse(Buffer.concat(parts).toString('utf8') || '{}')); }
      catch { reject(new P.ServiceError('Geçersiz JSON.', 400)); }
    });
    req.on('error', reject);
  });
}

function createServer({config = P.settings(), fetchImpl = fetch} = {}) {
  // Yerel model aynı anda tek soruyu işlesin; sonraki sorular sıraya girer.
  let queue = Promise.resolve();
  return http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://localhost');
    try {
      if (req.method === 'GET' && url.pathname === '/') {
        return send(res, 200, fs.readFileSync(INDEX, 'utf8'), 'text/html; charset=utf-8');
      }
      if (req.method === 'GET' && url.pathname === '/api/status') {
        return send(res, 200, await P.getStatus({config, fetchImpl}));
      }
      if (req.method === 'POST' && url.pathname === '/api/chat') {
        // Başka sitelerin tarayıcı üzerinden bu yerel servise istek atmasını engelle.
        const origin = req.headers.origin;
        if (origin && new URL(origin).host !== req.headers.host) return send(res, 403, {error: 'İzin verilmeyen kaynak.'});
        if (!String(req.headers['content-type'] || '').startsWith('application/json'))
          return send(res, 415, {error: 'application/json bekleniyor.'});
        const body = await readJson(req);
        const job = queue.then(() => P.askQuestion(body.question, {config, fetchImpl}));
        queue = job.catch(() => {});
        return send(res, 200, await job);
      }
      send(res, 404, {error: 'Bulunamadı.'});
    } catch (e) {
      const status = e instanceof P.ServiceError ? e.status : 502;
      if (!res.headersSent) send(res, status, {error: e.message || 'Beklenmeyen hata.'});
    }
  });
}

if (require.main === module) {
  const port = Number(process.env.PORT || 3000), host = process.env.HOST || '127.0.0.1';
  const config = P.settings();
  createServer({config}).listen(port, host, () => {
    console.log(`Arayüz hazır: http://${host}:${port}`);
    console.log(`Ollama: ${config.ollama_url} | Qdrant: ${config.qdrant_url} | Koleksiyon: ${config.collection}`);
  });
}

module.exports = {createServer};
