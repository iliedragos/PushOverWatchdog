'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { createMonitor } = require('./support/monitor-harness.cjs');

test('healthy station produces no notification', async t => {
  const m = createMonitor(t, { config: { rdsGroupMonitoringEnabled: true } });
  await m.run(600);
  assert.deepEqual(m.titles(), []);
});

test('signal, RDS, silence and stereo faults each alert once and recover once', async t => {
  const faults = [
    ['Signal below threshold / white noise', m => { m.receiver.sig = 5; }, m => { m.receiver.sig = 70; }],
    ['RDS missing', m => { m.receiver.pi = '?'; m.receiver.ps = ''; }, m => { m.receiver.pi = 'E201'; }],
    ['Blank / no modulation', m => m.setAudio(0), m => m.setAudio(8000)],
    ['Stereo indicator unstable', m => { m.receiver.st = false; }, m => { m.receiver.st = true; }]
  ];
  for (const [title, breakIt, fixIt] of faults) {
    const m = createMonitor(t);
    await m.run(60);
    breakIt(m);
    await m.run(60);
    fixIt(m);
    await m.run(180);
    assert.deepEqual(m.titles(), [title, 'Recovery']);
  }
});

test('an active fault is repeated after the cooldown', async t => {
  const m = createMonitor(t, { config: { alertCooldownMinutes: 1 } });
  await m.run(30);
  m.receiver.sig = 5;
  await m.run(150);
  assert.equal(m.titles().length, 3);
  assert.match(m.requests[1].form.message, /Still active/);
});

test('every new incident is closed by its own recovery message', async t => {
  const m = createMonitor(t);
  await m.run(30);
  for (let i = 0; i < 2; i++) {
    m.receiver.sig = 5;
    await m.run(40);
    m.receiver.sig = 70;
    await m.run(40);
  }
  const lost = 'Signal below threshold / white noise';
  assert.deepEqual(m.titles(), [lost, 'Recovery', lost, 'Recovery']);
});

test('one persistent fault does not hide the recovery or the next loss of another', async t => {
  const m = createMonitor(t, { config: { requireCarrierForRds: false } });
  await m.run(30);
  m.receiver.pi = '?';
  m.receiver.ps = '';
  m.receiver.sig = 5;
  await m.run(60);
  m.clear();
  m.receiver.sig = 70;
  await m.run(30);
  assert.deepEqual(m.titles(), ['Recovery']);
  assert.match(m.requests[0].form.message, /Recovered: carrier back/);
  m.receiver.sig = 5;
  await m.run(40);
  assert.equal(m.titles().at(-1), 'Signal below threshold / white noise');
});

test('simultaneous recoveries stay in one message', async t => {
  const m = createMonitor(t, { config: { requireCarrierForRds: false } });
  await m.run(30);
  Object.assign(m.receiver, { sig: 5, pi: '?', ps: '' });
  await m.run(60);
  m.clear();
  m.receiver.sig = 70;
  await m.run(4);
  m.receiver.pi = 'E201';
  await m.run(60);
  assert.equal(m.requests.length, 1);
  assert.match(m.requests[0].form.message, /Recovered: carrier \+ RDS back/);
});

test('losing the audio feed is not reported as recovered modulation', async t => {
  const m = createMonitor(t);
  await m.run(30);
  m.setAudio(0);
  await m.run(45);
  assert.deepEqual(m.titles(), ['Blank / no modulation']);
  m.feeds.audio = false;
  await m.run(45);
  assert.equal(m.titles().includes('Recovery'), false);
});

test('a dead receiver feed raises an alert instead of silently reporting old values', async t => {
  const m = createMonitor(t, { config: { rdsGroupMonitoringEnabled: true } });
  await m.run(30);
  m.feeds.receiver = false;
  await m.run(90);
  assert.deepEqual(m.titles(), ['Receiver data lost']);
  m.feeds.receiver = true;
  await m.run(30);
  assert.deepEqual(m.titles(), ['Receiver data lost', 'Recovery']);
});

