// Logic tests for the calendar sync engine, run in Node against a fake Google.
//   node tests/gcal-sync.test.mjs index.html tests/gmock.js
// When given index.html the engine block is cut out of the shipped file, so the
// tests exercise exactly what the app runs.
import fs from 'node:fs';
import vm from 'node:vm';

const [, , srcPath, mockPath] = process.argv;
let src = fs.readFileSync(srcPath, 'utf8');
if (/\.html$/.test(srcPath)) {
  const a = src.indexOf('// Module-level Google token.');
  const b = src.indexOf('async function uploadFileToDrive(');
  if (a < 0 || b < 0 || b < a) throw new Error('engine block not found in ' + srcPath);
  src = src.slice(a, b);
}
const mockSrc = fs.readFileSync(mockPath, 'utf8');

function makeWorld() {
  const store = new Map();
  const timers = [];           // engine timers are captured, not fired
  const listeners = {};
  const ctx = {
    console, Date, JSON, Math, Promise, Set, Map, Object, Array, String, Number, Error, TypeError, Uint8Array, URL, Response, AbortController,
    encodeURIComponent, decodeURIComponent, isNaN, parseInt,
    location: { protocol: 'http:' },
    localStorage: {
      getItem: k => (store.has(k) ? store.get(k) : null),
      setItem: (k, v) => { store.set(k, String(v)); },
      removeItem: k => { store.delete(k); },
    },
    navigator: { onLine: true },
    setTimeout: (fn, ms) => {
      if (ms === 220) return setTimeout(fn, 1);                // the pacing pause, shortened
      if (ms > 0 && ms < 500) return setTimeout(fn, ms);       // the fake server's own delays are real
      const t = { fn, ms, id: timers.length + 1, live: true }; timers.push(t); return t;
    },
    clearTimeout: t => { if (t && typeof t === 'object' && 'live' in t) t.live = false; else clearTimeout(t); },
    fetch: async () => { throw new TypeError('no network in tests'); },
  };
  ctx.document = { visibilityState: 'visible', querySelector: () => null, createElement: () => ({ setAttribute() {}, remove() {} }), head: { appendChild() {} } };
  ctx.window = ctx;
  ctx.crypto = globalThis.crypto;
  ctx.addEventListener = (ev, fn) => { (listeners[ev] = listeners[ev] || []).push(fn); };
  ctx.removeEventListener = (ev, fn) => { listeners[ev] = (listeners[ev] || []).filter(f => f !== fn); };
  vm.createContext(ctx);
  // the handful of app helpers the engine leans on
  vm.runInContext(`
    const COLORS=['#D50000','#039BE5'];
    const GCAL_COLORS=[{hex:'#D50000',gcal:'11'},{hex:'#039BE5',gcal:'7'}];
    const gcalColor = hex => GCAL_COLORS.find(c=>c.hex.toLowerCase()===String(hex||'').toLowerCase());
    function nearestColor(h){ return COLORS[0]; }
    function findJob(jobs,id){ return jobs.find(j=>j.id===id)||null; }
    function activeGcid(){ return 'client.apps.googleusercontent.com'; }
    const todayS = () => '2026-11-29';
    let __confirmAnswer = true, __confirmAsked = [];
    let __asks = [], __cfg = null;
    window.google = { accounts: { oauth2: { initTokenClient: cfg => ({ requestAccessToken: o => { __asks.push({ hint: cfg.login_hint, prompt: o && o.prompt }); __cfg = cfg; } }) } } };
    function confirm(m){ __confirmAsked.push(m); return __confirmAnswer; }
  `, ctx);
  vm.runInContext(mockSrc, ctx);
  vm.runInContext(src, ctx);
  vm.runInContext(`
    // stands in for App: the setter writes through storage the way useLS does
    _gcalSetShifts = fn => { const cur=lsJson('sw_shifts',[]); localStorage.setItem('sw_shifts',JSON.stringify(fn(cur))); };
    _gcalAuto = true;
    const T = {
      shifts: () => lsJson('sw_shifts',[]),
      setShifts: a => localStorage.setItem('sw_shifts',JSON.stringify(a)),
      shift: id => lsJson('sw_shifts',[]).find(s=>s.id===id),
      patchShift: (id,p) => T.setShifts(T.shifts().map(s=>s.id===id?{...s,...p}:s)),
      removeShift: id => { const b=T.shifts(), a=b.filter(x=>x.id!==id); T.setShifts(a); gcalNoteChange(b,a); },
      dirty: () => gcalDirty(), dels: () => gcalDelRead(), ui: () => ({..._gcalUi}),
      token: t => { _gToken=t; _gTokExp=t?Date.now()+3e6:0; },
    };
    localStorage.setItem('sw_jobs',JSON.stringify([{id:'j1',name:'אלפא',color:'#D50000',rateType:'daily',startTime:'08:00',endTime:'16:00'},{id:'j2',name:'בטא',color:'#039BE5',rateType:'hourly'}]));
    localStorage.setItem('sw_settings',JSON.stringify({gConnected:true,gcalAuto:true,gAccount:{email:'tester@example.com'}}));
    localStorage.setItem('sw_shifts','[]');
    T.token('fake-token');
  `, ctx);
  return { ctx, timers, listeners, run: code => vm.runInContext(code, ctx) };
}

const results = [];
async function test(name, fn) {
  const w = makeWorld();
  try { await fn(w); results.push({ name, ok: true }); }
  catch (e) { results.push({ name, ok: false, err: e && (e.stack || e.message) }); }
}
const eq = (a, b, msg) => { if (JSON.stringify(a) !== JSON.stringify(b)) throw new Error((msg || 'not equal') + ': got ' + JSON.stringify(a) + ', want ' + JSON.stringify(b)); };
const ok = (v, msg) => { if (!v) throw new Error(msg || 'expected truthy'); };
const sh = (id, date, extra) => JSON.stringify(Object.assign({ id, jobId: 'j1', date, startTime: '08:00', endTime: '16:00' }, extra || {}));
const sleep = ms => new Promise(r => setTimeout(r, ms));
// let the engine's own pending wake-ups go off, as the clock would, and wait for the run to end
async function fire(w) {
  const due = w.timers.filter(x => x.live);
  due.forEach(x => { x.live = false; x.fn(); });
  await sleep(5);
  while (w.run('_gcalBusy')) await sleep(5);
  return due.length;
}

