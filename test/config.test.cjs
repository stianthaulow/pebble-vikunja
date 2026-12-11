const test = require('node:test');
const assert = require('node:assert/strict');
const { connected, load } = require('./harness.cjs');

function infoRequests(env) {
  return env.server.requests.filter((q) => q.url.endsWith('/info')).map((q) => q.url);
}

// ---- address discovery ----

for (const [label, address] of [
  ['a bare host', 'vikunja.example.com'],
  ['a web-app link', 'https://vikunja.example.com/projects/3/1'],
  ['an address ending in /api/v1', 'https://vikunja.example.com/api/v1/'],
]) {
  test('save finds the API base from ' + label, async () => {
    const env = load();
    const reply = await env.config({ type: 'save', address, token: 'tk_good' });
    assert.equal(reply.ok, true, reply.error);
    assert.equal(reply.state.apiBase, 'https://vikunja.example.com/api/v1');
    assert.equal(reply.state.address, address);
    assert.equal(reply.state.insecure, false);
    assert.equal(reply.message, 'Connected to Vikunja 2.8.0 as stian.');
  });
}

test('a web-app link tries the typed address first, then the site root', async () => {
  const env = load();
  await env.config({ type: 'save', address: 'https://vikunja.example.com/projects/3/1', token: '' });
  assert.deepEqual(infoRequests(env), [
    'https://vikunja.example.com/projects/3/1/api/v1/info',
    'https://vikunja.example.com/api/v1/info',
  ]);
});

test('an instance under a sub-path is found at the typed address', async () => {
  const env = load({ serverOptions: { prefix: '/vikunja', frontendUrl: '' } });
  const reply = await env.config({ type: 'save', address: 'https://vikunja.example.com/vikunja', token: 'tk_good' });
  assert.equal(reply.state.apiBase, 'https://vikunja.example.com/vikunja/api/v1');
  // Without frontend_url, project links use the site the API is under.
  const list = await env.source('list');
  assert.equal(list.data.instances[0].properties.url.longText.text, 'https://vikunja.example.com/vikunja/projects/2');
});

test('an http:// address is accepted with the insecure flag', async () => {
  const env = load({ serverOptions: { origin: 'http://192.168.1.96:3456', frontendUrl: 'http://192.168.1.96:3456/' } });
  const reply = await env.config({ type: 'save', address: 'http://192.168.1.96:3456', token: 'tk_good' });
  assert.equal(reply.ok, true, reply.error);
  assert.equal(reply.state.insecure, true);
  assert.equal(reply.state.host, '192.168.1.96');
  assert.equal(reply.state.apiBase, 'http://192.168.1.96:3456/api/v1');
});

test('an address with no Vikunja behind it is refused', async () => {
  const env = load();
  env.server.version = undefined;
  env.server.override = (req) => (req.url.endsWith('/info') ? require('./harness.cjs').response(200, '<html>') : undefined);
  const reply = await env.config({ type: 'save', address: 'vikunja.example.com', token: 'tk_good' });
  assert.equal(reply.ok, false);
  assert.match(reply.error, /No Vikunja answered/);
  assert.equal(reply.state.apiBase, null);
});

test('invalid addresses are refused before any request', async () => {
  const env = load();
  for (const address of ['', 'ftp://x.example', 'https://user:pw@x.example', 'https://x.example\\evil', 'https://bad host']) {
    const reply = await env.config({ type: 'save', address, token: '' });
    assert.equal(reply.ok, false, address);
    assert.ok(reply.error, address);
  }
  assert.equal(env.server.requests.length, 0);
});