test('a dead audio feed raises an alert only when audio was available before', async t => {
  const m = createMonitor(t);
  await m.run(30);
  m.feeds.audio = false;
  await m.run(120);
  assert.deepEqual(m.titles(), ['Audio feed lost']);
  const silent = createMonitor(t);
  silent.feeds.audio = false;
  await silent.run(300);
  assert.deepEqual(silent.titles(), []);
});

test('input-loss alerts can be disabled and respect tuner auto-shutdown', async t => {
  for (const options of [
    { config: { inputLossSeconds: 0 } },
    { serverConfig: { autoShutdown: true, xdrd: { wirelessConnection: true } } }
  ]) {
    const m = createMonitor(t, options);
    await m.run(30);
    m.feeds.receiver = false;
    await m.run(200);
    assert.deepEqual(m.titles(), []);
  }
});

test('time spent on another frequency does not count toward a fault', async t => {
  const m = createMonitor(t, { config: { forceRetuneSeconds: 0 } });
  await m.run(30);
  m.receiver.sig = 5;
  await m.run(4);
  m.receiver.freq = '98.000';
  await m.run(120);
  m.receiver.freq = '91.600';
  await m.run(8);
  assert.deepEqual(m.titles(), []);
  await m.run(20);
  assert.deepEqual(m.titles(), ['Signal below threshold / white noise']);
});

test('frequency rotation still detects a fault that spans visits', async t => {
  const m = createMonitor(t, { config: { frequencies: ['91.600', '95.500'], dwellSeconds: 10 } });
  Object.assign(m.receiver, { sig: 5 });
  for (let i = 0; i < 8; i++) {
    m.receiver.freq = i % 2 ? '95.500' : '91.600';
    await m.run(10);
  }
  for (const freq of ['91.600', '95.500']) {
    assert.ok(m.requests.some(r => r.form.title.includes('Signal below') && r.form.message.includes(`Frequency: ${freq}`)), freq);
  }
});

test('receiver moved away is tuned back after the grace period', async t => {
  const m = createMonitor(t);
  await m.run(30);
  m.receiver.freq = '98.000';
  await m.run(16);
  assert.ok(m.commands.includes('T91600'));
});

test('a backward wall-clock correction does not stop monitoring', async t => {
  const m = createMonitor(t);
  await m.run(30);
  m.jumpWallClock(-3600000);
  m.receiver.sig = 5;
  await m.run(40);
  assert.deepEqual(m.titles(), ['Signal below threshold / white noise']);
});

test('carrier return does not raise a false RDS group loss', async t => {
  const m = createMonitor(t, { config: { rdsGroupMonitoringEnabled: true } });
  await m.run(30);
  m.receiver.sig = 5;
  m.feeds.groups = false;
  await m.run(60);
  m.receiver.sig = 70;
  await m.run(4);
  m.feeds.groups = true;
  await m.run(60);
  assert.deepEqual(m.titles(), ['Signal below threshold / white noise', 'Recovery']);
});

test('carrier return without RDS groups is still detected', async t => {
  const m = createMonitor(t, { config: { rdsGroupMonitoringEnabled: true } });
  await m.run(30);
  m.receiver.sig = 5;
  m.feeds.groups = false;
  await m.run(60);
  m.receiver.sig = 70;
  await m.run(20);
  assert.ok(m.titles().includes('RDS group stream lost'));
});

test('RDS group alerts are closed even when the receiver was retuned meanwhile', async t => {
  for (const [state, title] of [[false, 'RDS group stream lost'], ['unreadable', 'RDS group interruption']]) {
    const m = createMonitor(t, { config: { rdsGroupMonitoringEnabled: true } });
    await m.run(30);
    m.feeds.groups = state;
    await m.run(8);
    if (state === false) await m.run(10);
    assert.deepEqual(m.titles(), [title]);
    m.receiver.freq = '98.000';
    await m.run(14);
    m.receiver.freq = '91.600';
    m.feeds.groups = true;
    await m.run(60);
    assert.deepEqual(m.titles(), [title, 'Recovery']);
  }
});