await test('new shift creates one event with a reserved id and saves it on the shift', async w => {
  w.run(`T.setShifts([${sh('s1', '2026-12-01')}]); gcalMark(['s1'],1);`);
  await w.run(`gcalRun()`);
  const live = w.run(`__gmock.live()`);
  eq(live.length, 1, 'events'); ok(/^[a-v0-9]{5,}$/.test(live[0].id), 'id alphabet');
  eq(w.run(`T.shift('s1').gcalId`), live[0].id, 'gcalId saved');
  eq(w.run(`T.dirty()`), {}, 'dirty cleared');
  eq(live[0].summary, 'עבודה – אלפא'); eq(live[0].start.dateTime, '2026-12-01T08:00:00'); eq(live[0].colorId, '11');
  eq(w.run(`__gmock.count('POST')`), 1); eq(w.run(`T.ui().phase`), 'idle'); ok(w.run(`T.ui().flash`), 'flash set');
});

await test('editing a synced shift patches the same event, no new one', async w => {
  w.run(`T.setShifts([${sh('s1', '2026-12-01')}]); gcalMark(['s1'],1);`); await w.run(`gcalRun()`);
  const id = w.run(`T.shift('s1').gcalId`);
  w.run(`T.patchShift('s1',{startTime:'10:00',endTime:'18:00',date:'2026-12-02'}); gcalMark(['s1'],1);`); await w.run(`gcalRun()`);
  const live = w.run(`__gmock.live()`);
  eq(live.length, 1); eq(live[0].id, id); eq(live[0].start.dateTime, '2026-12-02T10:00:00'); eq(live[0].end.dateTime, '2026-12-02T18:00:00');
  eq(w.run(`__gmock.count('POST')`), 1); eq(w.run(`__gmock.count('PATCH')`), 1);
});

await test('overnight shift ends on the next day', async w => {
  w.run(`T.setShifts([${sh('s1', '2026-12-31', { startTime: '22:00', endTime: '06:00' })}]); gcalMark(['s1'],1);`); await w.run(`gcalRun()`);
  eq(w.run(`__gmock.live()[0].end.dateTime`), '2027-01-01T06:00:00');
});

await test('removing a shift deletes its event', async w => {
  w.run(`T.setShifts([${sh('s1', '2026-12-01')}]); gcalMark(['s1'],1);`); await w.run(`gcalRun()`);
  w.run(`T.removeShift('s1');`); await w.run(`gcalRun()`);
  eq(w.run(`__gmock.live().length`), 0); eq(w.run(`T.dels()`), []); eq(w.run(`__gmock.count('DELETE')`), 1);
});

await test('a create whose answer is lost is not sent twice as two events', async w => {
  w.run(`T.setShifts([${sh('s1', '2026-12-01')}]); gcalMark(['s1'],1); __gmock.failNext(c=>c.method==='POST','lost');`);
  await w.run(`gcalRun()`);
  eq(w.run(`__gmock.live().length`), 1, 'server has it'); eq(w.run(`T.shift('s1').gcalId`), undefined, 'client does not know yet');
  ok(w.run(`T.dirty().s1.eid`), 'reservation kept'); eq(w.run(`T.ui().phase`), 'offline');
  await w.run(`gcalRun()`);
  const live = w.run(`__gmock.live()`);
  eq(live.length, 1, 'still one event'); eq(w.run(`T.shift('s1').gcalId`), live[0].id); eq(w.run(`T.dirty()`), {});
  eq(w.run(`__gmock.calls.filter(c=>c.method==='POST').map(c=>c.status)`), ['lost(200)', 409]);
});

await test('app closed after a lost create: a fresh engine finishes with the same id', async w => {
  w.run(`T.setShifts([${sh('s1', '2026-12-01')}]); gcalMark(['s1'],1); __gmock.failNext(c=>c.method==='POST','lost');`);
  await w.run(`gcalRun()`);
  const saved = { shifts: w.run(`localStorage.getItem('sw_shifts')`), dirty: w.run(`localStorage.getItem('sw_gcal_dirty')`), events: w.run(`JSON.stringify(__gmock.events)`) };
  const w2 = makeWorld();
  w2.ctx.__saved = saved;
  w2.run(`localStorage.setItem('sw_shifts',__saved.shifts); localStorage.setItem('sw_gcal_dirty',__saved.dirty); __gmock.events=JSON.parse(__saved.events);`);
  await w2.run(`gcalRun()`);
  eq(w2.run(`__gmock.live().length`), 1); eq(w2.run(`T.shift('s1').gcalId`), w2.run(`__gmock.live()[0].id`)); eq(w2.run(`T.dirty()`), {});
});

await test('shift deleted while its create is in flight leaves no event behind', async w => {
  w.run(`T.setShifts([${sh('s1', '2026-12-01')}]); gcalMark(['s1'],1); __gmock.delay=60;`);
  const p = w.run(`gcalRun()`);
  await sleep(90);            // colours answered, the POST is on its way
  w.run(`T.removeShift('s1');`);
  await p; await w.run(`gcalRun()`);
  eq(w.run(`__gmock.live().length`), 0, 'no orphan'); eq(w.run(`T.dirty()`), {}); eq(w.run(`T.dels()`), []);
});

await test('shift deleted before the first try makes no request at all', async w => {
  w.run(`T.setShifts([${sh('s1', '2026-12-01')}]); gcalMark(['s1'],1); T.removeShift('s1');`);
  await w.run(`gcalRun()`);
  eq(w.run(`__gmock.calls.filter(c=>c.method!=='GET').length`), 0); eq(w.run(`T.dirty()`), {});
});

await test('shift edited while its request is in flight ends with the latest times', async w => {
  w.run(`T.setShifts([${sh('s1', '2026-12-01')}]); gcalMark(['s1'],1); __gmock.delay=60;`);
  const p = w.run(`gcalRun()`);
  await sleep(90);
  w.run(`T.patchShift('s1',{startTime:'12:00',endTime:'20:00'}); gcalMark(['s1'],1);`);
  await p;
  const live = w.run(`__gmock.live()`);
  eq(live.length, 1); eq(live[0].start.dateTime, '2026-12-01T12:00:00'); eq(w.run(`T.dirty()`), {});
  eq(w.run(`T.shift('s1').startTime`), '12:00', 'the edit itself survived the id write');
});

