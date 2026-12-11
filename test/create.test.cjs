const test = require('node:test');
const assert = require('node:assert/strict');
const { connected, load, response } = require('./harness.cjs');

const PENDING_TEXT = 'Vikunja unreachable; saved on the phone and will be added when it is reachable.';

test('a reminder without a due time goes to the default project with no task alert', async () => {
  const env = await connected();
  const r = await env.create({ title: 'Call the dentist' });
  assert.equal(r.ok.text, 'Created Vikunja task “Call the dentist” in Inbox.');
  const put = env.server.created()[0];
  assert.equal(put.url, 'https://vikunja.example.com/api/v1/projects/2/tasks');
  assert.deepEqual(put.body, { title: 'Call the dentist', description: '' });
  assert.equal(put.headers.Authorization, 'Bearer tk_good');
  assert.equal(r.ok.url, 'https://vikunja.example.com/tasks/100');
});

test('the title is sent as given, without quick-add parsing', async () => {
  const env = await connected();
  await env.create({ title: 'Buy *milk +Home !3 tomorrow' });
  assert.equal(env.server.created()[0].body.title, 'Buy *milk +Home !3 tomorrow');
});

test('due_iso without notify_before_ms gets a task alert at the due time, formatted in Europe/Oslo', async () => {
  const env = await connected();
  const r = await env.create({ title: 'Call the dentist', due_iso: '2026-12-12T09:00:00+01:00', timezone: 'Europe/Oslo' });
  assert.equal(r.ok.text, 'Created Vikunja task “Call the dentist” in Inbox, due 2026-12-12 09:00 Europe/Oslo.');
  assert.deepEqual(env.server.created()[0].body, {
    title: 'Call the dentist', description: '', due_date: '2026-12-12T09:00:00+01:00',
    reminders: [{ relative_to: 'due_date', relative_period: 0 }],
  });
});

test('notify_before_ms becomes a negative relative_period in seconds', async () => {
  const env = await connected();
  await env.create({ title: 'Meeting', due_iso: '2026-12-12T09:00:00+01:00', timezone: 'Europe/Oslo', notify_before_ms: 900000 });
  assert.deepEqual(env.server.created()[0].body.reminders, [{ relative_to: 'due_date', relative_period: -900 }]);
});

test('notify_before_ms without due_iso is ignored', async () => {
  const env = await connected();
  const r = await env.create({ title: 'Meeting', notify_before_ms: 900000 });
  assert.deepEqual(env.server.created()[0].body, { title: 'Meeting', description: '' });
  assert.equal(r.ok.text, 'Created Vikunja task “Meeting” in Inbox.');
});

test('the due time is stated in the request time zone, whatever offset due_iso uses', async () => {
  const env = await connected();
  const cases = [
    [{ due_iso: '2026-08-27T14:30:00-07:00', timezone: 'America/Los_Angeles' }, '2026-08-27 14:30 America/Los_Angeles'],
    [{ due_iso: '2026-12-12T08:00:00Z', timezone: 'Europe/Oslo' }, '2026-12-12 09:00 Europe/Oslo'],
    [{ due_iso: '2026-07-01T23:30:00+02:00', timezone: 'Europe/Oslo' }, '2026-07-01 23:30 Europe/Oslo'],
    [{ due_iso: '2026-12-12T09:00:00+01:00', timezone: 'America/Los_Angeles' }, '2026-12-12 00:00 America/Los_Angeles'],
    [{ due_iso: '2026-03-01T07:00:00.000Z', timezone: 'Asia/Kolkata' }, '2026-03-01 12:30 Asia/Kolkata'],
  ];
  for (const [args, expected] of cases) {
    const r = await env.create(Object.assign({ title: 'X' }, args));
    assert.equal(r.ok.text, 'Created Vikunja task “X” in Inbox, due ' + expected + '.');
  }
  assert.equal(env.server.created()[1].body.due_date, '2026-12-12T08:00:00Z');
});

test('without a valid timezone the phone time zone is used', async () => {
  const env = await connected();
  const phone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const expected = env.internals.formatDue('2026-12-12T08:00:00Z', phone);
  assert.ok(expected.endsWith(' ' + phone));
  for (const timezone of [undefined, 'Not/AZone']) {
    const r = await env.create({ title: 'X', due_iso: '2026-12-12T08:00:00Z', timezone });
    assert.equal(r.ok.text, 'Created Vikunja task “X” in Inbox, due ' + expected + '.');
  }
});