test('disabling stereo monitoring clears its active alert', async t => {
  const m = createMonitor(t);
  await m.run(30);
  m.receiver.st = false;
  await m.run(20);
  m.saveConfig({ stereoMonitorEnabled: false });
  m.clear();
  m.receiver.sig = 5;
  await m.run(40);
  m.receiver.sig = 70;
  await m.run(40);
  assert.equal(m.titles().at(-1), 'Recovery');
  assert.doesNotMatch(m.requests.at(-1).form.message, /stereo indicator back/);
});

test('undelivered alerts are retried in order and marked as delayed', async t => {
  const m = createMonitor(t);
  await m.run(30);
  m.provider.respond = () => Object.assign(new Error('offline'), { code: 'ENOTFOUND' });
  m.receiver.sig = 5;
  await m.run(40);
  m.receiver.sig = 70;
  await m.run(40);
  m.clear();
  m.provider.respond = () => 200;
  await m.run(400);
  assert.deepEqual(m.titles(), ['Signal below threshold / white noise', 'Recovery']);
  assert.match(m.requests[0].form.message, /^Delayed notification, detected at 2026-12-25T/);
});

test('rejected notifications are not repeated and retries respect the provider minimum', async t => {
  for (const [status, minimum, maximum] of [[400, 1, 1], [429, 1, 1], [503, 3, 8]]) {
    const m = createMonitor(t, { config: { alertCooldownMinutes: 60 } });
    await m.run(30);
    m.provider.respond = () => status;
    m.receiver.sig = 5;
    await m.run(300);
    assert.ok(m.requests.length >= minimum && m.requests.length <= maximum, `HTTP ${status}: ${m.requests.length}`);
    for (let i = 1; i < m.requests.length; i++) assert.ok(m.requests[i].at - m.requests[i - 1].at >= 5000);
  }
});

test('retry queue stays bounded and gives up after an hour', async t => {
  const m = createMonitor(t, { config: { alertCooldownMinutes: 0, checkIntervalSeconds: 1 } });
  await m.run(30);
  m.provider.respond = () => 503;
  m.receiver.sig = 5;
  await m.run(1200);
  m.receiver.sig = 70;
  await m.run(4000);
  const count = m.requests.length;
  await m.run(1200);
  assert.equal(m.requests.length, count);
});

test('runtime stop cancels pending retries', async t => {
  const m = createMonitor(t);
  await m.run(30);
  m.provider.respond = () => 503;
  m.receiver.sig = 5;
  await m.run(30);
  const count = m.requests.length;
  m.runtime.stop();
  await m.run(600);
  assert.equal(m.requests.length, count);
  assert.equal(m.timers.size, 0);
});

test('notification shows the active RadioText buffer', async t => {
  const m = createMonitor(t);
  Object.assign(m.receiver, { rt0: 'Old text', rt1: 'Current text', rt_flag: 1 });
  await m.run(30);
  m.receiver.sig = 5;
  await m.run(30);
  assert.match(m.requests[0].form.message, /RT: Current text/);
});

test('invalid JSON on disk is never overwritten and is picked up once corrected', async t => {
  const broken = '{"pushoverUserKey":"keep-me","pushoverApiToken":"keep-token",}';
  const m = createMonitor(t, { rawConfig: broken });
  assert.equal(fs.readFileSync(m.configPath, 'utf8'), broken);
  await m.run(30);
  assert.deepEqual(m.commands, []);
  assert.throws(() => m.saveConfig({ signalThreshold: 30 }), /not valid/);
  assert.equal(fs.readFileSync(m.configPath, 'utf8'), broken);
  fs.writeFileSync(m.configPath, broken.replace(',}', '}'));
  fs.utimesSync(m.configPath, new Date(), new Date(Date.now() + 5000));
  await m.run(3);
  assert.equal(m.getConfig().pushoverUserKey, 'keep-me');
  assert.equal(m.getConfig().enabled, true);
});

test('a configuration file that cannot be rewritten is still used', t => {
  const m = createMonitor(t, { failRename: true });
  assert.equal(m.getConfig().pushoverUserKey, 'synthetic-user');
});

