// The reminder outbox as seen through the handlers: pending and not-added reminders, how they are sent
// and retried, and where they go when the address changes.
const test = require('node:test');
const assert = require('node:assert/strict');
const { connected, load, response } = require('./harness.cjs');

const ORIGIN = 'https://vikunja.example.com:443';
const HOST = 'vikunja.example.com';
const UNREACHABLE_TEXT = 'Could not reach Vikunja at vikunja.example.com. Check your VPN or network connection.';
const CONNECT_FIRST_TEXT = 'Connect Vikunja first: enter your address and an API token.';

// A stored pending reminder for this address; each one made is a minute newer than the last.
function pendingEntry(env, title, instanceId, extra) {
  const entry = Object.assign({
    id: 'q-' + title, origin: ORIGIN, host: HOST,
    args: instanceId ? { title, instanceId } : { title }, projectId: instanceId ? Number(instanceId) : null,
    firstAttempt: env.clock.now, checkDuplicate: false,
  }, extra);
  env.clock.now += 60 * 1000;
  return entry;
}

function setPending(env, entries) {
  env.local.set('vikunja.pending.v1', JSON.stringify(entries));
}

// A stored not-added reminder for this address; each one made is a minute newer than the last.
function notAddedEntry(env, title, instanceId, extra) {
  const entry = Object.assign({
    id: 'n-' + title, origin: ORIGIN, host: HOST, args: instanceId ? { title, instanceId } : { title },
    projectId: instanceId ? Number(instanceId) : null, projectName: null, checkDuplicate: false,
    firstAttempt: env.clock.now, reason: 'x', at: 'y',
  }, extra);
  env.clock.now += 60 * 1000;
  return entry;
}

function setNotAdded(env, entries) {
  env.local.set('vikunja.notAdded.v1', JSON.stringify(entries));
}

function paths(env) {
  return env.server.requests.map((q) => q.method + ' ' + new URL(q.url).pathname);
}

// A session over the same storage and server whose requests take `delays(url, init)` ms.
function slowed(env, delays) {
  return load({
    clock: env.clock, server: env.server, local: env.local, secure: env.secure,
    fetch: async (url, init) => {
      const ms = delays(url, init);
      if (ms) await env.clock.sleep(ms);
      return env.server.fetch(url, init);
    },
  });
}

// ---- sending pending reminders ----

test('pending reminders are sent oldest first, whatever order they are stored in', async () => {
  const env = await connected();
  const a = pendingEntry(env, 'a', '3');
  const b = pendingEntry(env, 'b', '3');
  const c = pendingEntry(env, 'c', '3');
  setPending(env, [c, a, b]);
  await env.fresh().config({ type: 'sendNow' });
  assert.deepEqual(env.server.created().map((q) => q.body.title), ['a', 'b', 'c']);
});

test('a pending reminder for the default project goes to the current default project', async () => {
  const env = await connected();
  setPending(env, [pendingEntry(env, 'd', null, { projectId: 2 })]);
  env.server.user.settings.default_project_id = 3;
  await env.fresh().config({ type: 'sendNow' });
  assert.deepEqual(paths(env), ['GET /api/v1/user', 'PUT /api/v1/projects/3/tasks']);
});

test('the duplicate check of a default-project reminder finds the task in a previous default project', async () => {
  const env = await connected();
  env.server.override = (req) => (req.method === 'PUT' ? 'hang' : undefined);
  await env.create({ title: 'X' });
  // The create request reached Vikunja, in the default project at the time.
  env.server.tasks.push({ id: 62, title: 'X', project_id: 2, created: new Date(env.clock.now).toISOString() });
  env.server.override = null;
  env.server.user.settings.default_project_id = 3;
  env.server.requests.length = 0;
  await env.fresh().config({ type: 'sendNow' });
  assert.equal(env.server.created().length, 0);
  assert.deepEqual(env.pending(), []);
  const check = new URL(env.server.requests.find((q) => q.url.includes('/tasks?')).url);
  assert.equal(check.searchParams.get('filter'), "created >= '2026-12-11T12:00:00Z'");
});