await test('expired sign-in: nothing lost, token dropped, resumes after a new token', async w => {
  w.run(`T.setShifts([${sh('s1', '2026-12-01')}]); gcalMark(['s1'],1); __gmock.tokenValid=()=>false;`);
  await w.run(`gcalRun()`);
  eq(w.run(`T.ui().phase`), 'auth'); eq(w.run(`_gToken`), null); ok(w.run(`T.dirty().s1`), 'still waiting'); eq(w.run(`__gmock.live().length`), 0);
  w.run(`__gmock.tokenValid=t=>t==='fresh'; saveGTok('fresh');`);
  await w.run(`gcalRun()`);
  eq(w.run(`__gmock.live().length`), 1); eq(w.run(`T.dirty()`), {}); eq(w.run(`T.ui().phase`), 'idle');
});

await test('stale token by the clock asks for sign-in without sending anything', async w => {
  w.run(`T.setShifts([${sh('s1', '2026-12-01')}]); gcalMark(['s1'],1); _gTokExp=Date.now()-1;`);
  await w.run(`gcalRun()`);
  eq(w.run(`__gmock.calls.length`), 0); eq(w.run(`T.ui().phase`), 'auth'); ok(w.run(`T.dirty().s1`));
});

await test('offline: waits, then syncs when back', async w => {
  w.run(`T.setShifts([${sh('s1', '2026-12-01')}]); gcalMark(['s1'],1); navigator.onLine=false;`);
  await w.run(`gcalRun()`);
  eq(w.run(`__gmock.calls.length`), 0); eq(w.run(`T.ui().phase`), 'offline'); eq(w.run(`T.ui().pending`), 1);
  w.run(`navigator.onLine=true;`); await w.run(`gcalRun()`);
  eq(w.run(`__gmock.live().length`), 1); eq(w.run(`T.ui().pending`), 0);
});

await test('rate limit and server errors never fall back to creating a second event', async w => {
  w.run(`T.setShifts([${sh('s1', '2026-12-01')}]); gcalMark(['s1'],1);`); await w.run(`gcalRun()`);
  for (const status of [429, 403, 500, 503]) {
    w.run(`T.patchShift('s1',{endTime:'1${status % 7}:30'}); gcalMark(['s1'],1); __gmock.failNext(c=>c.method==='PATCH',${status});`);
    await w.run(`gcalRun()`);
    eq(w.run(`T.ui().phase`), 'retry', 'phase after ' + status); ok(w.run(`T.dirty().s1`), 'kept after ' + status);
    await w.run(`gcalRun()`);
    eq(w.run(`T.dirty()`), {}, 'cleared after retry ' + status);
  }
  eq(w.run(`__gmock.live().length`), 1); eq(w.run(`__gmock.count('POST')`), 1, 'only the original create');
});

await test('event purged from the calendar (404) is created again under a new id', async w => {
  w.run(`T.setShifts([${sh('s1', '2026-12-01')}]); gcalMark(['s1'],1);`); await w.run(`gcalRun()`);
  const old = w.run(`T.shift('s1').gcalId`);
  w.run(`delete __gmock.events['${old}']; T.patchShift('s1',{startTime:'09:00'}); gcalMark(['s1'],1);`); await w.run(`gcalRun()`);
  const live = w.run(`__gmock.live()`);
  eq(live.length, 1); ok(live[0].id !== old, 'new id'); eq(w.run(`T.shift('s1').gcalId`), live[0].id); eq(w.run(`T.dirty()`), {});
});

await test('event deleted in Google Calendar comes back when its shift changes', async w => {
  w.run(`T.setShifts([${sh('s1', '2026-12-01')}]); gcalMark(['s1'],1);`); await w.run(`gcalRun()`);
  const old = w.run(`T.shift('s1').gcalId`);
  w.run(`__gmock.events['${old}'].status='cancelled'; T.patchShift('s1',{startTime:'09:00'}); gcalMark(['s1'],1);`); await w.run(`gcalRun()`);
  eq(w.run(`__gmock.live().length`), 1); eq(w.run(`__gmock.live()[0].start.dateTime`), '2026-12-01T09:00:00');
});

await test('if Google keeps a patched event deleted, a new one is made instead', async w => {
  w.run(`T.setShifts([${sh('s1', '2026-12-01')}]); gcalMark(['s1'],1);`); await w.run(`gcalRun()`);
  const old = w.run(`T.shift('s1').gcalId`);
  // this fake refuses to undelete: the status stays cancelled whatever the patch says
  w.run(`__gmock.events['${old}'].status='cancelled'; Object.defineProperty(__gmock.events['${old}'],'status',{get(){return 'cancelled';},set(){},enumerable:true});
         T.patchShift('s1',{startTime:'09:00'}); gcalMark(['s1'],1);`);
  await w.run(`gcalRun()`);
  const live = w.run(`__gmock.live()`);
  eq(live.length, 1); ok(live[0].id !== old); eq(w.run(`T.shift('s1').gcalId`), live[0].id);
});

await test('update refused with an unexplained 403 on a deleted event: checked, then replaced', async w => {
  w.run(`T.setShifts([${sh('s1', '2026-12-01')}]); gcalMark(['s1'],1);`); await w.run(`gcalRun()`);
  const old = w.run(`T.shift('s1').gcalId`);
  w.run(`__gmock.events['${old}'].status='cancelled'; T.patchShift('s1',{startTime:'09:00'}); gcalMark(['s1'],1);
         __gmock.failNext(c=>c.method==='PATCH',403,1,'forbidden');`);
  await w.run(`gcalRun()`);
  const live = w.run(`__gmock.live()`);
  eq(live.length, 1); ok(live[0].id !== old, 'replaced'); eq(w.run(`T.dirty()`), {});
});

await test('update refused with a 403 on a live event: no second event, run stops with an error', async w => {
  w.run(`T.setShifts([${sh('s1', '2026-12-01')}]); gcalMark(['s1'],1);`); await w.run(`gcalRun()`);
  w.run(`T.patchShift('s1',{startTime:'09:00'}); gcalMark(['s1'],1); __gmock.failNext(c=>c.method==='PATCH',403,1,'forbidden');`);
  await w.run(`gcalRun()`);
  eq(w.run(`__gmock.count('POST')`), 1, 'no new event'); eq(w.run(`T.ui().phase`), 'error'); ok(w.run(`T.dirty().s1`), 'kept');
  await w.run(`gcalRun()`);
  eq(w.run(`__gmock.live().length`), 1); eq(w.run(`__gmock.live()[0].start.dateTime`), '2026-12-01T09:00:00'); eq(w.run(`T.dirty()`), {});
});