test('parseAddress ties the token to scheme, host and port', () => {
  const { parseAddress } = load().internals;
  assert.equal(parseAddress('Vikunja.Example.com').origin, 'https://vikunja.example.com:443');
  assert.equal(parseAddress('https://vikunja.example.com:443/x').origin, 'https://vikunja.example.com:443');
  assert.equal(parseAddress('http://vikunja.example.com').origin, 'http://vikunja.example.com:80');
  assert.equal(parseAddress('https://vikunja.example.com:8443').root, 'https://vikunja.example.com:8443');
  assert.equal(parseAddress('https://h.example/sub/api/v1/projects').typed, 'https://h.example/sub');
});

test('an unreachable server tells the user to check their VPN or network', async () => {
  const env = load();
  env.server.mode = 'down';
  const reply = await env.config({ type: 'save', address: 'vikunja.example.com', token: 'tk_good' });
  assert.equal(reply.ok, false);
  assert.equal(reply.error, 'Could not reach Vikunja at vikunja.example.com. Check your VPN or network connection.');
});

test('a host the user has not allowed yet is named, with where to allow it', async () => {
  const env = load({ permissions: { 'Internet/vikunja.example.com': 'prompt' } });
  env.server.mode = 'blocked';
  const reply = await env.config({ type: 'save', address: 'vikunja.example.com', token: 'tk_good' });
  assert.equal(reply.ok, false);
  assert.match(reply.error, /Allow it in the Pebble app/);
  assert.equal(reply.state.host, 'vikunja.example.com');
  assert.equal(reply.state.permission, 'prompt');
});

