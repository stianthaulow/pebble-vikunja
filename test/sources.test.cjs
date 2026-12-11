const test = require('node:test');
const assert = require('node:assert/strict');
const { connected, load, makeClock, makeServer, START } = require('./harness.cjs');

test('reminders/configured is one instance, false before setup and true after', async () => {
  const env = load();
  const before = await env.source('configured');
  assert.deepEqual(before.data.instances, [{
    instanceId: 'vikunja',
    properties: {
      name: { shortText: { text: 'Vikunja' } },
      configured: { boolean: { value: false }, shortText: { text: 'Not connected' } },
    },
  }]);
  await env.config({ type: 'save', address: 'vikunja.example.com', token: 'tk_good' });
  const after = await env.fresh().source('configured');
  assert.equal(after.data.instances[0].properties.configured.boolean.value, true);
});

test('reminders/list offers every non-archived project with a positive id, named "Parent / Child"', async () => {
  const env = await connected();
  const r = await env.source('list');
  assert.deepEqual(r.data.instances, [
    { instanceId: '2', properties: { name: { shortText: { text: 'Inbox' } }, destination: { shortText: { text: 'Default Vikunja project' } }, url: { longText: { text: 'https://vikunja.example.com/projects/2' } } } },
    { instanceId: '3', properties: { name: { shortText: { text: 'Home' } }, destination: { shortText: { text: 'Vikunja project' } }, url: { longText: { text: 'https://vikunja.example.com/projects/3' } } } },
    { instanceId: '4', properties: { name: { shortText: { text: 'Home / Shopping' } }, destination: { shortText: { text: 'Vikunja project' } }, url: { longText: { text: 'https://vikunja.example.com/projects/4' } } } },
  ]);
});

test('excluded projects are left out, and projects created later are offered', async () => {
  const env = await connected();
  await env.config({ type: 'setOffered', projectId: 4, offered: false });
  await env.config({ type: 'setOffered', projectId: 2, offered: false });
  env.server.projects.push({ id: 10, title: 'Garden', parent_project_id: 3, is_archived: false });
  const r = await env.fresh().source('list');
  assert.deepEqual(r.data.instances.map((i) => i.properties.name.shortText.text), ['Home', 'Home / Garden']);
});

test('deeply nested names and many pages are read', async () => {
  const projects = [{ id: 1, title: 'A', parent_project_id: 0, is_archived: false }, { id: 2, title: 'B', parent_project_id: 1, is_archived: false }];
  for (let i = 3; i <= 120; i++) projects.push({ id: i, title: 'P' + i, parent_project_id: 2, is_archived: false });
  const clock = makeClock(START);
  const env = await connected({ clock, server: makeServer(clock, { projects }) });
  const r = await env.source('list');
  assert.equal(r.data.instances.length, 120);
  assert.equal(r.data.instances[119].properties.name.shortText.text, 'A / B / P120');
  assert.equal(env.server.requests.filter((q) => q.url.includes('/projects?')).length, 3);
});

test('reminders/list falls back to the last list read when Vikunja is unreachable', async () => {
  const env = await connected();
  await env.source('list');
  env.server.mode = 'hang';
  const r = await env.fresh().source('list');
  assert.equal(r.data.instances.length, 3);
  // Well within the app's 3-second timeout.
  assert.equal(r.answeredAfter, 1800);
});

test('the reminders/list budget covers every page, measured from the start of the call', async () => {
  const projects = [];
  for (let i = 1; i <= 60; i++) projects.push({ id: i, title: 'P' + i, parent_project_id: 0, is_archived: false });
  const clock = makeClock(START);
  const env = await connected({ clock, server: makeServer(clock, { projects }) });
  await env.source('list');
  env.server.delay = 1200;
  env.server.requests.length = 0;
  const r = await env.fresh().source('list');
  // Page 1 takes 1.2 s; page 2 would run past 1.8 s, so it isn't started and the cached list is used.
  assert.equal(r.answeredAfter, 1200);
  assert.equal(r.data.instances.length, 60);
  assert.equal(env.server.requests.filter((q) => q.url.includes('/projects?')).length, 1);
});

test('reminders/list without a cached list reports Vikunja unreachable', async () => {
  const env = await connected();
  env.local.delete('vikunja.projects.v1');
  env.server.mode = 'down';
  const r = await env.source('list');
  assert.equal(r.error.code, 'PLUGIN_UNAVAILABLE');
  assert.match(r.error.message, /Check your VPN or network/);
});

test('reminders/list before setup asks to connect', async () => {
  const r = await load().source('list');
  assert.equal(r.error.code, 'AUTH_REQUIRED');
});

test('reminders/list with a rejected token answers AUTH_REQUIRED', async () => {
  const env = await connected();
  env.server.token = 'tk_new';
  const r = await env.source('list');
  assert.equal(r.error.code, 'AUTH_REQUIRED');
});

test('unknown sources and actions are refused', async () => {
  const env = await connected();
  assert.equal((await env.source('other')).error.code, 'INVALID_REQUEST');
  const out = {};
  await env.handlers.action({ action: 'complete_task', args: {} }, { ok: () => {}, error: (code) => (out.code = code) });
  assert.equal(out.code, 'INVALID_REQUEST');
});
