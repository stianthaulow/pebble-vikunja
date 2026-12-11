const test = require('node:test');
const assert = require('node:assert/strict');
const { connected, load, makeServer, response, START } = require('./harness.cjs');

const PENDING_TEXT = 'Vikunja unreachable; saved on the phone and will be added when it is reachable.';

// Pending reminders whose create request never left the phone, so no duplicate check is needed.
function queue(env, titles, args = { instanceId: '3' }) {
  const list = env.pending();
  for (const title of titles) {
    list.push({
      id: 'q-' + title, origin: 'https://vikunja.example.com:443', host: 'vikunja.example.com',
      args: Object.assign({ title }, args), projectId: args.instanceId ? Number(args.instanceId) : null,
      firstAttempt: env.clock.now, checkDuplicate: false,
    });
    env.clock.now += 60 * 1000;
  }
  env.local.set('vikunja.pending.v1', JSON.stringify(list));
}

test('the new request is handled first, then pending reminders oldest first', async () => {
  const env = await connected();
  await queue(env, ['first', 'second', 'third']);
  const r = await env.fresh().create({ title: 'new', instanceId: '4' });
  assert.equal(r.ok.text, 'Created Vikunja task “new” in Home / Shopping.');
  assert.deepEqual(env.server.created().map((q) => q.body.title), ['new', 'first', 'second', 'third']);
  assert.equal(env.pending().length, 0);
});

test('flushing stops starting reminders after 15 seconds so the call ends within 20', async () => {
  const env = await connected();
  await queue(env, ['p1', 'p2', 'p3', 'p4', 'p5']);
  env.server.delay = 4000;
  const r = await env.fresh().create({ title: 'new', instanceId: '3' });
  assert.ok(r.ok);
  // new at 0-4 s, p1 4-8, p2 8-12, p3 12-16; nothing starts at 16 s.
  assert.deepEqual(env.server.created().map((q) => q.body.title), ['new', 'p1', 'p2', 'p3']);
  assert.deepEqual(env.pending().map((e) => e.args.title), ['p4', 'p5']);
  assert.ok(r.elapsed <= 20000, 'elapsed ' + r.elapsed);
});

test('a request started late is cut off at the call limit and later checks for a duplicate', async () => {
  const env = await connected();
  await queue(env, ['p1', 'p2']);
  env.server.delay = 7000;
  const r = await env.fresh().create({ title: 'new', instanceId: '3' });
  assert.ok(r.ok);
  assert.ok(r.elapsed <= 19000, 'elapsed ' + r.elapsed);
  // p1 7-14 s; p2 starts at 14 s with 5 s left and is cut off.
  assert.deepEqual(env.pending().map((e) => [e.args.title, e.checkDuplicate]), [['p2', true]]);
});

test('a flush stops at the first reminder that cannot reach Vikunja', async () => {
  const env = await connected();
  await queue(env, ['p1', 'p2']);
  let puts = 0;
  env.server.override = (req) => (req.method === 'PUT' && ++puts > 1 ? 'down' : undefined);
  await env.fresh().create({ title: 'new', instanceId: '3' });
  assert.deepEqual(env.server.created().map((q) => q.body.title), ['new', 'p1']);
  assert.deepEqual(env.pending().map((e) => e.args.title), ['p1', 'p2']);
});

test('a timed-out reminder is skipped on flush when Vikunja already has it', async () => {
  const env = await connected();
  env.clock.now = START + 500;
  env.server.mode = 'hang';
  assert.equal((await env.create({ title: 'Call "Bob" & Alice', instanceId: '3' })).ok.text, PENDING_TEXT);
  // The slow server did create it, during the attempt.
  env.server.tasks.push({ id: 50, title: 'Call "Bob" & Alice', project_id: 3, created: new Date(START + 1000).toISOString() });
  env.server.mode = 'up';
  env.server.requests.length = 0;
  env.clock.now += 3600 * 1000;
  await env.fresh().create({ title: 'new', instanceId: '3' });
  const check = env.server.requests.find((q) => q.url.includes('/tasks?'));
  const url = new URL(check.url);
  assert.equal(url.pathname, '/api/v1/tasks');
  assert.equal(url.searchParams.get('s'), 'Call "Bob" & Alice');
  assert.equal(url.searchParams.get('filter'), "project = 3 && created >= '2026-12-11T12:00:00Z'");
  assert.deepEqual(env.server.created().map((q) => q.body.title), ['new']);
  assert.equal(env.pending().length, 0);
});