await test('calendar permission missing: reported as such, nothing dropped', async w => {
  w.run(`T.setShifts([${sh('s1', '2026-12-01')}]); gcalMark(['s1'],1); __gmock.failNext(c=>c.method==='POST',403,1,'insufficientPermissions');`);
  await w.run(`gcalRun()`);
  eq(w.run(`T.ui().phase`), 'error'); eq(w.run(`T.ui().err`), 'scope'); ok(w.run(`T.dirty().s1`));
});

await test('mode 2 never creates: a shift with no event is left alone', async w => {
  w.run(`T.setShifts([${sh('s1', '2026-12-01')},${sh('s2', '2026-12-02')}]); gcalMark(['s1'],1);`); await w.run(`gcalRun()`);
  w.run(`__gmock.calls.length=0; gcalMark(['s1','s2'],2);`); await w.run(`gcalRun()`);
  eq(w.run(`__gmock.count('POST')`), 0); eq(w.run(`__gmock.count('PATCH')`), 1); eq(w.run(`T.shift('s2').gcalId`), undefined); eq(w.run(`T.dirty()`), {});
});

await test('mode 1 wins when the same shift is marked both ways', async w => {
  w.run(`T.setShifts([${sh('s1', '2026-12-01')}]); gcalMark(['s1'],2); gcalMark(['s1'],1); gcalMark(['s1'],2);`);
  eq(w.run(`T.dirty().s1.m`), 1); await w.run(`gcalRun()`); eq(w.run(`__gmock.live().length`), 1);
});

await test('automatic sync off: marking does nothing', async w => {
  w.run(`_gcalAuto=false; T.setShifts([${sh('s1', '2026-12-01')}]); gcalMark(['s1'],1);`);
  eq(w.run(`T.dirty()`), {}); await w.run(`gcalRun()`); eq(w.run(`__gmock.calls.length`), 0);
});

await test('signed out on purpose: waits quietly, no request, nothing dropped', async w => {
  w.run(`localStorage.setItem('sw_settings',JSON.stringify({gConnected:false})); T.setShifts([${sh('s1', '2026-12-01')}]); gcalMark(['s1'],1);`);
  await w.run(`gcalRun()`);
  eq(w.run(`__gmock.calls.length`), 0); ok(w.run(`T.dirty().s1`)); eq(w.run(`T.ui().phase`), 'idle');
});

await test('an item Google refuses three times is dropped and reported, not looped', async w => {
  w.run(`T.setShifts([${sh('s1', '2026-12-01')},${sh('s2', '2026-12-02')}]); gcalMark(['s1','s2'],1);
         __gmock.failNext(c=>c.method==='POST'&&c.body.start.dateTime.startsWith('2026-12-01'),400,99);`);
  await w.run(`gcalRun()`);
  eq(w.run(`__gmock.live().length`), 1, 's2 still synced'); eq(w.run(`T.dirty().s1.f`), 1); eq(w.run(`T.ui().phase`), 'error');
  await w.run(`gcalRun()`); await w.run(`gcalRun()`);
  eq(w.run(`T.dirty()`), {}, 'dropped after three'); eq(w.run(`__gmock.count('POST')`), 4);
});

await test('thirty shifts added at once: thirty events, one each', async w => {
  const arr = Array.from({ length: 30 }, (_, i) => sh('b' + i, '2026-12-' + String(i + 1).padStart(2, '0')));
  w.run(`T.setShifts([${arr.join(',')}]); gcalMark(T.shifts().map(s=>s.id),1);`); await w.run(`gcalRun()`);
  eq(w.run(`__gmock.live().length`), 30); eq(w.run(`new Set(T.shifts().map(s=>s.gcalId)).size`), 30); eq(w.run(`T.dirty()`), {});
  eq(w.run(`__gmock.count('GET',/colors/)`), 1, 'palette read once');
});

await test('two runs started together do not double-send', async w => {
  w.run(`T.setShifts([${sh('s1', '2026-12-01')}]); gcalMark(['s1'],1); __gmock.delay=20;`);
  await Promise.all([w.run(`gcalRun()`), w.run(`gcalRun()`), w.run(`gcalRun()`)]);
  eq(w.run(`__gmock.count('POST')`), 1); eq(w.run(`__gmock.live().length`), 1);
});

await test('a deletion queued while the queue is being sent is not lost', async w => {
  w.run(`T.setShifts([${sh('s1', '2026-12-01')},${sh('s2', '2026-12-02')}]); gcalMark(['s1','s2'],1);`); await w.run(`gcalRun()`);
  w.run(`__gmock.delay=60; T.removeShift('s1');`);
  const p = w.run(`gcalRun()`);
  await sleep(30); w.run(`T.removeShift('s2');`);
  await p; await w.run(`gcalRun()`);
  eq(w.run(`__gmock.live().length`), 0); eq(w.run(`T.dels()`), []);
});

await test('a leftover second event from a half-finished recreate is cleaned up', async w => {
  w.run(`T.setShifts([${sh('s1', '2026-12-01')}]); gcalMark(['s1'],1);`); await w.run(`gcalRun()`);
  const old = w.run(`T.shift('s1').gcalId`);
  // event vanished, the re-create got through but its answer was lost...
  w.run(`__gmock.stash=__gmock.events['${old}']; delete __gmock.events['${old}'];
         T.patchShift('s1',{startTime:'09:00'}); gcalMark(['s1'],1); __gmock.failNext(c=>c.method==='POST','lost');`);
  await w.run(`gcalRun()`);
  eq(w.run(`__gmock.live().length`), 1);
  // ...and then the old event reappears (restored from the calendar's bin)
  w.run(`__gmock.events['${old}']=__gmock.stash;`);
  await w.run(`gcalRun()`); await w.run(`gcalRun()`);
  eq(w.run(`__gmock.live().length`), 1, 'exactly one event in the end'); eq(w.run(`T.dirty()`), {}); eq(w.run(`T.dels()`), []);
  eq(w.run(`T.shift('s1').gcalId`), w.run(`__gmock.live()[0].id`));
});

await test('marking schedules a run after the quiet time; a saved token runs at once', async w => {
  w.run(`T.setShifts([${sh('s1', '2026-12-01')}]); gcalMark(['s1'],1);`);
  const live = w.timers.filter(t => t.live);
  eq(live.length, 1); eq(live[0].ms, 700);
  w.run(`saveGTok('fake-token');`);
  const live2 = w.timers.filter(t => t.live);
  eq(live2.length, 1); eq(live2[0].ms, 0);
});

await test('nothing runs before the app has registered its setter', async w => {
  w.run(`_gcalSetShifts=null; T.setShifts([${sh('s1', '2026-12-01')}]); gcalMark(['s1'],1);`);
  await w.run(`gcalRun()`);
  eq(w.run(`__gmock.calls.length`), 0); ok(w.run(`T.dirty().s1`));
});

