// Vikunja plugin for Pebble Index 01: turns Index reminders into tasks in a self-hosted Vikunja.
//
// The address checks, the origin rule for the saved token, the permission check and the wording of the
// "not allowed" error are adapted from Webhook Actions (https://github.com/akiersky/Pebble-VoiceHook,
// src/plugin/index.js), Copyright (c) kiersky, MIT License.
//
// Each call runs in a fresh JS session, so all state lives in localStorage (config, offered projects,
// pending and "not added" reminders) and Pebble.secureStorage (the API token only).

var PRODUCT = 'Vikunja';

var CONFIG_KEY = 'vikunja.config.v1';
var EXCLUDED_KEY = 'vikunja.excluded.v1';
var PROJECTS_KEY = 'vikunja.projects.v1';
var PENDING_KEY = 'vikunja.pending.v1';
var NOT_ADDED_KEY = 'vikunja.notAdded.v1';
var FLUSH_LOCK_KEY = 'vikunja.flushLock.v1';
var TOKEN_KEY = 'vikunja.token.v1';

var REQUEST_TIMEOUT_MS = 8000;
// The app gives every call 20 seconds. No request runs past CALL_LIMIT_MS, and no pending reminder is
// started after FLUSH_START_LIMIT_MS.
var CALL_LIMIT_MS = 19000;
var FLUSH_START_LIMIT_MS = 15000;
var MIN_REQUEST_MS = 1000;
// The app reads reminders/list with a 3-second timeout: the project list must be read within
// LIST_BUDGET_MS of the call starting. Sources then send pending reminders for at most SOURCE_FLUSH_MS.
var LIST_BUDGET_MS = 1800;
var SOURCE_FLUSH_MS = 3000;
var PROJECT_NAME_BUDGET_MS = 3000;
var PER_PAGE = 50;
var MAX_PAGES = 20;
var MAX_TITLE_LENGTH = 4096;
var MAX_NOTIFY_BEFORE_MS = 2147483647;

var PENDING_TEXT = 'Vikunja unreachable; saved on the phone and will be added when it is reachable.';
var CONNECT_TEXT = 'Connect Vikunja in the Vikunja plugin\'s settings: enter your Vikunja address and an API token.';
var TOKEN_REJECTED_TEXT = 'Vikunja rejected the API token: it has expired, was deleted or is missing a permission. ' +
  'Create a new token in Vikunja (Settings → API tokens) with projects read_all, tasks create, tasks read_all and ' +
  'other user, and save it in the Vikunja plugin\'s settings.';
var NO_DEFAULT_TEXT = 'Set a default project in Vikunja (Settings → General → Default project), then retry.';

// ---- storage ----

function readJson(key, fallback) {
  try {
    var raw = localStorage.getItem(key);
    if (raw === null || raw === undefined || raw === '') return fallback;
    var value = JSON.parse(raw);
    return value === null || value === undefined ? fallback : value;
  } catch (e) {
    return fallback;
  }
}

function writeJson(key, value) {
  localStorage.setItem(key, JSON.stringify(value));
}

function loadConfig() {
  var config = readJson(CONFIG_KEY, null);
  return config && typeof config === 'object' ? config : null;
}

function saveConfig(config) {
  writeJson(CONFIG_KEY, config);
}

// The token is only returned for the origin it was saved for.
async function loadToken(config) {
  if (!config || !config.origin) return null;
  try {
    var raw = await Pebble.secureStorage.getItem(TOKEN_KEY);
    var stored = raw ? JSON.parse(raw) : null;
    if (stored && typeof stored.token === 'string' && stored.token && stored.origin === config.origin) return stored.token;
  } catch (e) {}
  return null;
}

async function saveToken(token, origin) {
  await Pebble.secureStorage.setItem(TOKEN_KEY, JSON.stringify({ token: token, origin: origin }));
}

async function deleteToken() {
  try { await Pebble.secureStorage.removeItem(TOKEN_KEY); } catch (e) {}
}

function readList(key) {
  var list = readJson(key, []);
  return Array.isArray(list) ? list : [];
}

function excludedIds(config) {
  var stored = readJson(EXCLUDED_KEY, null);
  if (!stored || !config || stored.origin !== config.origin || !Array.isArray(stored.ids)) return [];
  return stored.ids;
}

function cachedProjects(config) {
  var stored = readJson(PROJECTS_KEY, null);
  if (!stored || !config || stored.origin !== config.origin || !Array.isArray(stored.projects)) return null;
  return stored.projects;
}

function cachedProjectName(config, id) {
  var projects = cachedProjects(config) || [];
  for (var i = 0; i < projects.length; i++) if (projects[i].id === id) return projects[i].name;
  return null;
}

function newId() {
  return Date.now().toString(36) + '-' + Math.floor(Math.random() * 1e9).toString(36);
}

function refreshSources(sources) {
  try {
    if (typeof Pebble.refreshSources === 'function') Pebble.refreshSources(sources);
  } catch (e) {}
}

// ---- addresses (adapted from Webhook Actions' parseUrl, MIT) ----

