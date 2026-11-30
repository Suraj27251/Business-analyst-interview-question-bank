import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const source = readFileSync(new URL('../state-sync.js', import.meta.url), 'utf8');

function createHarness(responses = []) {
  const store = new Map();
  const listeners = new Map();
  const localStorage = {
    getItem(key) { return store.has(String(key)) ? store.get(String(key)) : null; },
    setItem(key, value) { store.set(String(key), String(value)); },
    removeItem(key) { store.delete(String(key)); },
    key(index) { return [...store.keys()][index] ?? null; },
    get length() { return store.size; }
  };
  const Storage = {
    prototype: {
      getItem(key) { return localStorage.getItem(key); },
      setItem(key, value) { localStorage.setItem(key, value); },
      removeItem(key) { localStorage.removeItem(key); }
    }
  };
  const calls = [];
  const queue = [...responses];
  const fetch = async (path, options = {}) => {
    calls.push({ path, method: options.method || 'GET', body: options.body ? JSON.parse(options.body) : null });
    const next = queue.shift() || { status: 200, body: {} };
    return { ok: next.status >= 200 && next.status < 300, status: next.status, json: async () => next.body };
  };
  const document = {
    readyState: 'loading',
    getElementById: () => null,
    createElement: () => ({ style: {}, addEventListener() {}, querySelector: () => ({ textContent: '', innerHTML: '' }) }),
    addEventListener() {},
    dispatchEvent() {},
    body: { appendChild() {} }
  };
  const window = { addEventListener(type, fn) { listeners.set(type, fn); }, BAState: null };
  const context = vm.createContext({
    window, document, localStorage, Storage, fetch,
    crypto: { randomUUID: () => 'tab-a' },
    CustomEvent: class { constructor(type, detail) { this.type = type; this.detail = detail; } },
    setTimeout: () => 0, clearTimeout() {}, queueMicrotask, URL, Blob
  });
  vm.runInContext(source, context);
  return { window, localStorage, calls, queue, listeners, store };
}

async function ready(responses = []) {
  const harness = createHarness([
    { status: 200, body: { authenticated: true, csrf: 'csrf-token' } },
    { status: 200, body: { stores: [] } },
    ...responses
  ]);
  await harness.window.BAState.initialize();
  harness.calls.length = 0;
  return harness;
}

function puts(harness) {
  return harness.calls.filter((call) => call.method === 'PUT');
}

test('overlapping sync calls share one save and do not send duplicate stale revisions', async () => {
  const harness = await ready([
    { status: 200, body: { stores: [] } },
    { status: 200, body: { revision: 1, updatedAt: 'now' } }
  ]);
  await harness.window.BAState.saveState('baQuestionAnswers', { a: 1 });
  const first = harness.window.BAState.syncState();
  const second = harness.window.BAState.syncState();
  await Promise.all([first, second]);
  assert.equal(puts(harness).length, 1);
  assert.equal(harness.calls.filter((call) => call.path === '/api/state').length, 1);
  assert.equal(harness.window.BAState.getSyncStatus(), 'Synced');
});

test('a stale 409 with identical local data retries with the current revision', async () => {
  const harness = await ready([
    { status: 200, body: { stores: [] } },
    { status: 409, body: { error: 'revision_conflict', current: { data: { a: 1 }, revision: 4, updatedAt: 'now' } } },
    { status: 200, body: { revision: 5, updatedAt: 'later' } }
  ]);
  await harness.window.BAState.saveState('baQuestionAnswers', { a: 1 });
  await harness.window.BAState.syncState();
  assert.equal(puts(harness).length, 2);
  assert.equal(puts(harness)[0].body.revision, 0);
  assert.equal(puts(harness)[1].body.revision, 4);
  assert.equal(harness.window.BAState.getSyncStatus(), 'Synced');
});

test('a 409 with divergent server data still raises a reviewable conflict', async () => {
  const harness = await ready([
    { status: 200, body: { stores: [] } },
    { status: 409, body: { error: 'revision_conflict', current: { data: { a: 2 }, revision: 4, updatedAt: 'now' } } }
  ]);
  await harness.window.BAState.saveState('baQuestionAnswers', { a: 1 });
  await harness.window.BAState.syncState();
  assert.equal(puts(harness).length, 1);
  assert.equal(harness.window.BAState.getSyncStatus(), 'Conflict needs review');
  assert.ok(harness.localStorage.getItem('baSyncConflictBackup'));
});

