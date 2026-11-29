// Test double for the Google Calendar + Drive endpoints the app talks to.
// Installed in the page by the browser tests only (never shipped): it replaces
// window.fetch for googleapis.com URLs, keeps events in memory, records every
// call, and can inject failures. Semantics follow the Calendar API docs:
// client-supplied ids, 409 on a duplicate id (even of a deleted event),
// 404 for an unknown id, 410 when deleting an already deleted event.
(function () {
  if (window.__gmock) return;
  const realFetch = window.fetch.bind(window);
  const M = window.__gmock = {
    events: {},          // id -> event resource (status 'confirmed' | 'cancelled')
    calls: [],           // {method, path, body, status}
    rules: [],           // failure injection: {match: fn(call) -> bool, times, status | 'network' | 'lost'}
    delay: 0,            // ms added to every calendar response
    offline: false,      // every request rejects like a dropped connection
    tokenValid: t => t === 'fake-token',
    seq: 0,
    reset() { M.events = {}; M.calls = []; M.rules = []; M.delay = 0; M.offline = false; },
    live() { return Object.values(M.events).filter(e => e.status !== 'cancelled'); },
    count(method, re) { return M.calls.filter(c => c.method === method && (!re || re.test(c.path))).length; },
    failNext(match, status, times, reason) { M.rules.push({ match, status, times: times || 1, reason }); },
  };
  const json = (status, obj) => new Response(status === 204 ? null : JSON.stringify(obj), {
    status, headers: { 'Content-Type': 'application/json' } });
  const err = (status, message, reason) => json(status, { error: { code: status, message, errors: [{ reason: reason || 'error', message }] } });
  const sleep = ms => new Promise(r => setTimeout(r, ms));

  window.fetch = async function (input, init) {
    const url = typeof input === 'string' ? input : input.url;
    if (!/^https:\/\/www\.googleapis\.com\//.test(url)) return realFetch(input, init);
    init = init || {};
    const method = (init.method || 'GET').toUpperCase();
    const u = new URL(url);
    const path = u.pathname + u.search;
    let body = null; try { body = init.body ? JSON.parse(init.body) : null; } catch (e) { body = init.body; }
    const call = { method, path, body, status: 0 };
    M.calls.push(call);
    const auth = ((init.headers || {}).Authorization || '').replace(/^Bearer /, '');
    if (M.offline) { call.status = 'network'; throw new TypeError('Failed to fetch'); }
    if (M.delay) await sleep(M.delay);

    const rule = M.rules.find(r => r.times > 0 && r.match(call));
    if (rule && rule.status !== 'lost') {
      rule.times--;
      if (rule.status === 'network') { call.status = 'network'; throw new TypeError('Failed to fetch'); }
      call.status = rule.status;
      const reason = rule.reason || (rule.status === 403 ? 'rateLimitExceeded' : rule.status === 429 ? 'rateLimitExceeded' : 'backendError');
      return err(rule.status, 'injected ' + rule.status, reason);
    }
    const finish = res => {
      call.status = res.status;
      // 'lost': the server did the work but the answer never reached the client
      if (rule && rule.status === 'lost') { rule.times--; call.status = 'lost(' + res.status + ')'; throw new TypeError('Failed to fetch'); }
      return res;
    };
    if (!M.tokenValid(auth)) return finish(err(401, 'Invalid Credentials', 'authError'));

    // ── Calendar ──
    let m;
    if (u.pathname === '/calendar/v3/colors') {
      return finish(json(200, { event: {
        '1': { background: '#a4bdfc' }, '2': { background: '#7ae7bf' }, '3': { background: '#dbadff' },
        '4': { background: '#ff887c' }, '5': { background: '#fbd75b' }, '6': { background: '#ffb878' },
        '7': { background: '#46d6db' }, '8': { background: '#e1e1e1' }, '9': { background: '#5484ed' },
        '10': { background: '#51b749' }, '11': { background: '#dc2127' } } }));
    }
    if (u.pathname === '/calendar/v3/calendars/primary/events') {
      if (method === 'POST') {
        const id = (body && body.id) || ('srv' + (++M.seq) + 'aaaa');
        if (body && body.id && !/^[a-v0-9]{5,1024}$/.test(body.id)) return finish(err(400, 'Invalid resource id value.', 'invalid'));
        if (M.events[id]) return finish(err(409, 'The requested identifier already exists.', 'duplicate'));
        if (!body || !body.start || !body.end) return finish(err(400, 'Missing end time.', 'required'));
        M.events[id] = Object.assign({ status: 'confirmed' }, body, { id });
        return finish(json(200, M.events[id]));
      }
      if (method === 'GET') {
        const tMin = u.searchParams.get('timeMin'), tMax = u.searchParams.get('timeMax');
        const items = M.live().filter(e => {
          const t = new Date(e.start.dateTime + '+02:00').toISOString();
          return (!tMin || t >= tMin) && (!tMax || t < tMax);
        });
        return finish(json(200, { items }));
      }
    }
    if ((m = u.pathname.match(/^\/calendar\/v3\/calendars\/primary\/events\/([^/]+)$/))) {
      const id = decodeURIComponent(m[1]);
      const ev = M.events[id];
      if (method === 'PATCH') {
        if (!ev) return finish(err(404, 'Not Found', 'notFound'));
        // A deleted event stays deleted unless the patch itself sets it back to confirmed
        Object.assign(ev, body || {});
        return finish(json(200, ev));
      }
      if (method === 'DELETE') {
        if (!ev) return finish(err(404, 'Not Found', 'notFound'));
        if (ev.status === 'cancelled') return finish(err(410, 'Resource has been deleted', 'deleted'));
        ev.status = 'cancelled';
        return finish(json(204, null));
      }
      if (method === 'GET') {
        if (!ev) return finish(err(404, 'Not Found', 'notFound'));
        return finish(json(200, ev));
      }
    }
    // ── Drive (kept quiet so the Settings card does not error) ──
    if (u.pathname === '/drive/v3/about') return finish(json(200, { user: { displayName: 'בודק', emailAddress: 'tester@example.com', photoLink: '' } }));
    if (u.pathname === '/drive/v3/files') return finish(json(200, { files: M.backup ? [{ id: 'bk1' }] : [] }));
    if (u.pathname === '/drive/v3/files/bk1') return finish(json(200, M.backup));
    if (u.pathname.startsWith('/upload/drive/')) return finish(json(200, { id: 'drivefile1' }));
    return finish(err(404, 'mock: unhandled ' + method + ' ' + path, 'notFound'));
  };
})();