await test('colours endpoint refused: falls back to the classic colour id and carries on', async w => {
  w.run(`T.setShifts([${sh('s1', '2026-12-01')}]); gcalMark(['s1'],1); __gmock.failNext(c=>/colors/.test(c.path),403);`);
  await w.run(`gcalRun()`);
  eq(w.run(`__gmock.live().length`), 1); eq(w.run(`__gmock.live()[0].colorId`), '11');
});

// ── the change detector ──
const before = [{ id: 'a', jobId: 'j1', date: '2026-12-01', startTime: '08:00', endTime: '16:00', gcalId: 'evA' },
                { id: 'b', jobId: 'j1', date: '2026-12-02', startTime: '08:00', endTime: '16:00' }];
const withCtx = (w, name, val) => { w.ctx[name] = val; };

await test('detector: paid, arrived, notes, km and a saved event id are not calendar changes', async w => {
  withCtx(w, 'B', before);
  w.run(`const A=B.map(s=>({...s,isPaid:true,arrived:true,notes:'x',km:12,gcalId:s.gcalId||'evB'})); gcalNoteChange(B,A);`);
  eq(w.run(`T.dirty()`), {}); eq(w.run(`T.dels()`), []); eq(w.timers.filter(x => x.live).length, 0, 'no run scheduled');
});

await test('detector: date, hours or job changed marks exactly that shift', async w => {
  withCtx(w, 'B', before);
  w.run(`gcalNoteChange(B,[B[0],{...B[1],date:'2026-12-05'}]);`);
  eq(Object.keys(w.run(`T.dirty()`)), ['b']);
  w.run(`localStorage.removeItem('sw_gcal_dirty'); gcalNoteChange(B,[{...B[0],endTime:'18:00'},B[1]]);`);
  eq(w.run(`T.dirty()`), { a: { m: 1 } });
  w.run(`localStorage.removeItem('sw_gcal_dirty'); gcalNoteChange(B,[{...B[0],jobId:'j2'},B[1]]);`);
  eq(w.run(`T.dirty()`), { a: { m: 1 } });
});

await test('detector: new shifts are marked, untouched ones are not', async w => {
  withCtx(w, 'B', before);
  w.run(`gcalNoteChange(B,[...B,{id:'c',jobId:'j1',date:'2026-12-03',startTime:'08:00',endTime:'16:00'},{id:'d',jobId:'j1',date:'2026-12-04',startTime:'08:00',endTime:'16:00'}]);`);
  eq(w.run(`T.dirty()`), { c: { m: 1 }, d: { m: 1 } });
});

await test('detector: a removed shift queues its event for deletion, a never-synced one queues nothing', async w => {
  withCtx(w, 'B', before);
  w.run(`gcalNoteChange(B,[]);`);
  eq(w.run(`T.dels()`), ['evA']); eq(w.run(`T.dirty()`), {});
});

await test('detector: removal still deletes the event when automatic sync is off', async w => {
  withCtx(w, 'B', before);
  w.run(`_gcalAuto=false; gcalNoteChange(B,[B[1]]);`);
  eq(w.run(`T.dels()`), ['evA']);
  w.run(`gcalNoteChange(B,[B[0],{...B[1],date:'2026-12-09'}]);`);
  eq(w.run(`T.dirty()`), {}, 'changes are not queued when off');
});

await test('detector: a restore (how=false) touches nothing', async w => {
  withCtx(w, 'B', before);
  w.run(`gcalNoteChange(B,[{id:'z',jobId:'j1',date:'2027-01-01',startTime:'08:00',endTime:'16:00'}],false);`);
  eq(w.run(`T.dirty()`), {}); eq(w.run(`T.dels()`), []);
});

await test('detector: job hours applied to shifts only update those already in the calendar', async w => {
  withCtx(w, 'B', before);
  w.run(`T.setShifts(B.map(s=>({...s,startTime:'07:00',endTime:'15:00'}))); __gmock.events.evA={id:'evA',status:'confirmed',start:{dateTime:'2026-12-01T08:00:00'},end:{dateTime:'2026-12-01T16:00:00'}};
         gcalNoteChange(B,T.shifts(),'existing');`);
  eq(w.run(`T.dirty()`), { a: { m: 2 }, b: { m: 2 } });
  await w.run(`gcalRun()`);
  eq(w.run(`__gmock.count('POST')`), 0, 'nothing new created'); eq(w.run(`__gmock.events.evA.start.dateTime`), '2026-12-01T07:00:00');
  eq(w.run(`T.shift('b').gcalId`), undefined); eq(w.run(`T.dirty()`), {});
});

await test('end to end through the detector: add, move, remove', async w => {
  w.run(`const S0=[]; const S1=[{id:'n1',jobId:'j1',date:'2026-12-10',startTime:'08:00',endTime:'16:00'}]; T.setShifts(S1); gcalNoteChange(S0,S1);`);
  await w.run(`gcalRun()`);
  eq(w.run(`__gmock.live().length`), 1);
  w.run(`const S2=T.shifts(); const S3=S2.map(s=>({...s,date:'2026-12-11'})); T.setShifts(S3); gcalNoteChange(S2,S3);`);
  await w.run(`gcalRun()`);
  eq(w.run(`__gmock.live().map(e=>e.start.dateTime)`), ['2026-12-11T08:00:00']);
  w.run(`const S4=T.shifts(); T.setShifts([]); gcalNoteChange(S4,[]);`);
  await w.run(`gcalRun()`);
  eq(w.run(`__gmock.live().length`), 0); eq(w.run(`__gmock.count('POST')`), 1); eq(w.run(`__gmock.count('DELETE')`), 1);
});

await test('shift removed while its first create is still waiting for sign-in: nothing is ever sent', async w => {
  w.run(`_gTokExp=0; const S1=[{id:'n1',jobId:'j1',date:'2026-12-10',startTime:'08:00',endTime:'16:00'}]; T.setShifts(S1); gcalNoteChange([],S1);`);
  await w.run(`gcalRun()`);
  w.run(`T.setShifts([]); gcalNoteChange(S1,[]); T.token('fake-token');`);
  await w.run(`gcalRun()`);
  eq(w.run(`__gmock.calls.filter(c=>c.method!=='GET').length`), 0); eq(w.run(`T.dirty()`), {});
});