test('due_iso without seconds is completed to full RFC 3339', async () => {
  const env = await connected();
  await env.create({ title: 'X', due_iso: '2026-12-12T09:00+01:00', timezone: 'Europe/Oslo' });
  assert.equal(env.server.created()[0].body.due_date, '2026-12-12T09:00:00+01:00');
});

test('a list item with instanceId goes to that project, named "Parent / Child"', async () => {
  const env = await connected();
  const r = await env.create({ title: 'Milk', instanceId: '4' });
  assert.equal(env.server.created()[0].url, 'https://vikunja.example.com/api/v1/projects/4/tasks');
  assert.equal(r.ok.text, 'Created Vikunja task “Milk” in Home / Shopping.');
  // The default project is not looked up when a project is named.
  assert.ok(!env.server.requests.some((q) => q.url.endsWith('/user')));
});

test('a project missing from the cached list is named by fetching it', async () => {
  const env = await connected();
  env.server.projects.push({ id: 9, title: 'New one', parent_project_id: 0, is_archived: false });
  const r = await env.create({ title: 'Milk', instanceId: '9' });
  assert.equal(r.ok.text, 'Created Vikunja task “Milk” in New one.');
});

test('no default project in Vikunja fails with the plan text and keeps the reminder in "not added"', async () => {
  const env = await connected();
  env.server.user.settings.default_project_id = 0;
  const r = await env.create({ title: 'Call the dentist' });
  assert.equal(r.error.code, 'UNKNOWN');
  assert.match(r.error.message, /^Set a default project in Vikunja/);
  assert.equal(env.server.created().length, 0);
  assert.equal(env.notAdded().length, 1);
  assert.equal(env.notAdded()[0].reason, 'No default project is set in Vikunja.');
});

test('a deleted project creates nothing, goes to "not added" and says the project no longer exists', async () => {
  const env = await connected();
  const r = await env.create({ title: 'Milk', instanceId: '77' });
  assert.equal(r.error.code, 'UNKNOWN');
  assert.match(r.error.message, /no longer exists/);
  assert.equal(env.server.tasks.length, 0);
  const [entry] = env.notAdded();
  assert.equal(entry.args.title, 'Milk');
  assert.match(entry.reason, /no longer exists/);
  // The plugin never falls back to another project.
  assert.equal(env.server.created().length, 1);
  assert.equal(env.server.created()[0].url.endsWith('/projects/77/tasks'), true);
});

test('a 403 on the project is treated as the project being gone', async () => {
  const env = await connected();
  env.server.override = (req) => (req.method === 'PUT' ? response(403, { code: 0, message: 'Forbidden' }) : undefined);
  const r = await env.create({ title: 'Milk', instanceId: '4' });
  assert.equal(r.error.code, 'UNKNOWN');
  assert.match(r.error.message, /no longer exists/);
  assert.equal(env.notAdded().length, 1);
});

test('a 401 answers AUTH_REQUIRED, keeps the reminder and makes reminders/configured false', async () => {
  const env = await connected();
  assert.equal((await env.source('configured')).data.instances[0].properties.configured.boolean.value, true);
  env.server.token = 'tk_other';
  const r = await env.create({ title: 'Call the dentist', instanceId: '3' });
  assert.equal(r.error.code, 'AUTH_REQUIRED');
  assert.equal(env.notAdded().length, 1);
  assert.equal(env.notAdded()[0].reason, 'Vikunja rejected the API token.');
  const configured = await env.fresh().source('configured');
  assert.equal(configured.data.instances[0].properties.configured.boolean.value, false);
  assert.deepEqual(env.refreshed.at(-1), ['reminders/configured', 'reminders/list']);
});

test('malformed input answers INVALID_ARGS and keeps nothing', async () => {
  const env = await connected();
  const bad = [
    {},
    { title: '   ' },
    { title: 5 },
    { title: 'X', due_iso: 'tomorrow at nine' },
    { title: 'X', due_iso: '2026-12-12T09:00:00' },
    { title: 'X', due_iso: '2026-02-30T09:00:00Z' },
    { title: 'X', due_iso: '2026-12-12T09:00:00Z', notify_before_ms: -1 },
    { title: 'X', due_iso: '2026-12-12T09:00:00Z', notify_before_ms: 1.5 },
    { title: 'X', instanceId: 'shopping' },
    { title: 'X', instanceId: '' },
    { title: 'X', timezone: 42 },
  ];
  for (const args of bad) {
    const r = await env.create(args);
    assert.equal(r.error && r.error.code, 'INVALID_ARGS', JSON.stringify(args));
  }
  assert.equal(env.server.requests.length, 0);
  assert.equal(env.pending().length, 0);
  assert.equal(env.notAdded().length, 0);
});

