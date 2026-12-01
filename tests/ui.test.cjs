const test = require('node:test');
const assert = require('node:assert/strict');
const R = require('../src/rag.cjs');
const P = require('../src/pipeline.cjs');
const {createServer} = require('../src/server.cjs');
const V = () => Array.from({length:768},(_,i)=>i===0?1:0);
const config = P.settings({});
const SRC = R.SOURCES[1];
const TEXT = 'Rezervasyon tamamlandıktan sonra e-posta yoluyla onay belgesi gönderilir.';
const json = (data, status=200) => new Response(JSON.stringify(data), {status, headers:{'content-type':'application/json'}});
function fakeFetch({points, chat, qdrantStatus=200, down=false}={}) {
  const calls = [];
  const f = async (url, opts={}) => {
    calls.push(url); if (down) throw new TypeError('fetch failed');
    const body = opts.body ? JSON.parse(opts.body) : null;
    if (url.endsWith('/api/embed')) return json({embeddings:[V()]});
    if (url.endsWith('/api/tags')) return json({models:[{name:config.chat_model},{name:config.embedding_model}]});
    if (url.endsWith('/points/query')) { assert.equal(body.limit, config.top_k); return qdrantStatus===200 ? json({result:{points}}) : json({status:{error:'Not found'}}, qdrantStatus); }
    if (url.endsWith('/points/count')) return json({result:{count:12}});
    if (url.endsWith('/collections/'+config.collection)) return json({result:{config:{params:{vectors:{size:768,distance:'Cosine'}}}}});
    if (url.endsWith('/api/chat')) return json(chat);
    throw new Error('unexpected '+url);
  };
  f.calls = calls; return f;
}
const point = {id:200001, score:.81, payload:{text:TEXT, dataset:config.dataset, embedding_model:config.embedding_model, source_id:SRC.source_id, source_title:SRC.title, source_url:SRC.url}};
const modelReply = (answerable, answer, citations) => ({done:true, done_reason:'stop', message:{content:JSON.stringify({answerable, answer, citations})}});

test('settings default to localhost services for the host-side UI',()=>{
 assert.equal(config.ollama_url,'http://127.0.0.1:11434');assert.equal(config.qdrant_url,'http://127.0.0.1:6333');
 assert.equal(P.settings({OLLAMA_URL:'http://x:1/'}).ollama_url,'http://x:1');
});
test('pipeline returns grounded answer, sources and retrieved chunks',async()=>{
 const f = fakeFetch({points:[point], chat:modelReply(true,'Onay belgesi e-posta ile gönderilir.',[{chunk:1,quote:'e-posta yoluyla onay belgesi gönderilir.'}])});
 const r = await P.askQuestion('Onay nasıl gönderilir?',{config, fetchImpl:f});
 assert.equal(r.answerable,true);assert.equal(r.answer,'Onay belgesi e-posta ile gönderilir.');
 assert.deepEqual(r.used_sources,[{title:SRC.title,url:SRC.url}]);assert.equal(r.retrieved[0].text,TEXT);
 assert.ok(r.timings_ms.total>=0);
});
test('pipeline skips the LLM when nothing is retrieved',async()=>{
 const f = fakeFetch({points:[]});
 const r = await P.askQuestion('Bütçe nedir?',{config, fetchImpl:f});
 assert.equal(r.answer,R.UNKNOWN);assert.ok(!f.calls.some(u=>u.endsWith('/api/chat')));
});
test('pipeline reports missing collection and unreachable services clearly',async()=>{
 await assert.rejects(P.askQuestion('Soru?',{config, fetchImpl:fakeFetch({qdrantStatus:404})}),/koleksiyonu bulunamadı/);
 await assert.rejects(P.askQuestion('Soru?',{config, fetchImpl:fakeFetch({down:true})}),/Ollama bağlantı kurulamadı/);
 await assert.rejects(P.askQuestion('  ',{config, fetchImpl:fakeFetch()}),e=>e.status===400);
});
test('status reports models and indexed chunk count',async()=>{
 const s = await P.getStatus({config, fetchImpl:fakeFetch()});
 assert.equal(s.ollama.ok,true);assert.equal(s.qdrant.ok,true);assert.equal(s.qdrant.chunk_count,12);
 const d = await P.getStatus({config, fetchImpl:fakeFetch({down:true})});
 assert.equal(d.ollama.ok,false);assert.equal(d.qdrant.ok,false);
});
test('HTTP server serves UI, answers chat and blocks cross-origin posts',async()=>{
 const server = createServer({config, fetchImpl:fakeFetch({points:[point], chat:modelReply(false,'x',[])})});
 await new Promise(r=>server.listen(0,'127.0.0.1',r));
 const base = 'http://127.0.0.1:'+server.address().port;
 try {
  const page = await fetch(base+'/');assert.equal(page.status,200);assert.match(await page.text(),/Şirket Bilgi Asistanı/);
  const ok = await fetch(base+'/api/chat',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({question:'Fiyat?'})});
  assert.equal(ok.status,200);assert.equal((await ok.json()).answer,R.UNKNOWN);
  const bad = await fetch(base+'/api/chat',{method:'POST',headers:{'content-type':'application/json',origin:'https://evil.example'},body:'{}'});
  assert.equal(bad.status,403);
  const empty = await fetch(base+'/api/chat',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({question:''})});
  assert.equal(empty.status,400);
  assert.equal((await fetch(base+'/api/status')).status,200);
 } finally { server.close(); }
});