test('a UTF-8 byte order mark written by Windows editors is accepted', t => {
  const m = createMonitor(t, { rawConfig: '\uFEFF{"pushoverUserKey":"abc","signalThreshold":33}' });
  assert.equal(m.getConfig().pushoverUserKey, 'abc');
  assert.equal(m.getConfig().signalThreshold, 33);
});

test('saving after the file was deleted keeps the loaded credentials', t => {
  const m = createMonitor(t);
  fs.unlinkSync(m.configPath);
  m.saveConfig({ signalThreshold: 30 });
  assert.equal(JSON.parse(fs.readFileSync(m.configPath, 'utf8')).pushoverUserKey, 'synthetic-user');
});

test('blank numeric settings use the default while explicit zero is preserved', t => {
  const m = createMonitor(t, { config: { signalThreshold: '', noCarrierSeconds: null, blankSeconds: ' ', tuneSettleSeconds: 0, alertCooldownMinutes: '0' } });
  const c = m.getConfig();
  assert.deepEqual([c.signalThreshold, c.noCarrierSeconds, c.blankSeconds, c.tuneSettleSeconds, c.alertCooldownMinutes], [20, 20, 30, 0, 0]);
});

test('RadioText is logged once while the station name keeps changing', async t => {
  const m = createMonitor(t, { config: { radioTextLoggingEnabled: true } });
  m.receiver.rt0 = 'Artist - Song';
  for (let i = 0; i < 30; i++) {
    m.receiver.ps = i % 2 ? 'PLAY' : 'RADIO';
    await m.run(2);
  }
  assert.deepEqual(Array.from(m.rtLog(), e => e.rt), ['Artist - Song']);
  m.receiver.rt0 = 'Next - Song';
  await m.run(10);
  assert.deepEqual(Array.from(m.rtLog(), e => e.rt), ['Artist - Song', 'Next - Song']);
});

test('an unreachable local feed is logged once per outage', async t => {
  const m = createMonitor(t);
  await m.run(5);
  const warnings = () => m.logs.filter(([level, text]) => level === 'warn' && text.includes('/text')).length;
  for (let outage = 1; outage <= 2; outage++) {
    const socket = m.sockets.findLast(s => s.url.endsWith('/text'));
    socket.emit('error', new Error('reset'));
    socket.drop();
    m.feeds.refuse = true;
    await m.run(60);
    assert.equal(warnings(), outage);
    m.feeds.refuse = false;
    await m.run(10);
  }
});

test('administrators are admitted while anonymous connections exhaust the budget', t => {
  const { EventEmitter } = require('node:events');
  const m = createMonitor(t);
  const connect = session => {
    const client = Object.assign(new EventEmitter(), { readyState: 1, bufferedAmount: 0, sent: [], send(x) { this.sent.push(JSON.parse(x)); }, terminate() {} });
    m.pluginsWss.emit('connection', client, { session, headers: {} });
    return client;
  };
  for (let i = 0; i < 1000; i++) connect({});
  assert.equal(connect({}).listenerCount('message'), 0);
  const admin = connect({ isAdminAuthenticated: true });
  assert.equal(admin.sent[0]?.type, 'PushoverWatchdog:channel');
});

test('a short carrier dip does not close an RDS group loss that persists', async t => {
  const m = createMonitor(t, { config: { rdsGroupMonitoringEnabled: true, rdsGroupMissingSeconds: 30 } });
  await m.run(30);
  m.feeds.groups = false;
  await m.run(40);
  m.receiver.sig = 5;
  await m.run(6);
  m.receiver.sig = 70;
  await m.run(60);
  assert.deepEqual(m.titles(), ['RDS group stream lost']);
});

test('short rotation visits are still evaluated', async t => {
  const m = createMonitor(t, { config: { frequencies: ['91.600', '95.500'], dwellSeconds: 5, tuneSettleSeconds: 4 } });
  m.receiver.sig = 5;
  m.followTuning();
  await m.run(300);
  assert.equal(new Set(m.requests.map(r => r.form.message.match(/Frequency: ([\d.]+)/)[1])).size, 2);
});