test('a timed-out reminder is created on flush when Vikunja does not have it', async () => {
  const env = await connected();
  env.server.mode = 'hang';
  await env.create({ title: 'Call Bob', instanceId: '3' });
  // A similar title, or the same title before the attempt or in another project, is not a match.
  env.server.tasks.push({ id: 51, title: 'call bob', project_id: 3, created: new Date(env.clock.now).toISOString() });
  env.server.tasks.push({ id: 52, title: 'Call Bob', project_id: 3, created: new Date(START - 3600 * 1000).toISOString() });
  env.server.tasks.push({ id: 53, title: 'Call Bob', project_id: 4, created: new Date(env.clock.now).toISOString() });
  env.server.mode = 'up';
  env.server.requests.length = 0;
  await env.fresh().source('configured');
  assert.deepEqual(env.server.created().map((q) => q.body.title), ['Call Bob']);
  assert.equal(env.pending().length, 0);
});

test('a pending reminder for the default project finds the default project when it is sent', async () => {
  const env = await connected();
  await queue(env, ['to default'], {});
  await env.fresh().source('configured');
  assert.equal(env.server.created()[0].url, 'https://vikunja.example.com/api/v1/projects/2/tasks');
});

test('a pending reminder whose project was deleted moves to "not added"', async () => {
  const env = await connected();
  await queue(env, ['gone'], { instanceId: '3' });
  await queue(env, ['fine'], { instanceId: '4' });
  env.server.projects = env.server.projects.filter((p) => p.id !== 3);
  await env.fresh().config({ type: 'sendNow' });
  assert.equal(env.pending().length, 0);
  assert.deepEqual(env.notAdded().map((e) => e.args.title), ['gone']);
  assert.match(env.notAdded()[0].reason, /no longer exists/);
  assert.deepEqual(env.server.tasks.map((t) => [t.title, t.project_id]), [['fine', 4]]);
});

test('a rejected token while flushing moves that reminder to "not added" and stops', async () => {
  const env = await connected();
  await queue(env, ['a', 'b']);
  env.server.token = 'tk_new';
  await env.fresh().source('configured');
  assert.deepEqual(env.notAdded().map((e) => [e.args.title, e.reason]), [['a', 'Vikunja rejected the API token.']]);
  assert.deepEqual(env.pending().map((e) => e.args.title), ['b']);
  const configured = await env.fresh().source('configured');
  assert.equal(configured.data.instances[0].properties.configured.boolean.value, false);
});

test('reminders/list answers before it sends pending reminders, and sends for at most 3 seconds', async () => {
  const env = await connected();
  await queue(env, ['p1']);
  env.server.override = (req) => (req.method === 'PUT' ? 'hang' : undefined);
  const r = await env.fresh().source('list');
  assert.equal(r.answeredAfter, 0);
  assert.ok(r.data.instances.length > 0);
  assert.equal(r.elapsed, 3000);
  assert.equal(env.pending()[0].checkDuplicate, true);
});

test('reminders/configured answers at once, then sends pending reminders', async () => {
  const env = await connected();
  await queue(env, ['p1']);
  env.server.delay = 1000;
  const r = await env.fresh().source('configured');
  assert.equal(r.answeredAfter, 0);
  assert.deepEqual(env.server.created().map((q) => q.body.title), ['p1']);
});

test('two sessions never send the same pending reminder at once', async () => {
  const env = await connected();
  await queue(env, ['p1']);
  env.server.delay = 1000;
  const a = env.fresh();
  const b = env.fresh();
  await Promise.all([a.source('configured'), b.source('configured')]);
  assert.deepEqual(env.server.created().map((q) => q.body.title), ['p1']);
});

test('reminders/configured sends at most one pending reminder', async () => {
  const env = await connected();
  queue(env, ['p1', 'p2']);
  const r = await env.fresh().source('configured');
  assert.equal(r.answeredAfter, 0);
  assert.deepEqual(env.server.created().map((q) => q.body.title), ['p1']);
  assert.deepEqual(env.pending().map((e) => e.args.title), ['p2']);
});

test('reminders/configured stops sending after about 3 seconds', async () => {
  const env = await connected();
  queue(env, ['p1']);
  env.server.override = (req) => (req.method === 'PUT' ? 'hang' : undefined);
  const r = await env.fresh().source('configured');
  assert.equal(r.elapsed, 3000);
  assert.deepEqual(env.pending().map((e) => [e.args.title, e.checkDuplicate]), [['p1', true]]);
});

test('a connection failure after the create request started turns the duplicate check on', async () => {
  const env = await connected();
  env.server.override = (req) => (req.method === 'PUT' ? 'down' : undefined);
  await env.create({ title: 'X', instanceId: '3' });
  assert.equal(env.pending()[0].checkDuplicate, true);
});

for (const status of [502, 503, 504]) {
  test('a ' + status + ' from a proxy keeps the reminder pending with the duplicate check on', async () => {
    const env = await connected();
    env.server.override = (req) => (req.method === 'PUT' ? response(status, 'Bad gateway') : undefined);
    const r = await env.create({ title: 'X', instanceId: '3' });
    assert.equal(r.ok.text, PENDING_TEXT);
    assert.equal(env.pending()[0].checkDuplicate, true);
  });
}

