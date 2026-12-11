// Test harness: runs src/plugin/index.js in a vm context with a fake Pebble, localStorage, fetch and a
// virtual clock. Timers fire in virtual time, so an 8-second timeout takes no real time.
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const SOURCE = fs.readFileSync(path.join(__dirname, '../src/plugin/index.js'), 'utf8');
const START = Date.UTC(2026, 11, 11, 12, 0, 0);

function makeClock(start) {
  const clock = { now: start, timers: [], seq: 0 };
  let scheduled = false;
  function schedule() {
    if (scheduled) return;
    scheduled = true;
    setImmediate(run);
  }
  // Fires the earliest timer once everything else has settled, jumping the clock to it.
  function run() {
    scheduled = false;
    if (!clock.timers.length) return;
    clock.timers.sort((a, b) => a.at - b.at || a.id - b.id);
    const timer = clock.timers.shift();
    if (timer.at > clock.now) clock.now = timer.at;
    timer.fn();
    if (clock.timers.length) schedule();
  }
  clock.setTimeout = (fn, ms) => {
    const timer = { id: ++clock.seq, at: clock.now + Math.max(0, ms || 0), fn };
    clock.timers.push(timer);
    schedule();
    return timer.id;
  };
  clock.clearTimeout = (id) => {
    clock.timers = clock.timers.filter((t) => t.id !== id);
  };
  clock.sleep = (ms) => new Promise((resolve) => clock.setTimeout(resolve, ms));
  return clock;
}

function response(status, body, extra) {
  const headers = (extra && extra.headers) || {};
  return {
    status,
    url: (extra && extra.url) || '',
    headers: { get: (name) => (name.toLowerCase() in headers ? String(headers[name.toLowerCase()]) : null) },
    text: async () => (body === undefined ? '' : typeof body === 'string' ? body : JSON.stringify(body)),
  };
}

// A fake Vikunja v2.8.0 at `origin` + `prefix`. `mode` is 'up', 'down' (connection fails), 'hang'
// (never answers) or 'blocked' (NotAllowedError). `override(req)` can return a response, 'hang' or
// 'down' for one request, or undefined to fall through.
function makeServer(clock, options = {}) {
  const server = {
    origin: options.origin || 'https://vikunja.example.com',
    prefix: options.prefix === undefined ? '' : options.prefix,
    token: 'tk_good',
    version: 'v2.8.0',
    frontendUrl: options.frontendUrl === undefined ? 'https://vikunja.example.com/' : options.frontendUrl,
    user: { id: 1, username: 'stian', name: '', settings: { default_project_id: 2 } },
    projects: options.projects || [
      { id: -1, title: 'Favorites', parent_project_id: 0, is_archived: false },
      { id: 2, title: 'Inbox', parent_project_id: 0, is_archived: false },
      { id: 3, title: 'Home', parent_project_id: 0, is_archived: false },
      { id: 4, title: 'Shopping', parent_project_id: 3, is_archived: false },
      { id: 5, title: 'Old', parent_project_id: 0, is_archived: true },
      { id: 6, title: 'Under old', parent_project_id: 5, is_archived: false },
    ],
    tasks: [],
    nextTaskId: 100,
    mode: 'up',
    delay: 0,
    override: null,
    requests: [],
  };
  server.base = server.origin + server.prefix + '/api/v1';
  server.created = () => server.requests.filter((r) => r.method === 'PUT');
  server.fetch = async (url, init = {}) => {
    const req = {
      url,
      method: init.method || 'GET',
      headers: init.headers || {},
      body: init.body ? JSON.parse(init.body) : undefined,
      at: clock.now,
      redirect: init.redirect,
    };
    server.requests.push(req);
    if (server.mode === 'blocked') throw Object.assign(new Error('not allowed'), { name: 'NotAllowedError' });
    // What the Pebble app throws for a host still waiting for approval: a plain Error.
    if (server.mode === 'pending-approval') throw new Error('blocked');
    let special = server.override ? server.override(req) : undefined;
    if (special === undefined) special = server.mode === 'up' ? undefined : server.mode;
    if (special === 'down') throw new TypeError('Network request failed');
    if (special === 'hang') return new Promise(() => {});
    if (server.delay) await clock.sleep(server.delay);
    if (special && typeof special === 'object') return special;
    return route(server, req);
  };
  return server;
}