test('reconnecting to a silent receiver feed is not a recovery', async t => {
  const m = createMonitor(t, { config: { recoverySeconds: 2 } });
  await m.run(30);
  m.feeds.receiver = false;
  await m.run(80);
  m.sockets.findLast(s => s.url.endsWith('/text')).drop();
  await m.run(60);
  assert.deepEqual(m.titles(), ['Receiver data lost']);
});

test('a full queue keeps recoveries, stays bounded and reports what it drops', async t => {
  const m = createMonitor(t);
  await m.run(5);
  m.provider.respond = () => 503;
  for (let i = 0; i < 50; i++) m.dispatchNotifications(`alert ${i}`, 'x', 'noCarrier', 80 + i);
  for (let i = 0; i < 5; i++) m.dispatchNotifications(`recovery ${i}`, 'x', 'recovery', 80 + i);
  for (let i = 50; i < 90; i++) m.dispatchNotifications(`alert ${i}`, 'x', 'noCarrier', 80 + i);
  m.provider.respond = () => 200;
  m.clear();
  await m.run(30);
  assert.equal(m.requests.length, 20);
  assert.equal(m.titles().filter(x => x.startsWith('recovery')).length, 5);
  assert.equal(m.titles().at(-1), 'alert 89');
  assert.equal(m.logs.filter(([, text]) => text.includes('queue is full')).length, 75);
});

test('open alerts survive a timing change and a monitoring pause', async t => {
  const m = createMonitor(t, { config: { rdsGroupMonitoringEnabled: true } });
  await m.run(30);
  m.receiver.sig = 5;
  await m.run(40);
  m.saveConfig({ checkIntervalSeconds: 3, rdsGroupMissingSeconds: 12 });
  await m.run(20);
  m.saveConfig({ enabled: false });
  await m.run(20);
  m.receiver.sig = 70;
  m.saveConfig({ enabled: true });
  await m.run(40);
  assert.deepEqual(m.titles(), ['Signal below threshold / white noise', 'Recovery']);
});

test('input loss is counted from the moment monitoring is enabled', async t => {
  const m = createMonitor(t);
  await m.run(30);
  m.saveConfig({ enabled: false });
  assert.equal(m.getConfig().enabled, false);
  m.feeds.receiver = false;
  await m.run(300);
  m.saveConfig({ enabled: true });
  await m.run(50);
  assert.deepEqual(m.titles(), []);
  await m.run(20);
  assert.deepEqual(m.titles(), ['Receiver data lost']);
});

test('returning from another frequency does not raise a false RDS group loss', async t => {
  const m = createMonitor(t, { config: { rdsGroupMonitoringEnabled: true, forceRetuneSeconds: 0 } });
  await m.run(30);
  m.receiver.freq = '98.000';
  await m.run(60);
  m.feeds.groups = false;
  m.receiver.freq = '91.600';
  await m.run(6);
  m.feeds.groups = true;
  await m.run(30);
  assert.deepEqual(m.titles(), []);
});

test('stale receiver values are not evaluated while /text reconnects', async t => {
  const m = createMonitor(t, { config: { recoverySeconds: 1 } });
  await m.run(30);
  m.receiver.sig = 5;
  await m.run(40);
  m.feeds.receiver = false;
  await m.run(20);
  m.receiver.sig = 70;
  m.sockets.findLast(s => s.url.endsWith('/text')).drop();
  m.feeds.refuse = true;
  await m.run(30);
  assert.equal(m.titles().includes('Recovery'), false);
});

test('only receivable frequencies and usable loss durations are accepted', t => {
  const m = createMonitor(t, { config: { frequencies: ['Infinity', '0.0001', '1e300', '91,6'], inputLossSeconds: 3 } });
  assert.deepEqual(Array.from(m.getConfig().frequencies), ['91.600']);
  assert.equal(m.getConfig().inputLossSeconds, 10);
});