test('a blocked create request leaves the duplicate check off', async () => {
  const env = await connected();
  const blocked = load({ clock: env.clock, server: env.server, local: env.local, secure: env.secure,
    fetch: (url, init) => (init.method === 'PUT' ? Promise.reject(Object.assign(new Error('x'), { name: 'NotAllowedError' })) : env.server.fetch(url, init)) });
  await blocked.create({ title: 'X', instanceId: '3' });
  assert.equal(env.pending()[0].checkDuplicate, false);
});

test('a flush that fails after sending keeps the duplicate check its request marked', async () => {
  const env = await connected();
  queue(env, ['p1', 'p2']);
  // p1's create request starts, then the connection drops.
  env.server.override = (req) => (req.method === 'PUT' && req.body.title === 'p1' ? 'down' : undefined);
  await env.fresh().config({ type: 'sendNow' });
  assert.deepEqual(env.pending().map((e) => [e.args.title, e.checkDuplicate]), [['p1', true], ['p2', false]]);
});

test('a flush keeps the duplicate check stored just before sending, even when the outcome says not sent', async () => {
  const env = await connected();
  queue(env, ['p1']);
  const flushing = load({ clock: env.clock, server: env.server, local: env.local, secure: env.secure,
    fetch: (url, init) => (init.method === 'PUT' ? Promise.reject(Object.assign(new Error('x'), { name: 'NotAllowedError' })) : env.server.fetch(url, init)) });
  await flushing.config({ type: 'sendNow' });
  assert.deepEqual(env.pending().map((e) => [e.args.title, e.checkDuplicate]), [['p1', true]]);
});

test('changing the address to another origin moves pending reminders to "not added" and deletes the token', async () => {
  const env = await connected();
  await queue(env, ['p1', 'p2']);
  const other = makeServer(env.clock, { origin: 'https://tasks.other.org', frontendUrl: 'https://tasks.other.org/' });
  const routed = load({
    clock: env.clock, server: env.server, local: env.local, secure: env.secure,
    fetch: (url, init) => (url.startsWith(other.origin) ? other.fetch(url, init) : env.server.fetch(url, init)),
  });
  const reply = await routed.config({ type: 'save', address: 'https://tasks.other.org', token: '' });
  assert.equal(reply.ok, true);
  assert.equal(reply.state.tokenSaved, false);
  assert.equal(reply.state.pendingCount, 0);
  assert.equal(env.secure.size, 0);
  assert.deepEqual(reply.state.notAdded.map((e) => e.title), ['p1', 'p2']);
  assert.match(reply.state.notAdded[0].reason, /vikunja\.example\.com/);
  // The old token is never sent to the new origin.
  assert.ok(other.requests.every((q) => !q.headers.Authorization));
});

test('saving the same origin again keeps the token and pending reminders', async () => {
  const env = await connected();
  await queue(env, ['p1']);
  env.server.mode = 'down';
  const reply = await env.fresh().config({ type: 'save', address: 'https://vikunja.example.com/', token: '' });
  assert.equal(reply.ok, false);
  assert.match(reply.error, /Check your VPN or network/);
  assert.equal(env.pending().length, 1);
  assert.equal(env.secure.size, 1);
});

test('the duplicate check only matches a task with the same due time', async () => {
  const env = await connected();
  env.server.mode = 'hang';
  await env.create({ title: 'Take medication', due_iso: '2026-12-12T09:00:00+01:00', instanceId: '3' });
  // Same title and project, but due another time: a different reminder.
  env.server.tasks.push({ id: 60, title: 'Take medication', project_id: 3, due_date: '2026-12-11T08:00:00Z', created: new Date(env.clock.now).toISOString() });
  // Same title, no due time.
  env.server.tasks.push({ id: 61, title: 'Take medication', project_id: 3, due_date: '0001-01-01T00:00:00Z', created: new Date(env.clock.now).toISOString() });
  env.server.mode = 'up';
  env.server.requests.length = 0;
  await env.fresh().source('configured');
  assert.deepEqual(env.server.created().map((q) => q.body.due_date), ['2026-12-12T09:00:00+01:00']);
  assert.equal(env.pending().length, 0);
});

test('the duplicate check matches the same due time written with another offset', async () => {
  const env = await connected();
  env.server.mode = 'hang';
  await env.create({ title: 'Take medication', due_iso: '2026-12-12T09:00:00+01:00', instanceId: '3' });
  env.server.tasks.push({ id: 62, title: 'Take medication', project_id: 3, due_date: '2026-12-12T08:00:00Z', created: new Date(env.clock.now).toISOString() });
  env.server.mode = 'up';
  env.server.requests.length = 0;
  await env.fresh().source('configured');
  assert.equal(env.server.created().length, 0);
  assert.equal(env.pending().length, 0);
});
