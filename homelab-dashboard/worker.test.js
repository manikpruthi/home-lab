import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { Script } from 'node:vm';
import worker from './worker.js';

function environment(vars = {}) {
  const db = new DatabaseSync(':memory:');
  db.exec('CREATE TABLE store (key TEXT PRIMARY KEY, value TEXT NOT NULL)');
  return {
    db,
    env: {
      ADMIN_USER: 'admin',
      ADMIN_PASS: 'test',
      HEALTH_DB: {
        prepare(sql) {
          return {
            bind(...args) {
              return {
                all: async () => ({ results: db.prepare(sql).all(...args) }),
                first: async () => db.prepare(sql).get(...args),
                run: () => db.prepare(sql).run(...args)
              };
            }
          };
        },
        async batch(statements) {
          for (const statement of statements) statement.run();
        }
      },
      ...vars
    }
  };
}

const ctx = { waitUntil() {} };

test('failed Slack notifications are retried and VM incidents stay distinct', async t => {
  const { env, db } = environment({
    VM1_URL: 'https://vm1.test/',
    VM2_URL: 'https://vm2.test/',
    SLACK_WEBHOOK: 'https://slack.test/'
  });
  const messages = [];
  let vm1Up = false;
  let slackUp = false;
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    if (url === env.SLACK_WEBHOOK) {
      messages.push(JSON.parse(init.body).text);
      return new Response(null, { status: slackUp ? 200 : 503 });
    }
    if (url === env.VM1_URL && vm1Up) return Response.json({ system: {} });
    return new Response(null, { status: 503 });
  });
  const poll = () => worker.scheduled(null, env, ctx);
  const lastState = () => db.prepare("SELECT value FROM store WHERE key = 'alert_state'").get()?.value;

  await poll();
  assert.match(messages[0], /VM1: Host unreachable.*\n.*VM2: Host unreachable/s);
  assert.equal(lastState(), undefined);
  assert.ok(db.prepare("SELECT value FROM store WHERE key = 'dashboard_data'").get());
  slackUp = true;
  await poll();
  assert.equal(messages[1], messages[0]);
  vm1Up = true;
  slackUp = false;
  await poll();
  assert.match(messages[2], /Resolved.*VM1: Host unreachable/s);
  assert.doesNotMatch(messages[2], /VM2: Host unreachable/);
  slackUp = true;
  await poll();
  assert.equal(messages[3], messages[2]);
  await poll();
  assert.equal(messages.length, 4);
});

test('mute preferences update independently and database failures return an error', async () => {
  const { env, db } = environment();
  const mute = (category, muted) => worker.fetch(new Request('https://app.test/api/mute', {
    method: 'POST',
    headers: { Authorization: 'Basic ' + btoa('admin:test') },
    body: JSON.stringify({ category, muted })
  }), env, ctx);
  const responses = await Promise.all([mute('network', true), mute('compute', true)]);
  assert.ok(responses.every(res => res.ok));
  assert.deepEqual(await (await mute('compute')).json(), { success: true, mutes: { network: true, compute: false } });
  db.close();
  assert.equal((await mute('network', false)).status, 503);
});

test('API omits deconfigured VMs and the generated page script parses', async t => {
  const { env, db } = environment({ VM3_URL: 'https://vm3.test/' });
  const now = new Date().toISOString();
  const data = { vm1: { system: {} }, vm3: { system: {}, _meta: { fetched_at: now } } };
  db.prepare('INSERT INTO store VALUES (?, ?)').run('dashboard_data', JSON.stringify(data));
  t.mock.method(globalThis, 'fetch', () => { throw new Error('Unexpected fetch'); });
  const res = await worker.fetch(new Request('https://app.test/api/data'), env, ctx);
  const body = await res.json();
  assert.deepEqual(body._vms, ['vm3']);
  assert.deepEqual(body._vmNames, { vm3: 'VM3' });
  assert.equal(body.vm1, undefined);
  const page = await worker.fetch(new Request('https://app.test/'), env, ctx);
  const script = (await page.text()).match(/<script>([\s\S]*?)<\/script>/)?.[1];
  assert.ok(script);
  new Script(script);
});