test('sync-applied storage events from another tab are not treated as local edits', async () => {
  const harness = await ready([{ status: 200, body: { stores: [] } }]);
  const value = JSON.stringify({ a: 1 });
  harness.localStorage.setItem('baSyncApplied', JSON.stringify({ baQuestionAnswers: { tabId: 'tab-b', at: Date.now(), value } }));
  harness.localStorage.setItem('baQuestionAnswers', value);
  harness.listeners.get('storage')({ key: 'baQuestionAnswers', newValue: value });
  await harness.window.BAState.syncState();
  assert.equal(puts(harness).length, 0);
});

test('a saved conflict is cleared when the server copy matches the local copy', async () => {
  const serverData = { a: 1 };
  const record = { key: 'baQuestionAnswers', data: serverData, revision: 7, updatedAt: 'now' };
  const harness = createHarness([
    { status: 200, body: { authenticated: true, csrf: 'csrf-token' } },
    { status: 200, body: { stores: [record] } },
    { status: 200, body: { stores: [record] } }
  ]);
  harness.localStorage.setItem('baQuestionAnswers', JSON.stringify(serverData));
  harness.localStorage.setItem('baSyncConflictBackup', JSON.stringify({
    baQuestionAnswers: { local: serverData, server: { a: 2 }, revision: 4, updatedAt: 'old', serverExists: true }
  }));
  await harness.window.BAState.initialize();
  harness.calls.length = 0;
  await harness.window.BAState.syncState();
  assert.equal(harness.window.BAState.getSyncStatus(), 'Synced');
  assert.equal(harness.localStorage.getItem('baSyncConflictBackup'), null);
  assert.equal(puts(harness).length, 0);
});

test('a conflict in one store does not block saving answers', async () => {
  const savedRecord = { key: 'baSavedQuestions', data: { server: true }, revision: 1, updatedAt: 'now' };
  const harness = createHarness([
    { status: 200, body: { authenticated: true, csrf: 'csrf-token' } },
    { status: 200, body: { stores: [savedRecord] } },
    { status: 200, body: { stores: [savedRecord] } },
    { status: 200, body: { revision: 2, updatedAt: 'later' } }
  ]);
  harness.localStorage.setItem('baSavedQuestions', JSON.stringify({ local: true }));
  await harness.window.BAState.initialize();
  harness.calls.length = 0;
  await harness.window.BAState.saveState('baQuestionAnswers', { q1: 'my answer' });
  await harness.window.BAState.syncState();
  const answerPut = puts(harness).find((call) => call.path === '/api/state/baQuestionAnswers');
  assert.ok(answerPut);
  assert.deepEqual(answerPut.body.data, { q1: 'my answer' });
  assert.ok(!puts(harness).some((call) => call.path === '/api/state/baSavedQuestions'));
  assert.equal(harness.window.BAState.getSyncStatus(), 'Conflict needs review');
});

test('baStudioRecent conflicts merge and save without blocking on initialization', async () => {
  const localRecent = [{ id: 'a', at: 1, action: 'answered' }];
  const serverRecent = [{ id: 'b', at: 2, action: 'rated' }];
  const record = { key: 'baStudioRecent', data: serverRecent, revision: 1, updatedAt: 'now' };
  const harness = createHarness([
    { status: 200, body: { authenticated: true, csrf: 'csrf-token' } },
    { status: 200, body: { stores: [record] } },
    { status: 200, body: { stores: [record] } },
    { status: 200, body: { revision: 2, updatedAt: 'later' } }
  ]);
  harness.localStorage.setItem('baStudioRecent', JSON.stringify(localRecent));
  harness.localStorage.setItem('baSyncConflictBackup', JSON.stringify({
    baStudioRecent: { local: localRecent, server: serverRecent, revision: 1, updatedAt: 'old', serverExists: true }
  }));
  await harness.window.BAState.initialize();
  const recentPut = puts(harness).find((call) => call.path === '/api/state/baStudioRecent');
  assert.ok(recentPut);
  assert.deepEqual(recentPut.body.data.map((item) => item.id), ['b', 'a']);
  assert.equal(harness.window.BAState.getSyncStatus(), 'Synced');
});