await test('a change through the job leaves an event the user deleted in the calendar deleted', async w => {
  w.run(`T.setShifts([${sh('s1', '2026-12-01')}]); gcalMark(['s1'],1);`); await w.run(`gcalRun()`);
  const old = w.run(`T.shift('s1').gcalId`);
  w.run(`__gmock.events['${old}'].status='cancelled'; gcalMark(['s1'],2);`); await w.run(`gcalRun()`);
  eq(w.run(`__gmock.live().length`), 0, 'not brought back'); eq(w.run(`__gmock.count('POST')`), 1, 'nothing new');
  eq(w.run(`T.shift('s1').gcalId`), undefined, 'dead link forgotten'); eq(w.run(`T.dirty()`), {});
  // ...but the user's own next edit of that shift does put it back
  w.run(`const b=T.shifts(); T.patchShift('s1',{startTime:'09:00'}); gcalNoteChange(b,T.shifts());`); await w.run(`gcalRun()`);
  eq(w.run(`__gmock.live().length`), 1);
});

await test('a change through the job on a purged event forgets the link and creates nothing', async w => {
  w.run(`T.setShifts([${sh('s1', '2026-12-01')}]); gcalMark(['s1'],1);`); await w.run(`gcalRun()`);
  w.run(`__gmock.events={}; gcalMark(['s1'],2);`); await w.run(`gcalRun()`);
  eq(w.run(`__gmock.live().length`), 0); eq(w.run(`T.shift('s1').gcalId`), undefined); eq(w.run(`T.dirty()`), {});
});

await test('long run goes nearest day first: upcoming in order, then the past backwards', async w => {
  const days = ['2026-10-01', '2026-12-20', '2026-11-29', '2026-11-01', '2026-12-05'];
  w.run(`T.setShifts([${days.map((d, i) => sh('o' + i, d)).join(',')}]); gcalMark(T.shifts().map(s=>s.id),1);`);
  await w.run(`gcalRun()`);
  eq(w.run(`__gmock.calls.filter(c=>c.method==='POST').map(c=>c.body.start.dateTime.slice(0,10))`),
     ['2026-11-29', '2026-12-05', '2026-12-20', '2026-11-01', '2026-10-01']);
});

await test('more than a hundred new shifts in one action: asked first, and nothing is sent if declined', async w => {
  const many = Array.from({ length: 120 }, (_, i) => ({ id: 'm' + i, jobId: 'j1', date: '2027-01-01', startTime: '08:00', endTime: '16:00' }));
  w.ctx.MANY = many;
  w.run(`__confirmAnswer=false; gcalNoteChange([],MANY);`);
  eq(w.run(`__confirmAsked.length`), 1); ok(/120/.test(w.run(`__confirmAsked[0]`)), 'names the number'); eq(w.run(`T.dirty()`), {});
  w.run(`__confirmAnswer=true; gcalNoteChange([],MANY);`);
  eq(Object.keys(w.run(`T.dirty()`)).length, 120);
  // a hundred or fewer is never asked about; neither is a change that only updates existing events
  w.run(`localStorage.removeItem('sw_gcal_dirty'); __confirmAsked=[]; gcalNoteChange([],MANY.slice(0,100));`);
  eq(w.run(`__confirmAsked.length`), 0); eq(Object.keys(w.run(`T.dirty()`)).length, 100);
  w.run(`localStorage.removeItem('sw_gcal_dirty'); gcalNoteChange(MANY.map(s=>({...s,gcalId:'e'+s.id})),MANY.map(s=>({...s,gcalId:'e'+s.id,endTime:'17:00'})));`);
  eq(w.run(`__confirmAsked.length`), 0, 'updates of existing events are not asked about');
});

await test('a request that never answers is cut off and counted as a lost connection', async w => {
  w.run(`T.setShifts([${sh('s1', '2026-12-01')}]); gcalMark(['s1'],1);
        const realFetch=window.fetch; window.fetch=(u,o)=>new Promise((res,rej)=>{ o.signal.addEventListener('abort',()=>rej(new TypeError('aborted'))); });`);
  const p = w.run(`gcalRun()`);
  await sleep(20);
  const t = w.timers.filter(x => x.live && x.ms === 25000);
  eq(t.length, 1, 'a 25s cut-off is armed'); t[0].fn();
  await p;
  eq(w.run(`T.ui().phase`), 'offline'); ok(w.run(`T.dirty().s1`), 'kept for later');
});

await test('automatic sync is on only when the user switched it on, and only while signed in', async w => {
  eq(w.run(`gcalAutoOn({gConnected:true,gcalAuto:true})`), true);
  eq(w.run(`gcalAutoOn({gConnected:true})`), false, 'never chosen: off, whatever the shifts hold');
  eq(w.run(`gcalAutoOn({gConnected:true,gcalAuto:false})`), false);
  eq(w.run(`gcalAutoOn({gConnected:false,gcalAuto:true})`), false, 'signed out: off');
  eq(w.run(`gcalAutoOn(null)`), false);
});

await test('manual range sync: updates the range, removes work events nobody owns, keeps the rest', async w => {
  w.run(`T.setShifts([${sh('s1', '2026-12-01')},${sh('s2', '2026-12-02')},${sh('s3', '2027-03-01')}]);
        __gmock.events.orph={id:'orph',status:'confirmed',summary:'עבודה – ישן',start:{dateTime:'2026-12-10T08:00:00'},end:{dateTime:'2026-12-10T16:00:00'}};
        __gmock.events.mine={id:'mine',status:'confirmed',summary:'רופא שיניים',start:{dateTime:'2026-12-11T08:00:00'},end:{dateTime:'2026-12-11T09:00:00'}};
        __gmock.events.far={id:'far',status:'confirmed',summary:'עבודה – רחוק',start:{dateTime:'2027-05-01T08:00:00'},end:{dateTime:'2027-05-01T16:00:00'}};`);
  const res = await w.run(`gcalExclusive(()=>gcalSyncRange(s=>s.date.startsWith('2026-12'),'2026-11-30T22:00:00.000Z','2026-12-31T22:00:00.000Z'))`);
  eq(res.n, 2); eq(res.removed, 1); eq(res.total, 2);
  eq(w.run(`__gmock.live().map(e=>e.summary).sort()`), ['עבודה – אלפא', 'עבודה – אלפא', 'עבודה – רחוק', 'רופא שיניים'].sort());
  ok(w.run(`T.shift('s1').gcalId&&T.shift('s2').gcalId`)); eq(w.run(`T.shift('s3').gcalId`), undefined, 'outside the range untouched');
  eq(w.run(`T.dirty()`), {});
});