test('a flush moves pending reminders for other addresses to "not added", grouped by address', async () => {
  const env = await connected();
  const here = pendingEntry(env, 'here', '3');
  const b1 = pendingEntry(env, 'b1', null, { origin: 'https://b.example:443', host: 'b.example', projectId: 2, checkDuplicate: true });
  const c1 = pendingEntry(env, 'c1', '4', { origin: 'https://c.example:443', host: 'c.example' });
  const b2 = pendingEntry(env, 'b2', '3', { origin: 'https://b.example:443', host: 'b.example' });
  setPending(env, [here, b1, c1, b2]);
  env.clock.now += 1000;
  const reply = await env.fresh().config({ type: 'sendNow' });
  assert.equal(reply.ok, true);
  assert.equal(reply.message, 'Sent 1 pending reminder.');
  assert.deepEqual(env.server.created().map((q) => q.body.title), ['here']);
  assert.deepEqual(env.pending(), []);
  const at = new Date(env.clock.now).toISOString();
  const moved = (entry, host) => ({
    id: entry.id, origin: entry.origin, host: entry.host, args: entry.args,
    projectId: entry.args.instanceId ? entry.projectId : null, projectName: null,
    checkDuplicate: entry.checkDuplicate, firstAttempt: entry.firstAttempt,
    reason: 'Saved for ' + host + ', which is no longer the Vikunja address, so it was not sent.', at,
  });
  assert.deepEqual(env.notAdded(), [moved(b1, 'b.example'), moved(b2, 'b.example'), moved(c1, 'c.example')]);
});

test('pending reminders survive a getState with Vikunja down, with the duplicate check on', async () => {
  const env = await connected();
  setPending(env, [pendingEntry(env, 'p1', '3')]);
  env.server.mode = 'down';
  const reply = await env.fresh().config({ type: 'getState' });
  assert.equal(reply.ok, false);
  assert.equal(reply.message, null);
  assert.equal(reply.error, UNREACHABLE_TEXT);
  assert.equal(reply.state.pendingCount, 1);
  assert.deepEqual(env.pending().map((e) => [e.id, e.checkDuplicate, e.projectId]), [['q-p1', true, 3]]);
  assert.deepEqual(env.notAdded(), []);
});

test('sendNow with sent, failed and still pending reminders reports each', async () => {
  const env = await connected();
  const start = env.clock.now;
  setPending(env, [pendingEntry(env, 'a', '3'), pendingEntry(env, 'b', '4'), pendingEntry(env, 'c', '3'), pendingEntry(env, 'd', '3')]);
  env.server.projects = env.server.projects.filter((p) => p.id !== 4);
  env.server.override = (req) => (req.method === 'PUT' && req.body.title === 'c' ? 'down' : undefined);
  const reply = await env.fresh().config({ type: 'sendNow' });
  assert.equal(reply.ok, false);
  assert.equal(reply.message, 'Sent 1 pending reminder. 1 reminder could not be added; see "Not added".');
  assert.equal(reply.error, UNREACHABLE_TEXT);
  assert.equal(reply.state.pendingCount, 2);
  assert.deepEqual(env.pending().map((e) => [e.args.title, e.checkDuplicate]), [['c', true], ['d', false]]);
  assert.deepEqual(env.notAdded(), [{
    id: 'q-b', origin: ORIGIN, host: HOST, args: { title: 'b', instanceId: '4' }, projectId: 4,
    projectName: 'Home / Shopping', checkDuplicate: true, firstAttempt: start + 60 * 1000,
    reason: 'The project no longer exists in Vikunja.', at: new Date(env.clock.now).toISOString(),
  }]);
  assert.deepEqual(reply.state.notAdded.map((e) => [e.title, e.projectName]), [['b', 'Home / Shopping']]);
});

test('sendNow that runs out of time says how many are still pending', async () => {
  const env = await connected();
  setPending(env, ['p1', 'p2', 'p3', 'p4', 'p5'].map((t) => pendingEntry(env, t, '3')));
  env.server.delay = 4000;
  const reply = await env.fresh().config({ type: 'sendNow' });
  assert.equal(reply.ok, false);
  assert.equal(reply.message, 'Sent 4 pending reminders.');
  assert.equal(reply.error, 'Ran out of time; 1 reminder is still pending. Press Send now again.');
});