test('Vikunja refusing the task (400) is INVALID_ARGS and nothing is kept', async () => {
  const env = await connected();
  env.server.override = (req) => (req.method === 'PUT' ? response(400, { code: 4001, message: 'Task title cannot be empty.' }) : undefined);
  const r = await env.create({ title: 'X' });
  assert.equal(r.error.code, 'INVALID_ARGS');
  assert.match(r.error.message, /Task title cannot be empty/);
  assert.equal(env.notAdded().length, 0);
});

test('not configured answers AUTH_REQUIRED without any request', async () => {
  const env = load();
  const r = await env.create({ title: 'X' });
  assert.equal(r.error.code, 'AUTH_REQUIRED');
  assert.equal(env.server.requests.length, 0);
});

test('an unreachable server keeps the reminder as pending and answers the pending text', async () => {
  const env = await connected();
  env.server.mode = 'down';
  const r = await env.create({ title: 'Call the dentist', due_iso: '2026-12-12T09:00:00+01:00', timezone: 'Europe/Oslo' });
  assert.equal(r.ok.text, PENDING_TEXT);
  const [entry] = env.pending();
  assert.equal(entry.args.title, 'Call the dentist');
  assert.equal(entry.origin, 'https://vikunja.example.com:443');
  assert.equal(entry.firstAttempt, env.clock.now);
  assert.equal(entry.checkDuplicate, false);
});

test('a blocked host keeps the reminder and answers ok, saying to allow the host', async () => {
  const env = await connected();
  env.server.mode = 'blocked';
  const r = await env.create({ title: 'X', instanceId: '3' });
  // Not an error: the Index feed would offer a retry that creates the task twice.
  assert.equal(r.error, undefined);
  assert.equal(r.ok.text, "Vikunja isn't allowed yet; saved on the phone. Allow vikunja.example.com for the Vikunja plugin in the Pebble app and it will be added.");
  assert.equal(env.pending().length, 1);
});

test('a slow server times out after 8 seconds and the reminder is pending with a duplicate check', async () => {
  const env = await connected();
  env.server.mode = 'hang';
  const r = await env.create({ title: 'X', instanceId: '3' });
  assert.equal(r.ok.text, PENDING_TEXT);
  assert.equal(r.elapsed, 8000);
  assert.equal(env.pending()[0].checkDuplicate, true);
  assert.equal(env.pending()[0].projectId, 3);
});

test('a timeout while finding the default project is pending without a duplicate check', async () => {
  const env = await connected();
  env.server.override = (req) => (req.url.endsWith('/user') ? 'hang' : undefined);
  const r = await env.create({ title: 'X' });
  assert.equal(r.ok.text, PENDING_TEXT);
  assert.equal(env.pending()[0].checkDuplicate, false);
  assert.equal(env.server.created().length, 0);
});

test('an overdue pending reminder is created unchanged', async () => {
  const env = await connected();
  env.server.mode = 'down';
  await env.create({ title: 'Old', due_iso: '2026-12-11T12:30:00Z', timezone: 'UTC' });
  env.clock.now += 24 * 3600 * 1000;
  env.server.mode = 'up';
  await env.fresh().create({ title: 'New' });
  const old = env.server.created().find((q) => q.body.title === 'Old');
  assert.equal(old.body.due_date, '2026-12-11T12:30:00Z');
  assert.deepEqual(old.body.reminders, [{ relative_to: 'due_date', relative_period: 0 }]);
});

test('without timers, as in the Pebble app on Android, saving the token and creating a task work', async () => {
  const env = await connected({ noTimers: true });
  const r = await env.create({ title: 'Call the dentist' });
  assert.equal(r.ok.text, 'Created Vikunja task “Call the dentist” in Inbox.');
  assert.equal(env.server.created().length, 1);
});

test('without timers, a server that is down still leaves the reminder pending', async () => {
  const env = await connected({ noTimers: true });
  env.server.mode = 'down';
  const r = await env.create({ title: 'X', instanceId: '3' });
  assert.equal(r.ok.text, PENDING_TEXT);
  assert.equal(env.pending().length, 1);
});