function route(server, req) {
  if (!req.url.startsWith(server.origin + '/') && req.url !== server.origin) throw new TypeError('Network request failed');
  const u = new URL(req.url);
  const apiPath = server.prefix + '/api/v1';
  if (!u.pathname.startsWith(apiPath + '/')) {
    // The web app answers every other path with its HTML page.
    return response(200, '<!doctype html><title>Vikunja</title>');
  }
  const p = u.pathname.slice(apiPath.length);
  if (p === '/info' && req.method === 'GET') {
    return response(200, { version: server.version, frontend_url: server.frontendUrl, max_items_per_page: 50 });
  }
  if (req.headers.Authorization !== 'Bearer ' + server.token) return response(401, { code: 11, message: 'invalid token' });
  if (p === '/user' && req.method === 'GET') return response(200, server.user);
  if (p === '/projects' && req.method === 'GET') {
    const perPage = Number(u.searchParams.get('per_page') || 50);
    const page = Number(u.searchParams.get('page') || 1);
    const all = u.searchParams.get('is_archived') === 'true' ? server.projects : server.projects.filter((x) => !x.is_archived);
    const pages = Math.max(1, Math.ceil(all.length / perPage));
    return response(200, all.slice((page - 1) * perPage, page * perPage), { headers: { 'x-pagination-total-pages': pages } });
  }
  let m = /^\/projects\/(\d+)$/.exec(p);
  if (m && req.method === 'GET') {
    const project = server.projects.find((x) => x.id === Number(m[1]));
    return project ? response(200, project) : response(404, { code: 3001, message: 'This project does not exist.' });
  }
  m = /^\/projects\/(\d+)\/tasks$/.exec(p);
  if (m && req.method === 'PUT') {
    const id = Number(m[1]);
    if (!server.projects.some((x) => x.id === id)) return response(404, { code: 3001, message: 'This project does not exist.' });
    if (!req.body.title) return response(400, { code: 4001, message: 'Task title cannot be empty.' });
    const task = Object.assign({}, req.body, { id: server.nextTaskId++, project_id: id, created: new Date(req.at).toISOString() });
    server.tasks.push(task);
    return response(201, task);
  }
  if (p === '/tasks' && req.method === 'GET') {
    const filter = u.searchParams.get('filter') || '';
    const s = u.searchParams.get('s') || '';
    const fm = /^(?:project = (\d+) && )?created >= '([^']+)'$/.exec(filter);
    if (!fm) return response(400, { code: 4024, message: 'Invalid filter' });
    const since = Date.parse(fm[2]);
    const list = server.tasks.filter((t) => (!fm[1] || t.project_id === Number(fm[1])) && Date.parse(t.created) >= since && t.title.toLowerCase().includes(s.toLowerCase()));
    return response(200, list);
  }
  return response(404, { message: 'Not found' });
}

function load(options = {}) {
  const clock = options.clock || makeClock(START);
  const server = options.server || makeServer(clock, options.serverOptions);
  const local = options.local || new Map();
  const secure = options.secure || new Map();
  const permissions = options.permissions || {};
  const refreshed = [];
  const handlers = {};
  class FakeDate extends Date {
    constructor(...args) {
      if (args.length === 0) super(clock.now);
      else super(...args);
    }
    static now() {
      return clock.now;
    }
  }
  const context = {
    console: { log() {}, error() {}, warn() {} },
    localStorage: {
      getItem: (k) => (local.has(k) ? local.get(k) : null),
      setItem: (k, v) => local.set(k, String(v)),
      removeItem: (k) => local.delete(k),
    },
    fetch: (url, init) => (options.fetch || server.fetch)(url, init),
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
    Date: FakeDate,
    URL,
    module: { exports: {} },
    Pebble: {
      secureStorage: {
        getItem: async (k) => (secure.has(k) ? secure.get(k) : null),
        setItem: async (k, v) => void secure.set(k, v),
        removeItem: async (k) => void secure.delete(k),
      },
      permissions: { query: async (key) => permissions[key] || 'granted' },
      registerSourceHandler: (h) => (handlers.source = h),
      registerActionHandler: (h) => (handlers.action = h),
      registerConfigHandler: (h) => (handlers.config = h),
      refreshSources: (list) => refreshed.push(plain(list)),
    },
  };
  if (options.noTimers) {
    // As in the Pebble app on Android: reading either timer throws.
    for (const name of ['setTimeout', 'clearTimeout']) {
      delete context[name];
      Object.defineProperty(context, name, { get() { throw new Error(name + ' is not available to plugins'); } });
    }
  }
  vm.createContext(context);
  vm.runInContext(SOURCE, context);
  const env = { clock, server, local, secure, permissions, refreshed, handlers, context, internals: context.module.exports };

  // Every call is a fresh session in the app: reload the script over the same storage.
  env.fresh = () => load({ clock, server, local, secure, permissions, fetch: options.fetch, noTimers: options.noTimers });
  env.create = async (args) => {
    const out = {};
    const respond = {
      ok: (v) => (out.ok = plain(v)),
      data: (v) => (out.data = plain(v)),
      error: (code, message) => (out.error = { code, message }),
    };
    const startedAt = clock.now;
    await handlers.action({ action: 'create_reminder', args }, respond);
    out.elapsed = clock.now - startedAt;
    return out;
  };
  env.source = async (item) => {
    const out = {};
    let answeredAt = null;
    const startedAt = clock.now;
    const respond = {
      data: (v) => { out.data = plain(v); answeredAt = clock.now; },
      error: (code, message) => { out.error = { code, message }; answeredAt = clock.now; },
    };
    await handlers.source({ category: 'reminders', item }, respond);
    out.answeredAfter = answeredAt - startedAt;
    out.elapsed = clock.now - startedAt;
    return out;
  };
  env.config = (msg) => new Promise((resolve) => handlers.config(msg, (reply) => resolve(plain(reply))));
  env.store = (key) => {
    const raw = local.get(key);
    return raw === undefined ? null : JSON.parse(raw);
  };
  env.pending = () => env.store('vikunja.pending.v1') || [];
  env.notAdded = () => env.store('vikunja.notAdded.v1') || [];
  return env;
}

function plain(value) {
  return value === undefined ? undefined : JSON.parse(JSON.stringify(value));
}

// A plugin saved against the fake server with the good token.
async function connected(options) {
  const env = load(options);
  const reply = await env.config({ type: 'save', address: options && options.address ? options.address : 'vikunja.example.com', token: 'tk_good' });
  if (!reply.ok) throw new Error('setup failed: ' + reply.error);
  env.server.requests.length = 0;
  env.refreshed.length = 0;
  return env;
}

module.exports = { load, connected, makeClock, makeServer, response, START, plain };