test('a pending reminder Vikunja refuses (400) moves to "not added", with the duplicate check its request marked', async () => {
  const env = await connected();
  setPending(env, [pendingEntry(env, 'p1', '3')]);
  env.server.override = (req) => (req.method === 'PUT' ? response(400, { message: 'Task title cannot be empty.' }) : undefined);
  const reply = await env.fresh().config({ type: 'sendNow' });
  assert.equal(reply.ok, true);
  assert.equal(reply.message, '1 reminder could not be added; see "Not added".');
  assert.equal(reply.error, null);
  assert.deepEqual(env.pending(), []);
  assert.deepEqual(env.notAdded().map((e) => [e.id, e.reason, e.checkDuplicate, e.projectName]),
    [['q-p1', 'Vikunja refused the task: Task title cannot be empty.', true, 'Home']]);
});

test('a pending reminder that moves to "not added" after its request was sent is checked for on retry', async () => {
  const env = await connected();
  setPending(env, [pendingEntry(env, 'p1', '3')]);
  // Vikunja creates the task but answers with an error.
  env.server.override = (req) => {
    if (req.method !== 'PUT') return undefined;
    env.server.tasks.push({ id: 61, title: 'p1', project_id: 3, created: new Date(req.at).toISOString() });
    return response(500, { message: 'Internal error' });
  };
  await env.fresh().config({ type: 'sendNow' });
  assert.deepEqual(env.notAdded().map((e) => [e.id, e.checkDuplicate]), [['q-p1', true]]);
  env.server.override = null;
  const reply = await env.fresh().config({ type: 'retry', id: 'q-p1' });
  assert.equal(reply.ok, true, reply.error);
  assert.equal(reply.message, 'Added “p1”.');
  assert.equal(env.server.created().length, 1);
});

test('sendNow before connecting asks to connect', async () => {
  const reply = await load().config({ type: 'sendNow' });
  assert.equal(reply.ok, false);
  assert.equal(reply.error, CONNECT_FIRST_TEXT);
});

// ---- retrying not-added reminders ----

test('the automatic retry after a new token stops at a network failure and leaves the rest', async () => {
  const env = await connected();
  env.server.token = 'tk_new';
  await env.create({ title: 'one', instanceId: '3' });
  await env.create({ title: 'two', instanceId: '4' });
  env.server.override = (req) => (req.method === 'PUT' ? 'down' : undefined);
  env.server.requests.length = 0;
  const reply = await env.fresh().config({ type: 'save', address: 'vikunja.example.com', token: 'tk_new' });
  assert.equal(reply.ok, true, reply.error);
  assert.equal(reply.message, 'Connected to Vikunja 2.8.0 as stian.');
  assert.deepEqual(env.server.created().map((q) => q.body.title), ['one']);
  assert.deepEqual(env.notAdded().map((e) => [e.args.title, e.checkDuplicate, e.projectId, e.reason]), [
    ['one', true, 3, 'Vikunja rejected the API token.'],
    ['two', false, 4, 'Vikunja rejected the API token.'],
  ]);
});

test('the automatic retry sends in the order "not added" is stored', async () => {
  const env = await connected();
  const early = notAddedEntry(env, 'early', '3');
  const late = notAddedEntry(env, 'late', '3');
  setNotAdded(env, [late, early]);
  await env.fresh().config({ type: 'save', address: 'vikunja.example.com', token: 'tk_good' });
  assert.deepEqual(env.server.created().map((q) => q.body.title), ['late', 'early']);
});

test('a retry of a reminder for a named project on another address is refused without a request', async () => {
  const env = await connected();
  setNotAdded(env, [notAddedEntry(env, 'elsewhere', '3', { origin: 'https://old.example:443', host: 'old.example' })]);
  const reply = await env.fresh().config({ type: 'retry', id: 'n-elsewhere' });
  const text = 'It was for a project on old.example. Add it in Vikunja by hand, then discard it here.';
  assert.equal(reply.ok, false);
  assert.equal(reply.error, text);
  assert.deepEqual(env.server.requests, []);
  assert.deepEqual(env.notAdded().map((e) => [e.origin, e.host, e.reason, e.at]),
    [['https://old.example:443', 'old.example', text, new Date(env.clock.now).toISOString()]]);
});