await test('manual sweep never removes an event the automatic runner has just created', async w => {
  w.run(`const S1=[${sh('s1', '2026-12-01')}]; T.setShifts(S1); gcalNoteChange([],S1); __gmock.delay=30;`);
  const auto = w.run(`gcalRun()`);
  const manual = w.run(`gcalExclusive(()=>gcalSyncRange(s=>s.date.startsWith('2026-12'),'2026-11-30T22:00:00.000Z','2026-12-31T22:00:00.000Z'))`);
  await auto; const res = await manual;
  eq(res.removed, 0); eq(w.run(`__gmock.live().length`), 1); eq(w.run(`__gmock.count('POST')`), 1);
});

await test('manual sweep leaves alone an event whose create is still unconfirmed', async w => {
  w.run(`T.setShifts([${sh('s1', '2026-12-05')}]); gcalMark(['s1'],1); __gmock.failNext(c=>c.method==='POST','lost');`);
  await w.run(`gcalRun()`);
  // the shift then moves out of the range before the retry; its event still sits in December
  w.run(`T.patchShift('s1',{date:'2027-02-01'}); gcalMark(['s1'],1);`);
  const res = await w.run(`gcalExclusive(()=>gcalSyncRange(s=>s.date.startsWith('2026-12'),'2026-11-30T22:00:00.000Z','2026-12-31T22:00:00.000Z'))`);
  eq(res.removed, 0, 'not swept'); eq(w.run(`__gmock.live().length`), 1);
  await w.run(`gcalRun()`);
  eq(w.run(`__gmock.live().map(e=>e.start.dateTime)`), ['2027-02-01T08:00:00']); eq(w.run(`__gmock.count('POST')`), 2, 'one lost, one answered 409');
});

await test('edits made while the manual sync runs are not undone by it', async w => {
  w.run(`T.setShifts([${sh('s1', '2026-12-01')},${sh('s2', '2026-12-02')}]); __gmock.delay=40;`);
  const manual = w.run(`gcalExclusive(()=>gcalSyncRange(s=>true,'2026-01-01T00:00:00.000Z','2027-12-31T00:00:00.000Z'))`);
  await sleep(70);
  w.run(`const b=T.shifts(); T.patchShift('s2',{isPaid:true,notes:'נשאר'}); gcalNoteChange(b,T.shifts());`);
  await manual;
  eq(w.run(`T.shift('s2').notes`), 'נשאר'); eq(w.run(`T.shift('s2').isPaid`), true); ok(w.run(`T.shift('s2').gcalId`));
});

await test('a request sent while the app is hidden asks the browser to finish it', async w => {
  w.run(`T.setShifts([${sh('s1', '2026-12-01')}]); gcalMark(['s1'],1); document.visibilityState='hidden';
        window.__seen=[]; const f0=window.fetch; window.fetch=(u,o)=>{ window.__seen.push(!!o.keepalive); return f0(u,o); };`);
  await w.run(`gcalRun()`);
  ok(w.run(`__seen.length>0&&__seen.every(Boolean)`), 'keepalive on every request');
});

await test('sign-in is asked for inside the tap that changed a shift, once, naming the account', async w => {
  w.run(`_gTokExp=0; const S1=[{id:'n1',jobId:'j1',date:'2026-12-10',startTime:'08:00',endTime:'16:00'}]; T.setShifts(S1); gcalNoteChange([],S1);`);
  eq(w.run(`__asks`), [{ hint: 'tester@example.com', prompt: '' }]);
  // a second change right after does not open a second window
  w.run(`const S2=[...S1,{id:'n2',jobId:'j1',date:'2026-12-11',startTime:'08:00',endTime:'16:00'}]; T.setShifts(S2); gcalNoteChange(S1,S2);`);
  eq(w.run(`__asks.length`), 1);
  // the answer arrives: the token is kept and the run starts at once
  w.run(`__cfg.callback({access_token:'fake-token'});`);
  ok(w.run(`gTokFresh()`)); ok(w.timers.some(x => x.live && x.ms === 0), 'run scheduled now');
  await w.run(`gcalRun()`);
  eq(w.run(`__gmock.live().length`), 2);
});

await test('the runner itself never opens the sign-in window: not on a timer, not when the app opens', async w => {
  w.run(`T.setShifts([${sh('s1', '2026-12-01')}]); localStorage.setItem('sw_gcal_dirty',JSON.stringify({s1:{m:1}})); _gTokExp=0;`);
  await w.run(`gcalRun()`); await w.run(`gcalRun()`);
  eq(w.run(`__asks.length`), 0); eq(w.run(`T.ui().phase`), 'auth'); eq(w.run(`T.ui().pending`), 1);
  eq((w.listeners.click || []).length, 0, 'no tap listener left behind');
});

await test('a sign-in window the user closed is not opened again by itself', async w => {
  w.run(`_gTokExp=0; const S1=[{id:'n1',jobId:'j1',date:'2026-12-10',startTime:'08:00',endTime:'16:00'}]; T.setShifts(S1); gcalNoteChange([],S1);
        __cfg.error_callback({type:'popup_closed'}); _gcalAsked=0;
        const S2=[...S1,{id:'n2',jobId:'j1',date:'2026-12-11',startTime:'08:00',endTime:'16:00'}]; T.setShifts(S2); gcalNoteChange(S1,S2);`);
  eq(w.run(`__asks.length`), 1, 'not asked again'); eq(Object.keys(w.run(`T.dirty()`)).length, 2, 'both changes still wait');
});

await test('a blocked sign-in window may be tried once more on the next change, then no more', async w => {
  w.run(`_gTokExp=0; let S=[]; const add=i=>{ const b=S; S=[...S,{id:'n'+i,jobId:'j1',date:'2026-12-1'+i,startTime:'08:00',endTime:'16:00'}]; T.setShifts(S); _gcalAsked=0; gcalNoteChange(b,S); if(__cfg) __cfg.error_callback({type:'popup_failed_to_open'}); };
        add(1); add(2); add(3); add(4);`);
  eq(w.run(`__asks.length`), 2);
});

await test('signed out, or automatic sync off: a change never opens the sign-in window', async w => {
  w.run(`_gTokExp=0; _gcalAuto=false; gcalNoteChange([{id:'a',jobId:'j1',date:'2026-12-01',startTime:'08:00',endTime:'16:00',gcalId:'evA'}],[]);`);
  eq(w.run(`__asks.length`), 0); eq(w.run(`T.dels()`), ['evA'], 'the deletion still waits its turn');
  w.run(`_gcalAuto=true; localStorage.setItem('sw_settings',JSON.stringify({gConnected:false,gcalAuto:true})); gcalMark(['zz'],1);`);
  eq(w.run(`__asks.length`), 0);
});

