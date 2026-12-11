// How each caller words and handles Vikunja failures: a rejected token (401/403), an HTTP error and no
// answer at all.
const test = require('node:test');
const assert = require('node:assert/strict');
const { connected, load, response } = require('./harness.cjs');

const TOKEN_REJECTED_TEXT = 'Vikunja rejected the API token: it has expired, was deleted or is missing a permission. ' +
  'Create a new token in Vikunja (Settings → API tokens) with projects read_all, tasks create, tasks read_all and ' +
  'other user, and save it in the Vikunja plugin\'s settings.';
const UNREACHABLE_TEXT = 'Could not reach Vikunja at vikunja.example.com. Check your VPN or network connection.';
const TIMEOUT_TEXT = 'Vikunja at vikunja.example.com did not answer in time. Check your VPN or network connection.';

function apiPath(req) {
  return new URL(req.url).pathname.replace(/^\/api\/v1/, '');
}

// Answers `status` (or 'down'/'hang') for requests to `path` with `method`, and normally otherwise.
function fail(env, method, path, status) {
  env.server.override = (req) => {
    if (req.method !== method || apiPath(req) !== path) return undefined;
    return typeof status === 'number' ? response(status, { message: 'boom' }) : status;
  };
}

async function isConfigured(env) {
  return (await env.fresh().source('configured')).data.instances[0].properties.configured.boolean.value;
}