test('a retry of a default-project reminder from another address skips its duplicate check', async () => {
  const env = await connected();
  setNotAdded(env, [notAddedEntry(env, 'elsewhere', null, { origin: 'https://old.example:443', host: 'old.example', checkDuplicate: true })]);
  const reply = await env.fresh().config({ type: 'retry', id: 'n-elsewhere' });
  assert.equal(reply.ok, true, reply.error);
  assert.equal(reply.message, 'Added “elsewhere”.');
  assert.deepEqual(paths(env), ['GET /api/v1/user', 'PUT /api/v1/projects/2/tasks']);
});

test('a retry of a reminder from another address that may have sent checks for it on the next retry', async () => {
  const env = await connected();
  setNotAdded(env, [notAddedEntry(env, 'elsewhere', null, { origin: 'https://old.example:443', host: 'old.example' })]);
  env.server.override = (req) => {
    if (req.method !== 'PUT') return undefined;
    env.server.tasks.push({ id: 63, title: 'elsewhere', project_id: 2, created: new Date(req.at).toISOString() });
    return 'hang';
  };
  const first = await env.fresh().config({ type: 'retry', id: 'n-elsewhere' });
  assert.equal(first.ok, false);
  assert.deepEqual(env.notAdded().map((e) => [e.origin, e.host, e.checkDuplicate]), [[ORIGIN, HOST, true]]);
  env.server.override = null;
  const reply = await env.fresh().config({ type: 'retry', id: 'n-elsewhere' });
  assert.equal(reply.ok, true, reply.error);
  assert.equal(reply.message, 'Added “elsewhere”.');
  assert.equal(env.server.created().length, 1);
});

test('a failed retry of a reminder from another address moves it to the current address', async () => {
  const env = await connected();
  setNotAdded(env, [notAddedEntry(env, 'elsewhere', null, { origin: 'https://old.example:443', host: 'old.example' })]);
  env.server.user.settings.default_project_id = 0;
  const reply = await env.fresh().config({ type: 'retry', id: 'n-elsewhere' });
  assert.equal(reply.ok, false);
  assert.match(reply.error, /^Set a default project in Vikunja/);
  assert.deepEqual(env.notAdded().map((e) => [e.origin, e.host, e.reason, e.at, e.projectId]),
    [[ORIGIN, HOST, 'No default project is set in Vikunja.', new Date(env.clock.now).toISOString(), null]]);
});

test('a retry that ends mid-request checks for the task on the next retry', async () => {
  const env = await connected();
  setNotAdded(env, [notAddedEntry(env, 'one', '3')]);
  let stored = null;
  env.server.override = (req) => {
    if (req.method !== 'PUT') return undefined;
    // The task reaches Vikunja and the call ends before the answer: only what was stored before the
    // request is left for the next call.
    stored = new Map(env.local);
    env.server.tasks.push({ id: 60, title: 'one', project_id: 3, created: new Date(req.at).toISOString() });
    return 'hang';
  };
  await env.fresh().config({ type: 'retry', id: 'n-one' });
  env.server.override = null;
  const next = load({ clock: env.clock, server: env.server, local: stored, secure: env.secure });
  const reply = await next.config({ type: 'retry', id: 'n-one' });
  assert.equal(reply.ok, true, reply.error);
  assert.equal(reply.message, 'Added “one”.');
  assert.equal(env.server.created().length, 1);
});