test('a host waiting for approval is named even when the app blocks it with a plain Error', async () => {
  const env = load({ permissions: { 'Internet/vikunja.example.com': 'prompt' } });
  env.server.mode = 'pending-approval';
  const reply = await env.config({ type: 'save', address: 'vikunja.example.com', token: 'tk_good' });
  assert.equal(reply.ok, false);
  assert.match(reply.error, /isn't allowed to connect to vikunja\.example\.com/);
  assert.doesNotMatch(reply.error, /Could not reach/);
});

test('a plain Error with the host granted is still reported as unreachable', async () => {
  const env = load();
  env.server.mode = 'pending-approval';
  const reply = await env.config({ type: 'save', address: 'vikunja.example.com', token: 'tk_good' });
  assert.match(reply.error, /^Could not reach Vikunja at vikunja\.example\.com\./);
});

test('a denied host is reported without trying to connect', async () => {
  const env = load({ permissions: { 'Internet/vikunja.example.com': 'denied' } });
  const reply = await env.config({ type: 'save', address: 'vikunja.example.com', token: 'tk_good' });
  assert.equal(reply.ok, false);
  assert.equal(reply.state.permission, 'denied');
  assert.equal(env.server.requests.length, 0);
});

// ---- token ----

test('the token is stored in secureStorage only and never returned to the page', async () => {
  const env = await connected();
  const replies = [];
  for (const msg of [{ type: 'getState' }, { type: 'test' }, { type: 'sendNow' }, { type: 'setOffered', projectId: 3, offered: false }]) {
    replies.push(await env.config(msg));
  }
  for (const reply of replies) assert.ok(!JSON.stringify(reply).includes('tk_good'));
  assert.ok(![...env.local.values()].some((v) => v.includes('tk_good')));
  assert.equal(JSON.parse(env.secure.get('vikunja.token.v1')).token, 'tk_good');
  assert.equal(replies[0].state.tokenSaved, true);
  assert.equal(replies[0].state.username, 'stian');
});

test('a rejected token is not saved, but the address is', async () => {
  const env = load();
  const reply = await env.config({ type: 'save', address: 'vikunja.example.com', token: 'tk_bad' });
  assert.equal(reply.ok, false);
  assert.match(reply.error, /rejected that token/);
  assert.equal(reply.state.tokenSaved, false);
  assert.equal(reply.state.apiBase, 'https://vikunja.example.com/api/v1');
  assert.equal(env.secure.size, 0);
});

test('an empty token keeps the saved one for the same origin', async () => {
  const env = await connected();
  const reply = await env.config({ type: 'save', address: 'https://vikunja.example.com/projects/2', token: '' });
  assert.equal(reply.ok, true);
  assert.equal(reply.state.tokenSaved, true);
  assert.match(reply.message, /^Address saved/);
});

test('saving a new token clears the rejected state and retries every "not added" reminder', async () => {
  const env = await connected();
  env.server.token = 'tk_new';
  await env.create({ title: 'one', instanceId: '3' });
  await env.create({ title: 'two' });
  assert.equal(env.notAdded().length, 2);
  const reply = await env.fresh().config({ type: 'save', address: 'vikunja.example.com', token: 'tk_new' });
  assert.equal(reply.ok, true, reply.error);
  assert.match(reply.message, /Added 2 reminders that were not added before\./);
  assert.deepEqual(env.server.tasks.map((t) => [t.title, t.project_id]), [['one', 3], ['two', 2]]);
  assert.deepEqual(reply.state.notAdded, []);
  const configured = await env.fresh().source('configured');
  assert.equal(configured.data.instances[0].properties.configured.boolean.value, true);
});

test('the automatic retry after a new token only sends reminders saved for this address', async () => {
  const env = await connected();
  env.server.token = 'tk_new';
  await env.create({ title: 'here' });
  const list = env.notAdded();
  list.push({
    id: 'old-1', origin: 'https://old.example:443', host: 'old.example', args: { title: 'elsewhere' },
    projectId: null, projectName: null, checkDuplicate: false, firstAttempt: env.clock.now, reason: 'x', at: 'y',
  });
  env.local.set('vikunja.notAdded.v1', JSON.stringify(list));
  const reply = await env.fresh().config({ type: 'save', address: 'vikunja.example.com', token: 'tk_new' });
  assert.match(reply.message, / Added 1 reminder that was not added before\./);
  assert.deepEqual(env.server.tasks.map((t) => t.title), ['here']);
  assert.deepEqual(reply.state.notAdded.map((e) => e.title), ['elsewhere']);
  // A manual Retry still sends it, to the default project here.
  const retried = await env.config({ type: 'retry', id: 'old-1' });
  assert.equal(retried.ok, true, retried.error);
  assert.deepEqual(env.server.tasks.map((t) => [t.title, t.project_id]), [['here', 2], ['elsewhere', 2]]);
});

test('a deleted default project is looked up again on retry', async () => {
  const env = await connected();
  env.server.user.settings.default_project_id = 99;
  const r = await env.create({ title: 'to default' });
  assert.match(r.error.message, /default project in Vikunja no longer exists/);
  const [entry] = env.notAdded();
  assert.equal(entry.projectId, null);
  env.server.user.settings.default_project_id = 3;
  const retried = await env.config({ type: 'retry', id: entry.id });
  assert.equal(retried.ok, true, retried.error);
  assert.deepEqual(env.server.tasks.map((t) => [t.title, t.project_id]), [['to default', 3]]);
});

test('a deleted default project is looked up again by the automatic retry', async () => {
  const env = await connected();
  env.server.user.settings.default_project_id = 99;
  await env.create({ title: 'to default' });
  env.server.user.settings.default_project_id = 4;
  const reply = await env.fresh().config({ type: 'save', address: 'vikunja.example.com', token: 'tk_good' });
  assert.match(reply.message, /Added 1 reminder that was not added before/);
  assert.deepEqual(env.server.tasks.map((t) => [t.title, t.project_id]), [['to default', 4]]);
});

test('a retry that times out turns the duplicate check on, so the next retry does not add it twice', async () => {
  const env = await connected();
  env.server.projects = env.server.projects.filter((p) => p.id !== 4);
  await env.create({ title: 'Milk', instanceId: '4' });
  const [entry] = env.notAdded();
  assert.equal(entry.checkDuplicate, false);
  env.server.projects.push({ id: 4, title: 'Shopping', parent_project_id: 3, is_archived: false });
  // The slow server creates the task but the answer never arrives.
  env.server.override = (req) => {
    if (req.method !== 'PUT') return undefined;
    env.server.tasks.push({ id: 60, title: 'Milk', project_id: 4, created: new Date(req.at).toISOString() });
    return 'hang';
  };
  const slow = await env.config({ type: 'retry', id: entry.id });
  assert.equal(slow.ok, false);
  assert.deepEqual(env.notAdded().map((e) => [e.checkDuplicate, e.projectId]), [[true, 4]]);
  env.server.override = null;
  const again = await env.config({ type: 'retry', id: entry.id });
  assert.equal(again.ok, true, again.error);
  assert.equal(env.server.tasks.length, 1);
  assert.deepEqual(again.state.notAdded, []);
});

// ---- state ----

test('getState returns the protocol state shape, with the default project marked', async () => {
  const env = await connected();
  const reply = await env.config({ type: 'getState' });
  assert.equal(reply.ok, true);
  assert.equal(reply.error, null);
  assert.deepEqual(Object.keys(reply.state).sort(), [
    'address', 'apiBase', 'defaultProjectId', 'defaultProjectMissing', 'host', 'insecure', 'notAdded',
    'pendingCount', 'permission', 'projects', 'tokenSaved', 'username', 'version',
  ]);
  assert.equal(reply.state.version, '2.8.0');
  assert.equal(reply.state.permission, 'granted');
  assert.equal(reply.state.host, 'vikunja.example.com');
  assert.equal(reply.state.defaultProjectId, 2);
  assert.equal(reply.state.defaultProjectMissing, false);
  assert.deepEqual(reply.state.projects, [
    { id: 2, name: 'Inbox', offered: true, isDefault: true },
    { id: 3, name: 'Home', offered: true, isDefault: false },
    { id: 4, name: 'Home / Shopping', offered: true, isDefault: false },
  ]);
});

test('getState before setup is empty and not an error', async () => {
  const env = load();
  const reply = await env.config({ type: 'getState' });
  assert.equal(reply.ok, true);
  assert.equal(reply.state.address, null);
  assert.equal(reply.state.tokenSaved, false);
  assert.deepEqual(reply.state.projects, []);
  assert.equal(env.server.requests.length, 0);
});

test('getState warns when Vikunja has no default project', async () => {
  const env = await connected();
  env.server.user.settings.default_project_id = 0;
  const reply = await env.config({ type: 'getState' });
  assert.equal(reply.state.defaultProjectMissing, true);
  assert.equal(reply.state.defaultProjectId, null);
});

test('getState when Vikunja is unreachable has no projects and explains why', async () => {
  const env = await connected();
  env.server.mode = 'down';
  const reply = await env.config({ type: 'getState' });
  assert.equal(reply.ok, false);
  assert.match(reply.error, /Check your VPN or network/);
  assert.deepEqual(reply.state.projects, []);
});

test('getState sends pending reminders first and reports the count', async () => {
  const env = await connected();
  env.server.mode = 'down';
  await env.create({ title: 'p1', instanceId: '3' });
  assert.equal((await env.config({ type: 'getState' })).state.pendingCount, 1);
  env.server.mode = 'up';
  const reply = await env.config({ type: 'getState' });
  assert.equal(reply.message, 'Sent 1 pending reminder.');
  assert.equal(reply.state.pendingCount, 0);
});

test('test reports what worked', async () => {
  const env = await connected();
  const reply = await env.config({ type: 'test' });
  assert.equal(reply.ok, true);
  assert.equal(reply.message, 'Connected to Vikunja 2.8.0 as stian. 3 projects found.');
  assert.deepEqual(env.server.requests.map((q) => new URL(q.url).pathname), ['/api/v1/info', '/api/v1/user', '/api/v1/projects']);
});

test('test with a rejected token says the instance answered but the token did not work', async () => {
  const env = await connected();
  env.server.token = 'tk_new';
  const reply = await env.config({ type: 'test' });
  assert.equal(reply.ok, false);
  assert.equal(reply.message, 'Reached Vikunja 2.8.0 at vikunja.example.com.');
  assert.match(reply.error, /rejected the API token/);
});

test('setOffered excludes and re-offers a project and refreshes reminders/list', async () => {
  const env = await connected();
  const off = await env.config({ type: 'setOffered', projectId: 3, offered: false });
  assert.equal(off.ok, true);
  assert.deepEqual(env.refreshed.at(-1), ['reminders/list']);
  assert.equal(off.state.projects.find((p) => p.id === 3).offered, false);
  assert.deepEqual((await env.source('list')).data.instances.map((i) => i.instanceId), ['2', '4']);
  await env.config({ type: 'setOffered', projectId: 3, offered: true });
  assert.deepEqual((await env.source('list')).data.instances.map((i) => i.instanceId), ['2', '3', '4']);
  assert.equal((await env.config({ type: 'setOffered', projectId: '3', offered: false })).ok, false);
});

test('sendNow sends pending reminders, and says so when it cannot reach Vikunja', async () => {
  const env = await connected();
  env.server.mode = 'down';
  await env.create({ title: 'p1', instanceId: '3' });
  const failed = await env.config({ type: 'sendNow' });
  assert.equal(failed.ok, false);
  assert.match(failed.error, /Check your VPN or network/);
  assert.equal(failed.state.pendingCount, 1);
  env.server.mode = 'up';
  const sent = await env.config({ type: 'sendNow' });
  assert.equal(sent.ok, true);
  assert.equal(sent.message, 'Sent 1 pending reminder.');
  assert.equal(sent.state.pendingCount, 0);
  assert.equal((await env.config({ type: 'sendNow' })).message, 'No reminders are pending.');
});

test('retry adds one "not added" reminder; discard deletes one', async () => {
  const env = await connected();
  env.server.user.settings.default_project_id = 0;
  await env.create({ title: 'one' });
  await env.create({ title: 'two' });
  const [one, two] = env.notAdded();
  const again = await env.config({ type: 'retry', id: one.id });
  assert.equal(again.ok, false);
  assert.match(again.error, /^Set a default project in Vikunja/);
  env.server.user.settings.default_project_id = 3;
  const retried = await env.config({ type: 'retry', id: one.id });
  assert.equal(retried.ok, true);
  assert.equal(retried.message, 'Added “one”.');
  assert.deepEqual(retried.state.notAdded.map((e) => e.title), ['two']);
  const discarded = await env.config({ type: 'discard', id: two.id });
  assert.equal(discarded.ok, true);
  assert.deepEqual(discarded.state.notAdded, []);
  assert.equal((await env.config({ type: 'discard', id: two.id })).ok, false);
  assert.deepEqual(env.server.tasks.map((t) => [t.title, t.project_id]), [['one', 3]]);
});

test('a "not added" entry lists title, due time, project name, reason and time', async () => {
  const env = await connected();
  env.server.projects = env.server.projects.filter((p) => p.id !== 4);
  await env.create({ title: 'Milk', instanceId: '4', due_iso: '2026-12-12T09:00:00+01:00' });
  const entry = (await env.config({ type: 'getState' })).state.notAdded[0];
  assert.deepEqual(Object.keys(entry).sort(), ['at', 'due_iso', 'id', 'projectName', 'reason', 'title']);
  assert.equal(entry.title, 'Milk');
  assert.equal(entry.due_iso, '2026-12-12T09:00:00+01:00');
  assert.equal(entry.projectName, 'Home / Shopping');
  assert.equal(entry.at, '2026-12-11T12:00:00.000Z');
});

test('an unknown message gets a reply with state', async () => {
  const env = load();
  const reply = await env.config({ type: 'nope' });
  assert.equal(reply.ok, false);
  assert.ok(reply.error);
  assert.ok(reply.state);
});