// Accepts a bare host, a web-app link or an address ending in /api/v1. Returns the address to try first
// (as typed, without /api/v1), the site root, and the origin the token will be tied to.
function parseAddress(value) {
  var text = typeof value === 'string' ? value.trim() : '';
  if (!text) return { error: 'Enter the address you open Vikunja at, for example https://vikunja.example.com.' };
  if (text.length > 2000) return { error: 'That address is too long.' };
  // Browsers read a backslash as a slash, which would make a different host than the one shown here.
  if (text.indexOf('\\') !== -1) return { error: 'The address can\'t contain a backslash.' };
  if (!/^[A-Za-z][A-Za-z0-9+.-]*:\/\//.test(text)) text = 'https://' + text;
  var match = text.match(/^(https?):\/\/([^\/?#\s]+)([^?#\s]*)(?:[?#]\S*)?$/i);
  if (!match) return { error: 'Enter an address starting with https:// (or http://).' };
  var authority = match[2];
  if (authority.indexOf('@') !== -1) return { error: 'Leave the user name and password out of the address. The plugin signs in with an API token.' };
  var parts = authority.match(/^(\[[0-9A-Fa-f:.]+\]|[A-Za-z0-9.-]+)(?::(\d{1,5}))?$/);
  if (!parts || parts[1] === '.' || (parts[2] && parseInt(parts[2], 10) > 65535)) {
    return { error: 'The address\'s host isn\'t valid. Use letters, digits, dots and dashes, with an optional :port.' };
  }
  var host = parts[1].toLowerCase();
  var https = match[1].toLowerCase() === 'https';
  var scheme = https ? 'https' : 'http';
  var defaultPort = https ? '443' : '80';
  var port = parts[2] ? String(parseInt(parts[2], 10)) : defaultPort;
  var root = scheme + '://' + host + (port === defaultPort ? '' : ':' + port);
  var path = match[3].replace(/\/+$/, '');
  var api = path.search(/\/api\/v1(\/|$)/i);
  if (api !== -1) path = path.slice(0, api);
  return {
    typed: root + path,
    root: root,
    host: host.replace(/^\[|\]$/g, ''),
    https: https,
    origin: scheme + '://' + host + ':' + port,
  };
}

function originOf(url) {
  var parsed = parseAddress(url);
  return parsed.error ? null : parsed.origin;
}

function frontendBase(config) {
  var url = config && config.frontendUrl;
  if (typeof url !== 'string' || !/^https?:\/\/\S+$/i.test(url)) {
    url = config && config.apiBase ? config.apiBase.replace(/\/api\/v1$/, '') : '';
  }
  return url.replace(/\/+$/, '') + '/';
}

function projectUrl(config, id) {
  return frontendBase(config) + 'projects/' + id;
}

// ---- texts ----

function unreachableText(host) {
  return 'Could not reach Vikunja at ' + host + '. Check your VPN or network connection.';
}

function timeoutText(host) {
  return 'Vikunja at ' + host + ' did not answer in time. Check your VPN or network connection.';
}

function notAllowedText(host) {
  return 'Vikunja isn\'t allowed to connect to ' + host + ' yet. Allow it in the Pebble app: open the Vikunja ' +
    'plugin\'s Permissions and turn on "Connect to ' + host + '".';
}

function notAllowedPendingText(host) {
  return 'Vikunja isn\'t allowed yet; saved on the phone. Allow ' + host + ' for the Vikunja plugin in the Pebble app and it will be added.';
}

// kind: how a request failed ('timeout', 'notAllowed', 'unreachable' or 'budget').
function networkText(kind, host) {
  if (kind === 'notAllowed') return notAllowedText(host);
  if (kind === 'timeout' || kind === 'budget') return timeoutText(host);
  return unreachableText(host);
}

function serverMessage(data) {
  return data && typeof data.message === 'string' && data.message ? data.message : '';
}

// ---- time ----

function phoneTimeZone() {
  try {
    var zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
    if (zone) return zone;
  } catch (e) {}
  return 'UTC';
}

function validTimeZone(zone) {
  if (typeof zone !== 'string' || !zone) return false;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: zone });
    return true;
  } catch (e) {
    return false;
  }
}

function pad(n) {
  return (n < 10 ? '0' : '') + n;
}

// "2026-12-12 09:00 Europe/Oslo": the due time in the request's time zone, else the phone's.
function formatDue(iso, requestZone) {
  var zone = validTimeZone(requestZone) ? requestZone : phoneTimeZone();
  var date = new Date(iso);
  try {
    var parts = {};
    new Intl.DateTimeFormat('en-US', {
      timeZone: zone, year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
    }).formatToParts(date).forEach(function (part) { parts[part.type] = part.value; });
    var hour = parts.hour === '24' ? '00' : parts.hour;
    if (parts.year && parts.month && parts.day && hour && parts.minute) {
      return parts.year + '-' + parts.month + '-' + parts.day + ' ' + hour + ':' + parts.minute + ' ' + zone;
    }
  } catch (e) {}
  // Without time-zone data, give the wall time as written in due_iso, with its offset.
  var m = /^(\d{4}-\d{2}-\d{2})[Tt](\d{2}:\d{2})(?::\d{2}(?:\.\d+)?)?([Zz]|[+-]\d{2}:\d{2})$/.exec(iso);
  if (m) return m[1] + ' ' + m[2] + ' UTC' + (m[3].toUpperCase() === 'Z' ? '' : m[3]);
  return date.toISOString().slice(0, 16).replace('T', ' ') + ' UTC';
}

// An absolute RFC 3339 date-time with Z or a numeric offset. Seconds may be left out; they are added,
// because Vikunja only parses full RFC 3339.
function normalizeDue(value) {
  if (typeof value !== 'string') return null;
  var m = /^(\d{4})-(\d{2})-(\d{2})[Tt](\d{2}):(\d{2})(?::(\d{2})(\.\d+)?)?([Zz]|([+-])(\d{2}):(\d{2}))$/.exec(value.trim());
  if (!m) return null;
  var year = +m[1], month = +m[2], day = +m[3], hour = +m[4], minute = +m[5], second = m[6] ? +m[6] : 0;
  if (month < 1 || month > 12 || hour > 23 || minute > 59 || second > 59) return null;
  if (m[9] && (+m[10] > 23 || +m[11] > 59)) return null;
  var check = new Date(Date.UTC(year, month - 1, day));
  if (check.getUTCDate() !== day || check.getUTCMonth() !== month - 1) return null;
  var text = value.trim();
  if (!m[6]) text = text.slice(0, 16) + ':00' + text.slice(16);
  return isNaN(new Date(text).getTime()) ? null : text;
}

// ---- requests ----

function netError(kind) {
  var error = new Error('Vikunja request failed: ' + kind);
  error.kind = kind;
  return error;
}

function readBody(text) {
  if (typeof text !== 'string' || !text) return null;
  try { return JSON.parse(text); } catch (e) { return undefined; }
}

// The Pebble app gives plugins no timers on Android: reading setTimeout throws. Returns null then.
function timerApi() {
  try {
    if (typeof setTimeout === 'function' && typeof clearTimeout === 'function') {
      return { set: function (fn, ms) { return setTimeout(fn, ms); }, clear: function (id) { clearTimeout(id); } };
    }
  } catch (e) {}
  return null;
}

// One HTTP request with a timeout. Resolves to { status, data, url }; data is undefined when the body
// isn't JSON. Rejects with error.kind 'timeout', 'notAllowed' or 'unreachable'.
async function httpRequest(method, url, options) {
  var timeoutMs = options.timeoutMs;
  if (!(timeoutMs >= MIN_REQUEST_MS)) throw netError('budget');
  var headers = { Accept: 'application/json' };
  var init = { method: method, headers: headers };
  if (options.token) {
    headers.Authorization = 'Bearer ' + options.token;
    // A redirect could carry the token to another origin.
    init.redirect = 'error';
  }
  if (options.body !== undefined) {
    headers['Content-Type'] = 'application/json';
    init.body = JSON.stringify(options.body);
  }
  var controller = typeof AbortController === 'function' ? new AbortController() : null;
  if (controller) init.signal = controller.signal;
  var timers = timerApi();
  var timer = null;
  // Without timers only the app's own limit on the call bounds the request.
  var timeout = timers ? new Promise(function (resolve, reject) {
    timer = timers.set(function () {
      reject(netError('timeout'));
      if (controller) { try { controller.abort(); } catch (e) {} }
    }, timeoutMs);
  }) : null;
  var work = (async function () {
    var response = await fetch(url, init);
    var text = typeof response.text === 'function' ? await response.text() : '';
    var pages = null;
    try {
      pages = response.headers && typeof response.headers.get === 'function' ? response.headers.get('x-pagination-total-pages') : null;
    } catch (e) {}
    return {
      status: response.status, data: readBody(text), url: typeof response.url === 'string' ? response.url : '',
      totalPages: pages && /^\d+$/.test(String(pages)) ? parseInt(pages, 10) : null,
    };
  })();
  work.catch(function () {});
  try {
    return await (timeout ? Promise.race([work, timeout]) : work);
  } catch (error) {
    if (error && error.kind) throw error;
    var name = error && error.name;
    console.error(PRODUCT + ' request failed: ' + name + ': ' + (error && error.message));
    if (name === 'NotAllowedError') throw netError('notAllowed');
    // The Pebble app blocks a host that is waiting for approval with a plain Error.
    var permission = await permissionState(parseAddress(url).host);
    if (permission === 'prompt' || permission === 'denied') throw netError('notAllowed');
    throw netError('unreachable');
  } finally {
    if (timers && timer !== null) timers.clear(timer);
  }
}

// A session holds what one call needs: the config, the token (only for the origin it was saved for)
// and the call's deadline.
async function openSession(start) {
  var config = loadConfig();
  var token = await loadToken(config);
  return { config: config, token: token, start: start, deadline: start + CALL_LIMIT_MS };
}

function remaining(session) {
  return session.deadline - Date.now();
}

// ---- Vikunja client ----
//
// Every authenticated request to the saved instance goes through here. It resolves, never rejects, to
//   { ok: true, value, status, totalPages }  value is the parsed body (undefined when it isn't JSON), or
//   { ok: false, failure, text, status?, kind?, data? }
// where failure is 'auth' (the token was rejected, or there is none for this address), 'network' (no
// answer; kind is 'timeout', 'notAllowed', 'unreachable' or 'budget') or 'http' (any other non-2xx;
// data is the body). text is the message for the user. The client remembers a rejected token (so
// reminders/configured reports false) and forgets it again on the next success. A session with
// `trial` set (a token being tried before it is saved) never records a rejection.

// options: { body, maxMs (caps the 8-second timeout), authStatuses (the statuses that mean the token
// was rejected; default 401 and 403) }.
async function request(session, method, path, options) {
  options = options || {};
  var config = session.config;
  if (!config || !config.apiBase || !session.token || originOf(config.apiBase) !== config.origin) return rejected(session);
  var maxMs = options.maxMs === undefined ? REQUEST_TIMEOUT_MS : options.maxMs;
  var timeoutMs = Math.min(maxMs, REQUEST_TIMEOUT_MS, remaining(session));
  var result;
  try {
    result = await httpRequest(method, config.apiBase + path, { token: session.token, body: options.body, timeoutMs: timeoutMs });
  } catch (error) {
    return networkFailure(session, error.kind);
  }
  if (result.status >= 200 && result.status < 300) {
    if (config.authFailed) {
      config.authFailed = false;
      saveConfig(config);
      refreshSources(['reminders/configured', 'reminders/list']);
    }
    return { ok: true, value: result.data, status: result.status, totalPages: result.totalPages };
  }
  if ((options.authStatuses || [401, 403]).indexOf(result.status) !== -1) return rejected(session);
  return httpFailure(result.status, result.data);
}

function rejected(session) {
  if (!session.trial) markAuthFailed(session);
  return { ok: false, failure: 'auth', text: TOKEN_REJECTED_TEXT };
}

function networkFailure(session, kind) {
  return { ok: false, failure: 'network', kind: kind, text: networkText(kind, session.config.host) };
}

function httpFailure(status, data) {
  return { ok: false, failure: 'http', status: status, data: data, text: 'Vikunja answered with error ' + status + '.' };
}

// Remembers a rejected token, so reminders/configured reports false until a new one is saved.
function markAuthFailed(session) {
  var config = loadConfig();
  if (!config) return;
  config.authFailed = true;
  saveConfig(config);
  session.config = config;
  refreshSources(['reminders/configured', 'reminders/list']);
}

// The user's name and default project, saved to the config. value: { username, defaultProjectId }.
async function fetchUser(session) {
  var result = await request(session, 'GET', '/user');
  if (!result.ok) return result;
  var user = result.value;
  if (!user) return httpFailure(result.status, user);
  var defaultId = user.settings && typeof user.settings.default_project_id === 'number' ? user.settings.default_project_id : 0;
  var config = loadConfig();
  if (config && config.origin === session.config.origin) {
    config.username = user.username || null;
    config.defaultProjectId = defaultId > 0 ? defaultId : null;
    saveConfig(config);
    session.config = config;
  }
  return { ok: true, value: { username: user.username || null, defaultProjectId: defaultId > 0 ? defaultId : null } };
}

// All projects, page by page, saved as the last list read. value: [{ id, name }]. Archived ones are
// fetched too so a child of an archived parent is left out and nested names stay complete. `until`
// (epoch ms) bounds all pages together; the default is the call's deadline.
async function fetchProjects(session, until) {
  if (until === undefined) until = session.deadline;
  var raw = [];
  for (var page = 1; page <= MAX_PAGES; page++) {
    var result = await request(session, 'GET', '/projects?is_archived=true&per_page=' + PER_PAGE + '&page=' + page, { maxMs: until - Date.now() });
    if (!result.ok) return result;
    var items = Array.isArray(result.value) ? result.value : [];
    raw = raw.concat(items);
    if (result.totalPages !== null ? page >= result.totalPages : items.length < PER_PAGE) break;
  }
  var projects = shapeProjects(raw);
  writeJson(PROJECTS_KEY, { origin: session.config.origin, at: Date.now(), projects: projects });
  return { ok: true, value: projects };
}

// ---- address discovery ----

// GET /info at base (".../api/v1"). Resolves to { version, frontendUrl, apiBase } or null when no
// Vikunja answers there.
async function fetchInfo(base, timeoutMs) {
  var result = await httpRequest('GET', base + '/info', { timeoutMs: timeoutMs });
  if (result.status < 200 || result.status >= 300 || !result.data || typeof result.data.version !== 'string') return null;
  var apiBase = base;
  // Follow an http -> https upgrade: the token is then tied to the address that answered.
  if (result.url && /\/api\/v1\/info$/.test(result.url) && !parseAddress(result.url).error) apiBase = result.url.replace(/\/info$/, '');
  return {
    apiBase: apiBase,
    version: result.data.version.replace(/^v/, ''),
    frontendUrl: typeof result.data.frontend_url === 'string' ? result.data.frontend_url : '',
  };
}

// Tries <address as typed>/api/v1/info, then <site root>/api/v1/info, and returns the API base that answers.
async function discover(parsed, deadline) {
  var bases = [parsed.typed + '/api/v1'];
  if (parsed.root !== parsed.typed) bases.push(parsed.root + '/api/v1');
  for (var i = 0; i < bases.length; i++) {
    var info;
    try {
      info = await fetchInfo(bases[i], Math.min(REQUEST_TIMEOUT_MS, deadline - Date.now()));
    } catch (error) {
      return { error: networkText(error.kind, parsed.host), kind: error.kind };
    }
    if (info) {
      var found = parseAddress(info.apiBase);
      return {
        apiBase: info.apiBase.replace(/\/+$/, ''), version: info.version, frontendUrl: info.frontendUrl,
        origin: found.origin, host: found.host, insecure: !found.https,
      };
    }
  }
  return { error: 'No Vikunja answered at ' + parsed.typed + '. Enter the address you open Vikunja at in your browser.' };
}

async function permissionState(host) {
  try {
    if (host && Pebble.permissions && typeof Pebble.permissions.query === 'function') {
      var state = await Pebble.permissions.query('Internet/' + host);
      if (state === 'granted' || state === 'prompt' || state === 'denied') return state;
    }
  } catch (e) {}
  return null;
}

// ---- projects ----

// Every non-archived project with a positive id (no Favorites pseudo-project), named "Parent / Child".
function shapeProjects(raw) {
  var byId = {};
  raw.forEach(function (project) {
    if (project && typeof project.id === 'number') byId[project.id] = project;
  });
  function chain(project) {
    var names = [];
    var archived = false;
    var seen = {};
    var current = project;
    while (current && !seen[current.id] && names.length < 20) {
      seen[current.id] = true;
      names.unshift(String(current.title || '').trim() || ('Project ' + current.id));
      if (current.is_archived) archived = true;
      current = current.parent_project_id > 0 ? byId[current.parent_project_id] : null;
    }
    return { name: names.join(' / '), archived: archived };
  }
  var out = [];
  raw.forEach(function (project) {
    if (!project || typeof project.id !== 'number' || project.id <= 0) return;
    var named = chain(project);
    if (named.archived) return;
    out.push({ id: project.id, name: named.name });
  });
  return out;
}

async function projectName(session, id) {
  var cached = cachedProjectName(session.config, id);
  if (cached) return cached;
  // Only a name for the reply: a rejection here doesn't count against the token.
  var result = await request(session, 'GET', '/projects/' + id, { maxMs: PROJECT_NAME_BUDGET_MS, authStatuses: [] });
  return result.ok && result.value && result.value.title ? String(result.value.title) : 'project ' + id;
}

// ---- create_reminder ----

function has(args, key) {
  return Object.prototype.hasOwnProperty.call(args, key) && args[key] !== undefined && args[key] !== null;
}

// Returns { args } with only the fields the plugin uses, or { error } for INVALID_ARGS.
function validateArgs(raw) {
  if (!raw || typeof raw !== 'object') return { error: 'title is required.' };
  var title = typeof raw.title === 'string' ? raw.title : '';
  if (!title.trim()) return { error: 'title must be a non-empty string.' };
  if (title.length > MAX_TITLE_LENGTH) return { error: 'title can be at most ' + MAX_TITLE_LENGTH + ' characters.' };
  var args = { title: title };
  if (has(raw, 'due_iso')) {
    var due = normalizeDue(raw.due_iso);
    if (!due) return { error: 'due_iso must be an absolute RFC 3339 date-time with Z or a UTC offset, e.g. 2026-12-12T09:00:00+01:00.' };
    args.due_iso = due;
  }
  if (has(raw, 'timezone')) {
    if (typeof raw.timezone !== 'string' || !raw.timezone.trim()) return { error: 'timezone must be an IANA time-zone name.' };
    args.timezone = raw.timezone.trim();
  }
  if (has(raw, 'notify_before_ms')) {
    var lead = raw.notify_before_ms;
    if (typeof lead !== 'number' || !isFinite(lead) || Math.floor(lead) !== lead || lead < 0 || lead > MAX_NOTIFY_BEFORE_MS) {
      return { error: 'notify_before_ms must be an integer from 0 to ' + MAX_NOTIFY_BEFORE_MS + '.' };
    }
    args.notify_before_ms = lead;
  }
  if (has(raw, 'instanceId')) {
    var id = typeof raw.instanceId === 'number' ? String(raw.instanceId) : raw.instanceId;
    if (typeof id !== 'string' || !/^\s*[1-9]\d{0,15}\s*$/.test(id)) return { error: 'instanceId must be a Vikunja project id from reminders/list.' };
    args.instanceId = id.trim();
  }
  return { args: args };
}

// The task Vikunja gets: the title as given, due_date as given and one task alert relative to it.
// notify_before_ms without due_iso is ignored.
function taskBody(args) {
  var body = { title: args.title, description: '' };
  if (args.due_iso) {
    body.due_date = args.due_iso;
    var lead = typeof args.notify_before_ms === 'number' ? args.notify_before_ms : 0;
    body.reminders = [{ relative_to: 'due_date', relative_period: lead ? -Math.round(lead / 1000) : 0 }];
  }
  return body;
}

function createdText(args, name) {
  var text = 'Created Vikunja task “' + args.title + '” in ' + name;
  if (args.due_iso) text += ', due ' + formatDue(args.due_iso, args.timezone);
  return text + '.';
}

function authFailure() {
  return { kind: 'failed', code: 'AUTH_REQUIRED', message: TOKEN_REJECTED_TEXT, reason: 'Vikunja rejected the API token.', keep: true, auth: true };
}

// failure: the client's network failure.
function pendingOutcome(failure, projectId, sent) {
  return {
    kind: 'pending', projectId: projectId, notAllowed: failure.kind === 'notAllowed',
    // Once the create request has started, any failure but a refusal by the Pebble app (which blocks it
    // before it leaves the phone) or a request never started for lack of time may still have created
    // the task, so the next attempt checks first.
    maybeSent: !!sent && failure.kind !== 'notAllowed' && failure.kind !== 'budget',
    failure: failure,
  };
}

// Tries to turn one reminder into a task. item: { args, projectId?, checkDuplicate?, firstAttempt }.
// hooks.beforeSend runs just before the create request is sent. Never throws: every Vikunja failure
// becomes an outcome, and a rejected token (outcome.auth) is already remembered by the client.
async function attemptCreate(session, item, hooks) {
  var projectId = null;
  var sending = false;
  try {
    var args = item.args;
    projectId = item.projectId || (args.instanceId ? Number(args.instanceId) : null);
    var usedDefault = !args.instanceId;
    if (!projectId) {
      var user = await fetchUser(session);
      if (!user.ok) {
        if (user.failure === 'auth') return authFailure();
        if (user.failure === 'network') return pendingOutcome(user, null, false);
        return statusFailure(user.status, user.data, null, usedDefault);
      }
      if (!user.value.defaultProjectId) {
        return { kind: 'failed', code: 'UNKNOWN', message: NO_DEFAULT_TEXT, reason: 'No default project is set in Vikunja.', keep: true };
      }
      projectId = user.value.defaultProjectId;
    }

    if (item.checkDuplicate) {
      // Vikunja stores `created` in whole seconds, so the attempt time is rounded down. The title goes in
      // `s`, never in `filter`: quotes or & in a title break the filter parser.
      var since = new Date(Math.floor((item.firstAttempt || Date.now()) / 1000) * 1000).toISOString().replace(/\.\d{3}Z$/, 'Z');
      // A reminder for the default project is looked for in every project: an earlier attempt may have
      // gone to a default that has changed since.
      var filter = (usedDefault ? '' : 'project = ' + projectId + ' && ') + "created >= '" + since + "'";
      // Only a 401 means the token was rejected; any other error answer skips the check.
      var found = await request(session, 'GET', '/tasks?s=' + encodeURIComponent(args.title) + '&filter=' + encodeURIComponent(filter) +
        '&per_page=' + PER_PAGE, { authStatuses: [401] });
      if (!found.ok && found.failure === 'auth') return authFailure();
      if (!found.ok && found.failure === 'network') return pendingOutcome(found, projectId, false);
      if (found.ok && Array.isArray(found.value)) {
        var exists = found.value.some(function (task) {
          return task && task.title === args.title && sameDue(task.due_date, args.due_iso) &&
            (usedDefault || task.project_id === undefined || task.project_id === projectId);
        });
        if (exists) return { kind: 'duplicate', projectId: projectId };
      }
    }

    sending = true;
    if (hooks && hooks.beforeSend) hooks.beforeSend(projectId);
    // A 403 here means the project is gone or closed to this user, not a rejected token.
    var result = await request(session, 'PUT', '/projects/' + projectId + '/tasks', { body: taskBody(args), authStatuses: [401] });
    if (result.ok) return { kind: 'created', projectId: projectId, task: result.value || {} };
    if (result.failure === 'auth') return authFailure();
    if (result.failure === 'network') return pendingOutcome(result, projectId, true);
    if (result.status === 502 || result.status === 503 || result.status === 504) {
      // A proxy in front of Vikunja: the request may have reached it.
      return pendingOutcome(networkFailure(session, result.status === 504 ? 'timeout' : 'unreachable'), projectId, true);
    }
    return statusFailure(result.status, result.data, projectId, usedDefault);
  } catch (error) {
    // Only the phone's storage throws here. The reminder is kept as pending, checked for first if the
    // create request was about to be sent.
    console.error(PRODUCT + ' create failed: ' + (error && error.message));
    return pendingOutcome(networkFailure(session, 'unreachable'), projectId, sending);
  }
}

// Whether a task's due_date is the reminder's due time. Vikunja writes "no due date" as year 1, and may
// write the same instant with another offset.
function sameDue(taskDue, dueIso) {
  var at = typeof taskDue === 'string' ? Date.parse(taskDue) : NaN;
  var taskHasDue = !isNaN(at) && new Date(at).getUTCFullYear() > 1;
  if (!dueIso) return !taskHasDue;
  return taskHasDue && at === Date.parse(dueIso);
}

function statusFailure(status, data, projectId, usedDefault) {
  var detail = serverMessage(data);
  if ((status === 404 || status === 403) && projectId) {
    if (usedDefault) {
      return {
        kind: 'failed', code: 'UNKNOWN', keep: true, projectId: projectId,
        message: 'Your default project in Vikunja no longer exists. Set a new default project in Vikunja, then retry.',
        reason: 'The default project no longer exists in Vikunja.',
      };
    }
    return {
      kind: 'failed', code: 'UNKNOWN', keep: true, projectId: projectId, projectGone: true,
      message: 'That Vikunja project no longer exists' + (status === 403 ? ' or you can no longer add tasks to it' : '') +
        '. Nothing was created. The reminder is listed under "Not added" in the Vikunja plugin\'s settings.',
      reason: 'The project no longer exists in Vikunja' + (status === 403 ? ' or you can no longer add tasks to it' : '') + '.',
    };
  }
  if (status === 400 || status === 422) {
    return { kind: 'failed', code: 'INVALID_ARGS', keep: false, message: 'Vikunja refused the task' + (detail ? ': ' + detail : '.') };
  }
  return {
    kind: 'failed', code: 'UNKNOWN', keep: true, projectId: projectId,
    message: 'Vikunja answered with error ' + status + (detail ? ' (' + detail + ')' : '') + '. Try again later.',
    reason: 'Vikunja answered with error ' + status + (detail ? ': ' + detail : '') + '.',
  };
}

async function handleCreate(rawArgs, respond) {
  var start = Date.now();
  var valid = validateArgs(rawArgs);
  if (valid.error) {
    respond.error('INVALID_ARGS', valid.error);
    return;
  }
  var args = valid.args;
  var session = await openSession(start);
  var config = session.config;
  if (!config || !config.apiBase) {
    respond.error('AUTH_REQUIRED', CONNECT_TEXT);
    return;
  }
  var item = { id: newId(), origin: config.origin, host: config.host, args: args, firstAttempt: start };
  if (!session.token) {
    reminderOutbox.record(config, item, { kind: 'failed', keep: true, reason: 'No API token was saved.' });
    respond.error('AUTH_REQUIRED', 'Save a Vikunja API token in the Vikunja plugin\'s settings. The reminder is listed under "Not added" there.');
    return;
  }

  var outcome = await attemptCreate(session, item);
  if (outcome.kind === 'created') {
    var name = await projectName(session, outcome.projectId);
    var reply = { text: createdText(args, name) };
    if (outcome.task && typeof outcome.task.id === 'number') reply.url = frontendBase(session.config) + 'tasks/' + outcome.task.id;
    respond.ok(reply);
    await reminderOutbox.send(session);
    return;
  }
  if (outcome.kind === 'duplicate') {
    respond.ok({ text: createdText(args, await projectName(session, outcome.projectId)) });
    return;
  }
  reminderOutbox.record(config, item, outcome);
  if (outcome.kind === 'pending') {
    // An ok reply, so the Index feed doesn't offer a retry that would create the task twice.
    respond.ok({ text: outcome.notAllowed ? notAllowedPendingText(config.host) : PENDING_TEXT });
    return;
  }
  respond.error(outcome.code, outcome.message);
}

// ---- reminder outbox ----
//
// The reminder outbox keeps the Index reminders that are not tasks yet, in two lists that only this
// section reads or writes:
//   pending reminders (PENDING_KEY): Vikunja could not be reached. Sent on later calls.
//     { id, origin, host, args, projectId, firstAttempt, checkDuplicate }; projectId is null for the
//     default project, as in not-added reminders.
//   not-added reminders (NOT_ADDED_KEY): Vikunja or the setup said no. Sent only when the user retries
//     one, or for the current address after a new token is saved.
//     { id, origin, host, args, projectId, projectName, checkDuplicate, firstAttempt, reason, at }
//
// The rules for sending them, all in sendEach:
// - Oldest first: pending reminders by first attempt, not-added reminders in the order they were added.
// - Never twice. checkDuplicate (look for a task with the same title and due time, created since the
//   first attempt, before creating it) turns on once a
//   create request may have reached Vikunja (see pendingOutcome), and is stored just before each
//   create request in case the call ends mid-request. Once on it stays on, also when a pending
//   reminder moves to "not added", except: a not-added reminder from another address is sent without
//   the check, and moves to the current address (check on) once its create request is sent there.
// - The project: a reminder for the default project stores none and looks the default up again on
//   every attempt; its duplicate check looks in every project, since the default may have changed.
// - Never to another address. Pending reminders for another address move to "not added" (when the
//   address is saved, and before every send). A not-added reminder for a named project on another
//   address is never sent: the same id is a different project there. One for the default project
//   goes to the current default.
// - Stop at the first reminder that can't reach Vikunja, and at a rejected token.
// - Time: sending pending reminders starts nothing after FLUSH_START_LIMIT_MS or with less than two
//   MIN_REQUEST_MS left; the retry after a new token starts nothing after FLUSH_START_LIMIT_MS; the
//   user's Retry of one reminder is always started.
// - Only one call sends pending reminders at a time (FLUSH_LOCK_KEY).
var reminderOutbox = (function () {
  function titleOf(entry) {
    return entry && entry.args ? entry.args.title : '';
  }

  function addressChangedReason(host) {
    return 'Saved for ' + (host || 'another address') + ', which is no longer the Vikunja address, so it was not sent.';
  }

  function otherAddressReason(host) {
    return 'It was for a project on ' + (host || 'another address') + '. Add it in Vikunja by hand, then discard it here.';
  }

  // config, when given, fills in the address and the project name for a new reminder.
  function addNotAdded(entry, reason, config) {
    var list = readList(NOT_ADDED_KEY);
    var projectId = entry.projectId || (entry.args.instanceId ? Number(entry.args.instanceId) : null);
    list.push({
      id: entry.id || newId(),
      origin: entry.origin || (config && config.origin) || null,
      host: entry.host || (config && config.host) || null,
      args: entry.args,
      // A reminder for the default project looks the default up again on every retry.
      projectId: entry.args.instanceId ? projectId : null,
      projectName: entry.args.instanceId ? (entry.projectName || cachedProjectName(config, projectId)) : (entry.projectName || null),
      checkDuplicate: !!entry.checkDuplicate,
      firstAttempt: entry.firstAttempt || Date.now(),
      reason: reason,
      at: new Date().toISOString(),
    });
    writeJson(NOT_ADDED_KEY, list);
  }

  function addPending(item, outcome, config) {
    var list = readList(PENDING_KEY);
    list.push({
      id: item.id || newId(),
      origin: config.origin,
      host: config.host,
      args: item.args,
      projectId: item.args.instanceId ? outcome.projectId || item.projectId || null : null,
      firstAttempt: item.firstAttempt,
      checkDuplicate: !!item.checkDuplicate || outcome.maybeSent,
    });
    writeJson(PENDING_KEY, list);
  }

  function updateEntry(key, id, change) {
    writeJson(key, readList(key).map(function (entry) { return entry.id === id ? change(entry) : entry; }));
  }

  function removeEntry(key, id) {
    writeJson(key, readList(key).filter(function (entry) { return entry.id !== id; }));
  }

  function pendingFor(origin) {
    return readList(PENDING_KEY).filter(function (entry) { return entry.origin === origin; })
      .sort(function (a, b) { return (a.firstAttempt || 0) - (b.firstAttempt || 0); });
  }

  function acquireLock(session) {
    var lock = readJson(FLUSH_LOCK_KEY, null);
    if (lock && typeof lock.until === 'number' && lock.until > Date.now()) return false;
    writeJson(FLUSH_LOCK_KEY, { until: session.deadline + 1000 });
    return true;
  }

  function releaseLock() {
    localStorage.removeItem(FLUSH_LOCK_KEY);
  }

  function noResult() {
    return { sent: 0, failed: 0, stopped: null, lastMessage: null };
  }

  // The one send loop, for both lists. Tries one reminder at a time until none is left, one can't reach
  // Vikunja (stopped: the client's network failure) or the token is rejected. options:
  //   list            PENDING_KEY or NOT_ADDED_KEY. A pending reminder that fails moves to "not added";
  //                   a not-added one stays, with the new reason and the current address.
  //   candidates()    the reminders to send, in order; read again before each one, and any already
  //                   tried in this loop are skipped.
  //   max             how many to try at most.
  //   startBy         none is started at or after this time (epoch ms).
  //   minRemainingMs  none is started with less than this left of the call.
  // checkDuplicate, the current address (and, where it is kept, the project) are stored just before
  // each create request.
  // Returns { sent, failed, stopped, lastMessage }, lastMessage being the last failure's text.
  async function sendEach(session, options) {
    var config = session.config;
    var pending = options.list === PENDING_KEY;
    var result = noResult();
    var tried = {};
    var count = 0;
    while (count < options.max && Date.now() < options.startBy && remaining(session) >= options.minRemainingMs) {
      var entry = options.candidates().filter(function (e) { return !tried[e.id]; })[0];
      if (!entry) break;
      tried[entry.id] = true;
      count++;
      var sameAddress = entry.origin === config.origin;
      if (!sameAddress && entry.args.instanceId) {
        var refused = otherAddressReason(entry.host);
        updateEntry(options.list, entry.id, function (e) { e.reason = refused; e.at = new Date().toISOString(); return e; });
        result.failed++;
        result.lastMessage = refused;
        continue;
      }
      var item = {
        id: entry.id, args: entry.args, firstAttempt: entry.firstAttempt,
        projectId: sameAddress && entry.args.instanceId ? entry.projectId : null,
        checkDuplicate: sameAddress && !!entry.checkDuplicate,
      };
      var outcome = await attemptCreate(session, item, {
        beforeSend: function (projectId) {
          updateEntry(options.list, entry.id, function (e) {
            e.checkDuplicate = true;
            // From now on this address may have the task, so later attempts check for it here.
            e.origin = config.origin;
            e.host = config.host;
            if (e.args.instanceId) e.projectId = projectId;
            return e;
          });
        },
      });
      if (outcome.kind === 'created' || outcome.kind === 'duplicate') {
        removeEntry(options.list, entry.id);
        result.sent++;
        continue;
      }
      if (outcome.kind === 'pending') {
        updateEntry(options.list, entry.id, function (e) {
          // `e` is the stored copy, which beforeSend may already have marked.
          e.checkDuplicate = !!e.checkDuplicate || !!item.checkDuplicate || outcome.maybeSent;
          if (outcome.projectId && e.args.instanceId) e.projectId = outcome.projectId;
          return e;
        });
        result.stopped = outcome.failure;
        break;
      }
      var reason = outcome.reason || outcome.message;
      if (pending) {
        // The stored copy carries the check beforeSend stored; the copy read before this send doesn't.
        var stored = readList(PENDING_KEY).filter(function (e) { return e.id === entry.id; })[0] || entry;
        removeEntry(PENDING_KEY, entry.id);
        addNotAdded(Object.assign({}, entry, {
          projectId: outcome.projectId || entry.projectId,
          checkDuplicate: !!stored.checkDuplicate || !!outcome.maybeSent,
        }), reason, config);
      } else {
        updateEntry(NOT_ADDED_KEY, entry.id, function (e) {
          e.reason = reason;
          e.at = new Date().toISOString();
          e.origin = config.origin;
          e.host = config.host;
          return e;
        });
      }
      result.failed++;
      result.lastMessage = outcome.message;
      if (outcome.auth) break;
    }
    return result;
  }

  // Keeps a new reminder (item: { id, args, firstAttempt }) that didn't become a task: as pending after
  // a pending outcome, as not added after a failure worth keeping (outcome.keep). Others are dropped.
  function record(config, item, outcome) {
    if (outcome.kind === 'pending') addPending(item, outcome, config);
    else if (outcome.kind === 'failed' && outcome.keep) {
      addNotAdded(Object.assign({}, item, { projectId: outcome.projectId }), outcome.reason || outcome.message, config);
    }
  }

  // Pending reminders saved for `origin`, which is no longer the Vikunja address, move to "not added".
  function leaveAddress(origin, host) {
    var keep = [];
    readList(PENDING_KEY).forEach(function (entry) {
      if (entry.origin === origin) addNotAdded(entry, addressChangedReason(host), null);
      else keep.push(entry);
    });
    writeJson(PENDING_KEY, keep);
  }

  // Sends pending reminders for the current address. options.max caps how many are tried.
  async function send(session, options) {
    options = options || {};
    var config = session.config;
    if (!config || !config.origin || !session.token || session.flushing) return noResult();
    readList(PENDING_KEY).forEach(function (entry) {
      if (entry.origin !== config.origin) leaveAddress(entry.origin, entry.host);
    });
    if (!pendingFor(config.origin).length || !acquireLock(session)) return noResult();
    session.flushing = true;
    try {
      return await sendEach(session, {
        list: PENDING_KEY,
        candidates: function () { return pendingFor(config.origin); },
        max: options.max || Infinity,
        startBy: Math.min(session.start + FLUSH_START_LIMIT_MS, session.deadline),
        minRemainingMs: MIN_REQUEST_MS * 2,
      });
    } finally {
      session.flushing = false;
      releaseLock();
    }
  }

  // Retries the not-added reminder `id` (the user's Retry), or without an id every one saved for the
  // current address (after a new token).
  async function retry(session, id) {
    var config = session.config;
    if (!config || !session.token) return noResult();
    var chosen = readList(NOT_ADDED_KEY).filter(function (entry) { return id ? entry.id === id : entry.origin === config.origin; });
    return sendEach(session, {
      list: NOT_ADDED_KEY,
      candidates: function () { return chosen; },
      max: Infinity,
      startBy: id ? Infinity : session.start + FLUSH_START_LIMIT_MS,
      minRemainingMs: -Infinity,
    });
  }

  // The not-added reminder `id` as { id, title }, or null.
  function find(id) {
    var entry = readList(NOT_ADDED_KEY).filter(function (e) { return e.id === id; })[0];
    return entry ? { id: entry.id, title: titleOf(entry) } : null;
  }

  function discard(id) {
    removeEntry(NOT_ADDED_KEY, id);
  }

  // What the settings page shows: how many reminders are pending for config's address (all of them
  // without a config) and every not-added reminder.
  function view(config) {
    return {
      pendingCount: config ? pendingFor(config.origin).length : readList(PENDING_KEY).length,
      notAdded: readList(NOT_ADDED_KEY).map(function (entry) {
        return {
          id: entry.id, title: titleOf(entry), due_iso: entry.args && entry.args.due_iso ? entry.args.due_iso : null,
          projectName: entry.projectName || null, reason: entry.reason, at: entry.at,
        };
      }),
    };
  }

  return { record: record, send: send, retry: retry, find: find, discard: discard, leaveAddress: leaveAddress, view: view };
})();

// ---- sources ----

function shortText(text) {
  return { shortText: { text: text } };
}

function longText(text) {
  return { longText: { text: text } };
}

async function isConfigured() {
  var config = loadConfig();
  if (!config || !config.apiBase || config.authFailed) return false;
  return !!(await loadToken(config));
}

function offeredProjects(config, projects) {
  var excluded = excludedIds(config);
  return projects.filter(function (project) { return excluded.indexOf(project.id) === -1; });
}

function listInstances(config, projects) {
  return offeredProjects(config, projects).map(function (project) {
    var isDefault = project.id === config.defaultProjectId;
    return {
      instanceId: String(project.id),
      properties: {
        name: shortText(project.name),
        destination: shortText(isDefault ? 'Default Vikunja project' : 'Vikunja project'),
        url: longText(projectUrl(config, project.id)),
      },
    };
  });
}

async function handleSource(request, respond) {
  var start = Date.now();
  if (request.category === 'reminders' && request.item === 'configured') {
    var configured = await isConfigured();
    respond.data({
      validUntilMs: Date.now() + 60 * 1000,
      instances: [{
        instanceId: 'vikunja',
        properties: {
          name: shortText(PRODUCT),
          configured: { boolean: { value: configured }, shortText: { text: configured ? 'Connected' : 'Not connected' } },
        },
      }],
    });
    if (configured) await reminderOutbox.send(bounded(await openSession(start), Date.now() + SOURCE_FLUSH_MS), { max: 1 });
    return;
  }
  if (request.category !== 'reminders' || request.item !== 'list') {
    respond.error('INVALID_REQUEST', 'Unsupported Vikunja source.');
    return;
  }
  var session = await openSession(start);
  var config = session.config;
  if (!config || !config.apiBase || !session.token) {
    respond.error('AUTH_REQUIRED', CONNECT_TEXT);
    return;
  }
  var fetched = await fetchProjects(session, start + LIST_BUDGET_MS);
  if (!fetched.ok && fetched.failure === 'auth') {
    respond.error('AUTH_REQUIRED', fetched.text);
    return;
  }
  // Offline, the last list read still lets Index name a project; the reminder then waits as pending.
  var projects = fetched.ok ? fetched.value : cachedProjects(config);
  if (!projects) {
    respond.error('PLUGIN_UNAVAILABLE', fetched.text);
    return;
  }
  respond.data({ validUntilMs: Date.now() + 60 * 1000, instances: listInstances(session.config, projects) });
  if (fetched.ok) await reminderOutbox.send(bounded(session, Date.now() + SOURCE_FLUSH_MS));
}

// The same session, with an earlier deadline for everything it still does.
function bounded(session, deadline) {
  return Object.assign({}, session, { deadline: Math.min(session.deadline, deadline) });
}

// ---- settings page ----

async function buildState(session, options) {
  options = options || {};
  var config = session ? session.config : loadConfig();
  var token = session ? session.token : await loadToken(config);
  var error = null;
  var projects = config ? cachedProjects(config) : null;
  if (options.live && config && config.apiBase && token && remaining(session) >= MIN_REQUEST_MS * 2) {
    var user = await fetchUser(session);
    var fetched = user.ok ? await fetchProjects(session) : user;
    if (fetched.ok) projects = fetched.value;
    // Out of time for the call is not an error: the last list read is shown.
    else if (fetched.kind !== 'budget') {
      error = fetched.text;
      projects = null;
    }
    config = session.config;
  }
  var excluded = excludedIds(config);
  var defaultId = config && config.defaultProjectId ? config.defaultProjectId : null;
  var host = options.host !== undefined ? options.host : (config ? config.host : null);
  var permission = host ? await permissionState(host) : null;
  var outbox = reminderOutbox.view(config);
  var state = {
    address: config ? config.address || null : null,
    apiBase: config ? config.apiBase || null : null,
    insecure: !!(config && config.apiBase && /^http:/i.test(config.apiBase)),
    permission: permission,
    host: host || null,
    tokenSaved: !!token,
    username: token && config ? config.username || null : null,
    version: config ? config.version || null : null,
    defaultProjectId: token ? defaultId : null,
    defaultProjectMissing: !!(token && config && config.username && !defaultId && !config.authFailed),
    projects: (token && projects ? projects : []).map(function (project) {
      return { id: project.id, name: project.name, offered: excluded.indexOf(project.id) === -1, isDefault: project.id === defaultId };
    }),
    pendingCount: outbox.pendingCount,
    notAdded: outbox.notAdded,
  };
  return { state: state, error: error };
}

async function reply(session, ok, message, error, options) {
  var built = await buildState(session, options);
  return { ok: ok && !(options && options.live && built.error && !error), message: message || null, error: error || built.error || null, state: built.state };
}

function countText(n, one, many) {
  return n + ' ' + (n === 1 ? one : many);
}

function sentText(flushed) {
  return flushed.sent ? 'Sent ' + countText(flushed.sent, 'pending reminder', 'pending reminders') + '.' : '';
}

async function handleSave(message, start) {
  var parsed = parseAddress(message.address);
  var current = await openSession(start);
  if (parsed.error) return reply(current, false, null, parsed.error);
  var tokenInput = typeof message.token === 'string' ? message.token.trim() : '';
  if (tokenInput && (tokenInput.length > 2000 || !/^[\x21-\x7e]+$/.test(tokenInput))) {
    return reply(current, false, null, 'That doesn\'t look like a Vikunja API token. Copy it again from Vikunja (Settings → API tokens).');
  }
  var permission = await permissionState(parsed.host);
  if (permission === 'denied') return reply(current, false, null, notAllowedText(parsed.host), { host: parsed.host });

  var found = await discover(parsed, start + CALL_LIMIT_MS);
  if (found.error) return reply(current, false, null, found.error, { host: parsed.host });

  var old = loadConfig();
  var originChanged = !!(old && old.origin && old.origin !== found.origin);
  if (originChanged) {
    await deleteToken();
    reminderOutbox.leaveAddress(old.origin, old.host);
    localStorage.removeItem(EXCLUDED_KEY);
    localStorage.removeItem(PROJECTS_KEY);
  }
  var keep = old && !originChanged;
  var config = {
    address: String(message.address).trim(),
    apiBase: found.apiBase,
    origin: found.origin,
    host: found.host,
    insecure: found.insecure,
    version: found.version,
    frontendUrl: found.frontendUrl,
    username: keep ? old.username || null : null,
    defaultProjectId: keep ? old.defaultProjectId || null : null,
    authFailed: keep ? !!old.authFailed : false,
  };
  saveConfig(config);
  refreshSources(['reminders/configured', 'reminders/list']);

  var session = await openSession(start);
  var versionText = 'Vikunja ' + found.version;
  if (!tokenInput) {
    if (!session.token) {
      var lost = originChanged ? ' The saved token was for the old address and was deleted.' : '';
      return reply(session, true, 'Found ' + versionText + ' at ' + found.host + '.' + lost + ' Now paste an API token.', null, { live: false });
    }
    return reply(session, true, 'Address saved. Found ' + versionText + '.', null, { live: true });
  }

  // The token is tried before it is saved, so a rejection isn't remembered against the saved one.
  var trial = { config: config, token: tokenInput, start: start, deadline: start + CALL_LIMIT_MS, trial: true };
  var user = await fetchUser(trial);
  if (!user.ok) {
    var why = user.failure !== 'auth' ? user.text : 'Vikunja rejected that token. Check it was copied in full, hasn\'t ' +
      'expired and has projects read_all, tasks create, tasks read_all and other user.';
    return reply(session, false, null, why + ' The token was not saved.');
  }
  await saveToken(tokenInput, config.origin);
  config = loadConfig();
  config.authFailed = false;
  saveConfig(config);
  refreshSources(['reminders/configured', 'reminders/list']);

  session = await openSession(start);
  var text = 'Connected to ' + versionText + ' as ' + (user.value.username || 'your user') + '.';
  var retried = await reminderOutbox.retry(session);
  if (retried.sent) text += ' Added ' + countText(retried.sent, 'reminder that was', 'reminders that were') + ' not added before.';
  var flushed = await reminderOutbox.send(session);
  if (flushed.sent) text += ' ' + sentText(flushed);
  return reply(session, true, text, null, { live: true });
}

async function handleTest(start) {
  var session = await openSession(start);
  var config = session.config;
  if (!config || !config.apiBase) return reply(session, false, null, 'Save your Vikunja address first.');
  var info;
  try {
    info = await fetchInfo(config.apiBase, REQUEST_TIMEOUT_MS);
  } catch (error) {
    return reply(session, false, null, networkText(error.kind, config.host), { host: config.host });
  }
  if (!info) return reply(session, false, null, 'No Vikunja answered at ' + config.apiBase + '. Save the address again.');
  config.version = info.version;
  saveConfig(config);
  var text = 'Reached Vikunja ' + info.version + ' at ' + config.host + '.';
  if (!session.token) return reply(session, false, text, 'No API token is saved. Paste one and save.');
  var user = await fetchUser(session);
  if (!user.ok) return reply(session, false, text, user.failure === 'http' ? 'Vikunja answered with error ' + user.status + ' for your user.' : user.text);
  var fetched = await fetchProjects(session);
  if (!fetched.ok) return reply(session, false, text, fetched.failure === 'http' ? 'Vikunja answered with error ' + fetched.status + ' for your projects.' : fetched.text);
  text = 'Connected to Vikunja ' + info.version + ' as ' + (user.value.username || 'your user') + '. ' +
    countText(fetched.value.length, 'project', 'projects') + ' found.';
  if (!user.value.defaultProjectId) return reply(session, false, text, 'Set a default project in Vikunja.');
  return reply(session, true, text, null);
}

async function handleConfig(message, start) {
  var type = message && message.type;
  if (type === 'getState') {
    var session = await openSession(start);
    var flushed = await reminderOutbox.send(session);
    return reply(session, true, sentText(flushed) || null, null, { live: true });
  }
  if (type === 'save') return handleSave(message, start);
  if (type === 'test') return handleTest(start);
  if (type === 'setOffered') {
    var config = loadConfig();
    var id = message.projectId;
    if (!config || typeof id !== 'number' || Math.floor(id) !== id || id <= 0 || typeof message.offered !== 'boolean') {
      return reply(null, false, null, 'That project can\'t be changed.');
    }
    var ids = excludedIds(config).filter(function (x) { return x !== id; });
    if (!message.offered) ids.push(id);
    writeJson(EXCLUDED_KEY, { origin: config.origin, ids: ids });
    refreshSources(['reminders/list']);
    return reply(null, true, null, null);
  }
  if (type === 'sendNow') {
    var now = await openSession(start);
    if (!now.config || !now.token) return reply(now, false, null, 'Connect Vikunja first: enter your address and an API token.');
    if (!reminderOutbox.view(now.config).pendingCount) return reply(now, true, 'No reminders are pending.', null);
    var sent = await reminderOutbox.send(now);
    var left = reminderOutbox.view(now.config).pendingCount;
    var error = sent.stopped ? sent.stopped.text : null;
    var text = sentText(sent) || null;
    if (sent.failed) text = (text ? text + ' ' : '') + countText(sent.failed, 'reminder', 'reminders') + ' could not be added; see "Not added".';
    if (!error && left && !sent.failed) error = 'Ran out of time; ' + countText(left, 'reminder is', 'reminders are') + ' still pending. Press Send now again.';
    return reply(now, !error, text, error);
  }
  if (type === 'retry' || type === 'discard') {
    var target = reminderOutbox.find(message.id);
    if (!target) return reply(null, false, null, 'That reminder is no longer in the list.');
    if (type === 'discard') {
      reminderOutbox.discard(target.id);
      return reply(null, true, 'Discarded “' + target.title + '”.', null);
    }
    var retrySession = await openSession(start);
    if (!retrySession.config || !retrySession.token) return reply(retrySession, false, null, 'Connect Vikunja first: enter your address and an API token.');
    var retried = await reminderOutbox.retry(retrySession, target.id);
    if (retried.sent) return reply(retrySession, true, 'Added “' + target.title + '”.', null);
    if (retried.stopped) return reply(retrySession, false, null, retried.stopped.text);
    return reply(retrySession, false, null, retried.lastMessage || 'Vikunja did not add it.');
  }
  return reply(null, false, null, 'Unknown settings message.');
}

// Settings messages are handled one at a time.
var configLane = Promise.resolve();

Pebble.registerConfigHandler(function (message, respond) {
  var start = Date.now();
  var run = configLane.then(function () { return handleConfig(message, start); });
  configLane = run.then(function () {}, function () {});
  return run.then(respond, function (error) {
    console.error(PRODUCT + ' settings failed: ' + (error && error.message));
    return reply(null, false, null, 'Something went wrong: ' + (error && error.message ? error.message : error)).then(respond);
  });
});

Pebble.registerSourceHandler(function (request, respond) {
  return handleSource(request, respond);
});

Pebble.registerActionHandler(function (request, respond) {
  if (!request || request.action !== 'create_reminder') {
    respond.error('INVALID_REQUEST', 'Unsupported Vikunja action.');
    return Promise.resolve();
  }
  return handleCreate(request.args, respond);
});

if (typeof module !== 'undefined' && module.exports) {
  module.exports = {
    parseAddress: parseAddress,
    formatDue: formatDue,
    normalizeDue: normalizeDue,
    validateArgs: validateArgs,
    taskBody: taskBody,
    shapeProjects: shapeProjects,
    constants: { PENDING_TEXT: PENDING_TEXT, REQUEST_TIMEOUT_MS: REQUEST_TIMEOUT_MS, CALL_LIMIT_MS: CALL_LIMIT_MS, FLUSH_START_LIMIT_MS: FLUSH_START_LIMIT_MS },
  };
}
