'use strict';
// n8n sohbet workflow'unun (02_Kirman_Sohbet.json) aynı adımlarını Node.js içinde çalıştırır.
// Web arayüzü bu modülü kullanır; doğrulama mantığı src/rag.cjs ile ortaktır.
const R = require('./rag.cjs');

class ServiceError extends Error {
  constructor(message, status = 502) { super(message); this.status = status; }
}

function settings(env = process.env) {
  const trim = (v, d) => String(v || d).replace(/\/+$/u, '');
  return {...R.CONFIG,
    // Arayüz Windows üzerinde çalışır; Docker içindeki adresler yerine localhost kullanılır.
    ollama_url: trim(env.OLLAMA_URL, 'http://127.0.0.1:11434'),
    qdrant_url: trim(env.QDRANT_URL, 'http://127.0.0.1:6333')};
}

async function callJson(fetchImpl, service, url, {method = 'GET', body, timeoutMs = 600000} = {}) {
  let res;
  try {
    res = await fetchImpl(url, {method, signal: AbortSignal.timeout(timeoutMs),
      headers: body === undefined ? undefined : {'content-type': 'application/json'},
      body: body === undefined ? undefined : JSON.stringify(body)});
  } catch (e) {
    const reason = e?.name === 'TimeoutError' ? 'zaman aşımına uğradı' : 'bağlantı kurulamadı';
    throw new ServiceError(`${service} ${reason} (${new URL(url).origin}). Servisin açık olduğunu kontrol edin.`);
  }
  const text = await res.text();
  let data = null;
  try { data = text ? JSON.parse(text) : null; } catch { /* JSON olmayan yanıt */ }
  if (!res.ok) {
    const detail = data?.status?.error || data?.error || text.slice(0, 200);
    const err = new ServiceError(`${service} HTTP ${res.status}: ${detail}`);
    err.httpStatus = res.status;
    throw err;
  }
  return data;
}

const collectionUrl = c => `${c.qdrant_url}/collections/${encodeURIComponent(c.collection)}`;

async function askQuestion(question, {config = settings(), fetchImpl = fetch} = {}) {
  const t0 = Date.now(), timings = {};
  const lap = name => { timings[name] = Date.now() - t0 - Object.values(timings).reduce((a, b) => a + b, 0); };
  let q;
  try { q = R.prepareQuestion({chatInput: question}, config); }
  catch (e) { throw new ServiceError(e.message, 400); }

  const embedding = await callJson(fetchImpl, 'Ollama', config.ollama_url + '/api/embed',
    {method: 'POST', body: q.embedding_request});
  lap('embedding');
  let found;
  try {
    found = await callJson(fetchImpl, 'Qdrant', collectionUrl(config) + '/points/query',
      {method: 'POST', body: R.queryRequest(embedding, q), timeoutMs: 60000});
  } catch (e) {
    if (e.httpStatus === 404) throw new ServiceError('Qdrant koleksiyonu bulunamadı. Önce Kurulum.ps1 ve indeksleme workflow\'unu çalıştırın.');
    throw e;
  }
  lap('search');
  const prepared = R.prepareContext(found, q);
  let result;
  if (!prepared.retrieved.length) {
    result = R.renderAnswer({}, prepared);
  } else {
    const chat = await callJson(fetchImpl, 'Ollama', config.ollama_url + '/api/chat',
      {method: 'POST', body: prepared.chat_request});
    result = R.renderAnswer(chat, prepared);
  }
  lap('generation');
  return {
    question: q.question,
    answer: result.answer ?? result.output,
    answerable: result.answerable,
    validation_error: result.validation_error === true,
    used_sources: result.used_sources,
    retrieved: prepared.retrieved.map(p => ({label: p.label, score: p.score,
      source_title: p.source_title, source_url: p.source_url, text: p.text})),
    timings_ms: {...timings, total: Date.now() - t0},
  };
}

async function getStatus({config = settings(), fetchImpl = fetch} = {}) {
  const required = [config.chat_model, config.embedding_model];
  const ollama = callJson(fetchImpl, 'Ollama', config.ollama_url + '/api/tags', {timeoutMs: 5000})
    .then(d => {
      const names = (d?.models ?? []).map(m => m.name);
      const missing = required.filter(m => !names.includes(m));
      return {ok: missing.length === 0, missing_models: missing,
        error: missing.length ? 'Eksik model: ollama pull ' + missing.join(' / ollama pull ') : null};
    }, e => ({ok: false, missing_models: [], error: e.message}));
  const qdrant = (async () => {
    try {
      const info = await callJson(fetchImpl, 'Qdrant', collectionUrl(config), {timeoutMs: 5000});
      const vectors = info?.result?.config?.params?.vectors;
      if (vectors?.size !== config.dimensions || vectors?.distance !== 'Cosine')
        return {ok: false, chunk_count: 0, error: 'Koleksiyon ayarları farklı (768 / Cosine bekleniyor).'};
      const count = await callJson(fetchImpl, 'Qdrant', collectionUrl(config) + '/points/count',
        {method: 'POST', timeoutMs: 5000, body: {exact: true, filter: {must: [{key: 'dataset', match: {value: config.dataset}}]}}});
      const n = count?.result?.count ?? 0;
      return {ok: n > 0, chunk_count: n, error: n > 0 ? null : 'Koleksiyon boş. İndeksleme workflow\'unu çalıştırın.'};
    } catch (e) {
      return {ok: false, chunk_count: 0, error: e.httpStatus === 404
        ? 'Koleksiyon yok. Kurulum.ps1 ve indeksleme workflow\'unu çalıştırın.' : e.message};
    }
  })();
  const [o, qd] = await Promise.all([ollama, qdrant]);
  return {ollama: o, qdrant: qd, config: {company: config.company, chat_model: config.chat_model,
    embedding_model: config.embedding_model, collection: config.collection, top_k: config.top_k,
    sources: R.SOURCES.map(s => ({title: s.title, url: s.url}))}};
}

module.exports = {ServiceError, settings, callJson, askQuestion, getStatus};