await test('storage that cannot be read is never taken for "all shifts deleted"', async w => {
  w.run(`T.setShifts([${sh('s1', '2026-12-01')}]); gcalMark(['s1'],1); __gmock.failNext(c=>c.method==='POST','lost');`);
  await w.run(`gcalRun()`);
  const eid = w.run(`T.dirty().s1.eid`);
  w.timers.forEach(x => { x.live = false; });
  for (const broken of [`localStorage.removeItem('sw_shifts')`, `localStorage.setItem('sw_shifts','{oops')`, `localStorage.setItem('sw_shifts','{"a":1}')`]) {
    w.run(broken); w.run(`__gmock.calls.length=0;`);
    await w.run(`gcalRun()`);
    eq(w.run(`T.ui().phase`), 'error'); eq(w.run(`T.ui().err`), 'local');
    eq(w.run(`T.dirty().s1.eid`), eid, 'record kept'); eq(w.run(`T.dels()`), [], 'nothing queued for deletion');
    eq(w.run(`__gmock.calls.filter(c=>c.method!=='GET').length`), 0, 'nothing sent');
  }
  eq(w.run(`__gmock.live().length`), 1, 'the event is still there');
  ok(!w.timers.some(x => x.live && x.ms >= 2000), 'no retry timer: trying again would change nothing');
});

await test('restore from backup: pending edits dropped, half-sent creates cleaned, events of restored shifts spared', async w => {
  w.run(`localStorage.setItem('sw_gcal_dirty',JSON.stringify({a:{m:1},b:{m:1,eid:'mshhalf1'},c:{m:2},d:{m:1,eid:'mshkeep1'}}));
        localStorage.setItem('sw_gcal_del',JSON.stringify(['evGone','evBack']));
        gcalAfterRestore([{id:'x',gcalId:'evBack'},{id:'d',gcalId:'mshkeep1'},{id:'y'}]);`);
  eq(w.run(`T.dirty()`), {}); eq(w.run(`T.dels().sort()`), ['evGone', 'mshhalf1']);
});

await test('switching automatic sync off drops what waits, but still settles a create whose answer was lost', async w => {
  w.run(`localStorage.setItem('sw_gcal_dirty',JSON.stringify({a:{m:1},b:{m:1,eid:'mshhalf1'},c:{m:2}})); gcalClearPending();`);
  eq(w.run(`T.dirty()`), { b: { m: 1, eid: 'mshhalf1' } });
});

await test('a shift that only had its job hours written into it is not a calendar change', async w => {
  w.run(`const B=[{id:'a',jobId:'j1',date:'2026-12-01',gcalId:'evA'}]; gcalNoteChange(B,[{...B[0],startTime:'08:00',endTime:'16:00'}]);`);
  eq(w.run(`T.dirty()`), {}, 'same hours as the job gave it');
  w.run(`gcalNoteChange(B,[{...B[0],startTime:'09:00',endTime:'16:00'}]);`);
  eq(w.run(`T.dirty()`), { a: { m: 1 } });
});

await test('after six failures in a row the runner stops trying on its own', async w => {
  w.run(`T.setShifts([${sh('s1', '2026-12-01')}]); gcalMark(['s1'],1); __gmock.failNext(c=>c.method==='POST',503,99);`);
  const waits = [];
  for (let i = 0; i < 8; i++) {
    await fire(w);
    const tmr = w.timers.filter(x => x.live);
    waits.push(tmr.length ? Math.floor(tmr[0].ms / 1000) : null);
  }
  eq(waits, [2, 4, 8, 16, 32, 64, null, null]);
  ok(w.run(`T.dirty().s1`), 'still waiting, not dropped');
  // a success starts the count again
  w.run(`__gmock.rules=[];`); await w.run(`gcalRun()`);
  eq(w.run(`__gmock.live().length`), 1); eq(w.run(`_gcalFails`), 0);
});

await test('manual range sync stopped half way removes nothing, and says where it stands', async w => {
  w.run(`T.setShifts([${sh('s1', '2026-12-01')},${sh('s2', '2026-12-02')}]);
        __gmock.events.orph={id:'orph',status:'confirmed',summary:'עבודה – ישן',start:{dateTime:'2026-12-10T08:00:00'},end:{dateTime:'2026-12-10T16:00:00'}};
        let __n=0; __gmock.failNext(c=>c.method==='POST'&&(++__n)===2,503);`);
  let err = null;
  try { await w.run(`gcalExclusive(()=>gcalSyncRange(s=>true,'2026-01-01T00:00:00.000Z','2027-12-31T00:00:00.000Z'))`); } catch (e) { err = e; }
  ok(err && err.kind === 'server', 'the stop is reported to the caller');
  ok(w.run(`!!__gmock.events.orph&&__gmock.events.orph.status==='confirmed'`), 'nothing swept');
  eq(w.run(`T.ui().phase`), 'retry'); eq(w.run(`__gmock.live().length`), 2, 'one synced + the old event');
  // the shift that did not go through stays on the list and the runner finishes it
  await w.run(`gcalRun()`);
  eq(w.run(`__gmock.live().length`), 3); eq(w.run(`T.dirty()`), {});
});

await test('manual range sync shows its progress to the whole app and ends with a tick', async w => {
  w.run(`T.setShifts([${sh('s1', '2026-12-01')},${sh('s2', '2026-12-02')},${sh('s3', '2026-12-03')}]); window.__seenUi=[]; _gcalSubs.add(u=>window.__seenUi.push(u.phase+':'+u.pending));`);
  await w.run(`gcalExclusive(()=>gcalSyncRange(s=>true,'2026-01-01T00:00:00.000Z','2027-12-31T00:00:00.000Z'))`);
  const seen = w.run(`__seenUi`);
  eq(seen[0], 'syncing:3'); ok(seen.includes('syncing:1')); eq(seen[seen.length - 1], 'idle:0'); ok(w.run(`T.ui().flash`));
});

const failed = results.filter(r => !r.ok);
for (const r of results) console.log((r.ok ? 'PASS  ' : 'FAIL  ') + r.name + (r.ok ? '' : '\n      ' + String(r.err).split('\n').slice(0, 4).join('\n      ')));
console.log('\n' + (results.length - failed.length) + ' passed, ' + failed.length + ' failed');
process.exit(failed.length ? 1 : 0);