function queue(env, entries) {
  const list = env.pending();
  for (const [title, instanceId, checkDuplicate] of entries) {
    list.push({
      id: 'q-' + title, origin: 'https://vikunja.example.com:443', host: 'vikunja.example.com',
      args: instanceId ? { title, instanceId } : { title }, projectId: instanceId ? Number(instanceId) : null,
      firstAttempt: env.clock.now, checkDuplicate: !!checkDuplicate,
    });
  }
  env.local.set('vikunja.pending.v1', JSON.stringify(list));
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

// ---- reminders/list ----

test('reminders/list with a 403 on projects answers AUTH_REQUIRED and remembers the rejected token', async () => {
  const env = await connected();
  fail(env, 'GET', '/projects', 403);
  const r = await env.source('list');
  assert.deepEqual(r.error, { code: 'AUTH_REQUIRED', message: TOKEN_REJECTED_TEXT });
  assert.deepEqual(env.refreshed, [['reminders/configured', 'reminders/list']]);
  assert.equal(await isConfigured(env), false);
});

test('reminders/list with an HTTP error offers the last list read and sends nothing', async () => {
  const env = await connected();
  queue(env, [['p1', '3']]);
  fail(env, 'GET', '/projects', 500);
  const r = await env.source('list');
  assert.equal(r.data.instances.length, 3);
  assert.equal(env.server.created().length, 0);
  assert.equal(await isConfigured(env), true);
});

test('reminders/list with an HTTP error and no list read reports the error', async () => {
  const env = await connected();
  env.local.delete('vikunja.projects.v1');
  fail(env, 'GET', '/projects', 500);
  const r = await env.source('list');
  assert.deepEqual(r.error, { code: 'PLUGIN_UNAVAILABLE', message: 'Vikunja answered with error 500.' });
});

test('reminders/list with no answer and no list read reports the timeout', async () => {
  const env = await connected();
  env.local.delete('vikunja.projects.v1');
  env.server.mode = 'hang';
  const r = await env.source('list');
  assert.deepEqual(r.error, { code: 'PLUGIN_UNAVAILABLE', message: TIMEOUT_TEXT });
});

// ---- getState ----

test('getState with a 403 on the user reports the rejected token and remembers it', async () => {
  const env = await connected();
  fail(env, 'GET', '/user', 403);
  const reply = await env.config({ type: 'getState' });
  assert.equal(reply.ok, false);
  assert.equal(reply.error, TOKEN_REJECTED_TEXT);
  assert.deepEqual(reply.state.projects, []);
  assert.equal(reply.state.defaultProjectMissing, false);
  assert.ok(!env.server.requests.some((q) => apiPath(q) === '/projects'));
  assert.deepEqual(env.refreshed, [['reminders/configured', 'reminders/list']]);
  assert.equal(await isConfigured(env), false);
});

test('getState with an HTTP error on the user reports it and keeps the token', async () => {
  const env = await connected();
  fail(env, 'GET', '/user', 500);
  const reply = await env.config({ type: 'getState' });
  assert.equal(reply.ok, false);
  assert.equal(reply.error, 'Vikunja answered with error 500.');
  assert.deepEqual(reply.state.projects, []);
  assert.equal(await isConfigured(env), true);
});

test('getState with a 401 on projects reports the rejected token', async () => {
  const env = await connected();
  fail(env, 'GET', '/projects', 401);
  const reply = await env.config({ type: 'getState' });
  assert.equal(reply.error, TOKEN_REJECTED_TEXT);
  assert.deepEqual(reply.state.projects, []);
  assert.equal(await isConfigured(env), false);
});

test('getState with an HTTP error on projects reports it', async () => {
  const env = await connected();
  fail(env, 'GET', '/projects', 502);
  const reply = await env.config({ type: 'getState' });
  assert.equal(reply.ok, false);
  assert.equal(reply.error, 'Vikunja answered with error 502.');
  assert.deepEqual(reply.state.projects, []);
  assert.equal(await isConfigured(env), true);
});

test('getState with no time left for projects keeps the last list read and is not an error', async () => {
  const env = await connected();
  queue(env, [['p1', '3'], ['p2', '3']]);
  // p1 0-7 s, p2 7-14 s, the user 14-18.5 s; projects would have 0.5 s, under the 1-second minimum.
  const slow = slowed(env, (url, init) => (init.method === 'PUT' ? 7000 : url.endsWith('/user') ? 4500 : 0));
  const reply = await slow.config({ type: 'getState' });
  assert.equal(reply.ok, true);
  assert.equal(reply.error, null);
  assert.equal(reply.message, 'Sent 2 pending reminders.');
  assert.deepEqual(reply.state.projects.map((p) => p.id), [2, 3, 4]);
  assert.ok(!env.server.requests.some((q) => apiPath(q) === '/projects'));
});

test('a remembered rejected token is forgotten when Vikunja accepts it again', async () => {
  const env = await connected();
  env.server.token = 'tk_new';
  await env.config({ type: 'getState' });
  assert.equal(await isConfigured(env), false);
  env.server.token = 'tk_good';
  const again = env.fresh();
  const reply = await again.config({ type: 'getState' });
  assert.equal(reply.ok, true, reply.error);
  assert.deepEqual(again.refreshed, [['reminders/configured', 'reminders/list']]);
  assert.equal(await isConfigured(env), true);
});

// ---- test ----

test('test with no answer from /info names the host', async () => {
  const env = await connected();
  env.server.mode = 'down';
  const reply = await env.config({ type: 'test' });
  assert.equal(reply.ok, false);
  assert.equal(reply.message, null);
  assert.equal(reply.error, UNREACHABLE_TEXT);
  assert.equal(reply.state.host, 'vikunja.example.com');
});

test('test with a 403 on the user reports the rejected token and remembers it', async () => {
  const env = await connected();
  fail(env, 'GET', '/user', 403);
  const reply = await env.config({ type: 'test' });
  assert.equal(reply.ok, false);
  assert.equal(reply.message, 'Reached Vikunja 2.8.0 at vikunja.example.com.');
  assert.equal(reply.error, TOKEN_REJECTED_TEXT);
  assert.equal(await isConfigured(env), false);
});

test('test with an HTTP error on the user says so', async () => {
  const env = await connected();
  fail(env, 'GET', '/user', 500);
  const reply = await env.config({ type: 'test' });
  assert.equal(reply.ok, false);
  assert.equal(reply.error, 'Vikunja answered with error 500 for your user.');
  assert.equal(await isConfigured(env), true);
});

for (const status of [401, 403]) {
  test('test with a ' + status + ' on projects reports the rejected token and remembers it', async () => {
    const env = await connected();
    fail(env, 'GET', '/projects', status);
    const reply = await env.config({ type: 'test' });
    assert.equal(reply.ok, false);
    assert.equal(reply.message, 'Reached Vikunja 2.8.0 at vikunja.example.com.');
    assert.equal(reply.error, TOKEN_REJECTED_TEXT);
    assert.equal(await isConfigured(env), false);
  });
}

test('test with an HTTP error on projects says so', async () => {
  const env = await connected();
  fail(env, 'GET', '/projects', 500);
  const reply = await env.config({ type: 'test' });
  assert.equal(reply.ok, false);
  assert.equal(reply.message, 'Reached Vikunja 2.8.0 at vikunja.example.com.');
  assert.equal(reply.error, 'Vikunja answered with error 500 for your projects.');
  assert.equal(await isConfigured(env), true);
});

test('test that reaches /info but not the user reports the network error', async () => {
  const env = await connected();
  fail(env, 'GET', '/user', 'down');
  const reply = await env.config({ type: 'test' });
  assert.equal(reply.ok, false);
  assert.equal(reply.message, 'Reached Vikunja 2.8.0 at vikunja.example.com.');
  assert.equal(reply.error, UNREACHABLE_TEXT);
});

test('test that times out on projects reports the timeout', async () => {
  const env = await connected();
  fail(env, 'GET', '/projects', 'hang');
  const reply = await env.config({ type: 'test' });
  assert.equal(reply.ok, false);
  assert.equal(reply.error, TIMEOUT_TEXT);
});

// ---- save ----

test('save that reaches /info but not the user keeps the token unsaved', async () => {
  const env = load();
  fail(env, 'GET', '/user', 'down');
  const reply = await env.config({ type: 'save', address: 'vikunja.example.com', token: 'tk_good' });
  assert.equal(reply.ok, false);
  assert.equal(reply.error, UNREACHABLE_TEXT + ' The token was not saved.');
  assert.equal(reply.state.tokenSaved, false);
  assert.equal(env.secure.size, 0);
});

test('save with an HTTP error on the user keeps the token unsaved', async () => {
  const env = load();
  fail(env, 'GET', '/user', 500);
  const reply = await env.config({ type: 'save', address: 'vikunja.example.com', token: 'tk_good' });
  assert.equal(reply.ok, false);
  assert.equal(reply.error, 'Vikunja answered with error 500. The token was not saved.');
  assert.equal(env.secure.size, 0);
});

test('a rejected new token leaves the saved token and its state alone', async () => {
  const env = await connected();
  fail(env, 'GET', '/user', 403);
  const reply = await env.config({ type: 'save', address: 'vikunja.example.com', token: 'tk_other' });
  assert.equal(reply.ok, false);
  assert.match(reply.error, /^Vikunja rejected that token\. .* The token was not saved\.$/);
  assert.equal(JSON.parse(env.secure.get('vikunja.token.v1')).token, 'tk_good');
  assert.equal(env.store('vikunja.config.v1').authFailed, false);
  assert.deepEqual(env.refreshed, [['reminders/configured', 'reminders/list']]);
  env.server.override = null;
  assert.equal(await isConfigured(env), true);
});

// ---- create ----

test('a 403 on the user while finding the default project answers AUTH_REQUIRED and remembers it', async () => {
  const env = await connected();
  fail(env, 'GET', '/user', 403);
  const r = await env.create({ title: 'X' });
  assert.deepEqual(r.error, { code: 'AUTH_REQUIRED', message: TOKEN_REJECTED_TEXT });
  assert.deepEqual(env.notAdded().map((e) => e.reason), ['Vikunja rejected the API token.']);
  assert.deepEqual(env.refreshed, [['reminders/configured', 'reminders/list']]);
  assert.equal(await isConfigured(env), false);
});

test('an HTTP error on the user while finding the default project keeps the reminder in "not added"', async () => {
  const env = await connected();
  fail(env, 'GET', '/user', 500);
  const r = await env.create({ title: 'X' });
  assert.deepEqual(r.error, { code: 'UNKNOWN', message: 'Vikunja answered with error 500 (boom). Try again later.' });
  assert.deepEqual(env.notAdded().map((e) => [e.reason, e.projectId]), [['Vikunja answered with error 500: boom.', null]]);
  assert.equal(await isConfigured(env), true);
});

test('a 403 on the default project says the default project no longer exists', async () => {
  const env = await connected();
  fail(env, 'PUT', '/projects/2/tasks', 403);
  const r = await env.create({ title: 'X' });
  assert.equal(r.error.code, 'UNKNOWN');
  assert.match(r.error.message, /^Your default project in Vikunja no longer exists/);
  assert.equal(await isConfigured(env), true);
});

test('an HTTP error on create keeps the reminder in "not added"', async () => {
  const env = await connected();
  fail(env, 'PUT', '/projects/3/tasks', 500);
  const r = await env.create({ title: 'X', instanceId: '3' });
  assert.deepEqual(r.error, { code: 'UNKNOWN', message: 'Vikunja answered with error 500 (boom). Try again later.' });
  assert.deepEqual(env.notAdded().map((e) => [e.reason, e.projectId]), [['Vikunja answered with error 500: boom.', 3]]);
  assert.equal(await isConfigured(env), true);
});

for (const status of [401, 403, 500, 'down']) {
  test('a created task is named "project <id>" when its name lookup gets ' + status + ', and the token is kept', async () => {
    const env = await connected();
    env.server.projects.push({ id: 9, title: 'New one', parent_project_id: 0, is_archived: false });
    fail(env, 'GET', '/projects/9', status);
    const r = await env.create({ title: 'Milk', instanceId: '9' });
    assert.equal(r.ok.text, 'Created Vikunja task “Milk” in project 9.');
    assert.deepEqual(env.refreshed, []);
    env.server.override = null;
    assert.equal(await isConfigured(env), true);
  });
}

// ---- duplicate check ----

test('a 401 on the duplicate check moves the reminder to "not added" and remembers the rejected token', async () => {
  const env = await connected();
  queue(env, [['p1', '3', true]]);
  fail(env, 'GET', '/tasks', 401);
  const sent = await env.fresh().config({ type: 'sendNow' });
  assert.equal(sent.ok, true);
  assert.equal(sent.message, '1 reminder could not be added; see "Not added".');
  assert.equal(sent.error, null);
  assert.equal(env.server.created().length, 0);
  assert.deepEqual(env.notAdded().map((e) => e.reason), ['Vikunja rejected the API token.']);
  env.server.override = null;
  assert.equal(await isConfigured(env), false);
});

for (const status of [403, 500]) {
  test('a ' + status + ' on the duplicate check is ignored and the task is created', async () => {
    const env = await connected();
    queue(env, [['p1', '3', true]]);
    fail(env, 'GET', '/tasks', status);
    const sent = await env.fresh().config({ type: 'sendNow' });
    assert.equal(sent.message, 'Sent 1 pending reminder.');
    assert.deepEqual(env.server.created().map((q) => q.body.title), ['p1']);
    assert.equal(await isConfigured(env), true);
  });
}

test('no answer to the duplicate check keeps the reminder pending without creating it', async () => {
  const env = await connected();
  queue(env, [['p1', '3', true]]);
  fail(env, 'GET', '/tasks', 'down');
  const sent = await env.fresh().config({ type: 'sendNow' });
  assert.equal(sent.ok, false);
  assert.equal(sent.error, UNREACHABLE_TEXT);
  assert.equal(env.server.created().length, 0);
  assert.deepEqual(env.pending().map((e) => [e.args.title, e.checkDuplicate]), [['p1', true]]);
});

// ---- sendNow and retry ----

test('sendNow with no time left for a create request stops with the timeout text', async () => {
  const env = await connected();
  queue(env, [['a', '3'], ['b', '3'], ['c', null]]);
  // a 0-7 s, b 7-14 s, c's user lookup 14-18.5 s; its create would have 0.5 s, under the 1-second minimum.
  const slow = slowed(env, (url, init) => (init.method === 'PUT' ? 7000 : url.endsWith('/user') ? 4500 : 0));
  const sent = await slow.config({ type: 'sendNow' });
  assert.equal(sent.ok, false);
  assert.equal(sent.message, 'Sent 2 pending reminders.');
  assert.equal(sent.error, TIMEOUT_TEXT);
  assert.deepEqual(env.server.created().map((q) => q.body.title), ['a', 'b']);
  assert.deepEqual(env.pending().map((e) => [e.args.title, e.checkDuplicate, e.projectId]), [['c', true, null]]);
});

test('retry with a rejected token says so and remembers it', async () => {
  const env = await connected();
  env.server.user.settings.default_project_id = 0;
  await env.create({ title: 'one' });
  const [entry] = env.notAdded();
  env.server.token = 'tk_new';
  env.refreshed.length = 0;
  const reply = await env.config({ type: 'retry', id: entry.id });
  assert.equal(reply.ok, false);
  assert.equal(reply.error, TOKEN_REJECTED_TEXT);
  assert.deepEqual(env.notAdded().map((e) => e.reason), ['Vikunja rejected the API token.']);
  assert.deepEqual(env.refreshed, [['reminders/configured', 'reminders/list']]);
  assert.equal(await isConfigured(env), false);
});

test('retry with no answer names the host and keeps the reminder', async () => {
  const env = await connected();
  env.server.user.settings.default_project_id = 0;
  await env.create({ title: 'one' });
  const [entry] = env.notAdded();
  env.server.mode = 'down';
  const reply = await env.config({ type: 'retry', id: entry.id });
  assert.equal(reply.ok, false);
  assert.equal(reply.error, UNREACHABLE_TEXT);
  assert.equal(env.notAdded().length, 1);
});