test('a single retry is started even after 15 seconds; the automatic retry is not', async () => {
  const env = await connected();
  setPending(env, ['p1', 'p2', 'p3', 'p4', 'p5'].map((t) => pendingEntry(env, t, '3')));
  setNotAdded(env, [notAddedEntry(env, 'one', '3'), notAddedEntry(env, 'two', '4')]);
  // Settings messages are handled one at a time: each waits behind a 16-second sendNow.
  const slow = slowed(env, (url, init) => (init.method === 'PUT' && JSON.parse(init.body).title[0] === 'p' ? 4000 : 0));
  const [sent, retried] = await Promise.all([slow.config({ type: 'sendNow' }), slow.config({ type: 'retry', id: 'n-one' })]);
  assert.equal(sent.message, 'Sent 4 pending reminders.');
  assert.equal(retried.ok, true, retried.error);
  assert.equal(retried.message, 'Added “one”.');
  setPending(env, ['p6', 'p7', 'p8', 'p9'].map((t) => pendingEntry(env, t, '3')));
  env.server.requests.length = 0;
  const [, saved] = await Promise.all([
    slow.config({ type: 'sendNow' }),
    slow.config({ type: 'save', address: 'vikunja.example.com', token: 'tk_good' }),
  ]);
  assert.equal(saved.ok, true, saved.error);
  assert.equal(saved.message, 'Connected to Vikunja 2.8.0 as stian.');
  assert.deepEqual(env.server.created().map((q) => q.body.title), ['p6', 'p7', 'p8', 'p9']);
  assert.deepEqual(env.notAdded().map((e) => e.args.title), ['two']);
});

test('retry and discard of a missing id say it is no longer listed, even before connecting', async () => {
  const env = await connected();
  for (const type of ['retry', 'discard']) {
    const reply = await env.fresh().config({ type, id: 'nope' });
    assert.equal(reply.ok, false);
    assert.equal(reply.error, 'That reminder is no longer in the list.');
  }
  env.secure.clear();
  assert.equal((await env.fresh().config({ type: 'retry', id: 'nope' })).error, 'That reminder is no longer in the list.');
  setNotAdded(env, [notAddedEntry(env, 'one', '3')]);
  assert.equal((await env.fresh().config({ type: 'retry', id: 'n-one' })).error, CONNECT_FIRST_TEXT);
  const discarded = await env.fresh().config({ type: 'discard', id: 'n-one' });
  assert.equal(discarded.message, 'Discarded “one”.');
  assert.deepEqual(env.notAdded(), []);
});

// ---- recording a new reminder ----

test('a reminder created without a token is kept in "not added" with its project name', async () => {
  const env = await connected();
  env.secure.clear();
  const r = await env.fresh().create({ title: 'Milk', instanceId: '4' });
  assert.equal(r.error.code, 'AUTH_REQUIRED');
  assert.equal(r.error.message, 'Save a Vikunja API token in the Vikunja plugin\'s settings. The reminder is listed under "Not added" there.');
  assert.deepEqual(env.notAdded().map((e) => [e.origin, e.host, e.projectId, e.projectName, e.checkDuplicate, e.firstAttempt, e.reason]),
    [[ORIGIN, HOST, 4, 'Home / Shopping', false, env.clock.now, 'No API token was saved.']]);
});

test('a pending reminder for the default project stores no project', async () => {
  const env = await connected();
  env.server.override = (req) => (req.method === 'PUT' ? 'hang' : undefined);
  await env.create({ title: 'X' });
  assert.deepEqual(env.pending().map((e) => [e.projectId, e.checkDuplicate, e.args]), [[null, true, { title: 'X' }]]);
});

test('a storage failure just before a pending reminder is sent keeps it pending, with the duplicate check on', async () => {
  class Flaky extends Map {
    set(key, value) {
      if (key === 'vikunja.pending.v1' && this.failNext) {
        this.failNext = false;
        throw new Error('quota exceeded');
      }
      return super.set(key, value);
    }
  }
  const env = await connected({ local: new Flaky() });
  setPending(env, [pendingEntry(env, 'p1', '3')]);
  env.local.failNext = true;
  const reply = await env.fresh().config({ type: 'sendNow' });
  assert.equal(reply.ok, false);
  assert.equal(reply.error, UNREACHABLE_TEXT);
  assert.equal(env.server.created().length, 0);
  assert.deepEqual(env.pending().map((e) => [e.id, e.checkDuplicate]), [['q-p1', true]]);
});
