'use strict';
// Runs the real backend in a VM with a controllable clock, simulated receiver,
// audio, sockets and notification providers. Nothing leaves the process.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { EventEmitter } = require('node:events');

const pluginDir = path.resolve(__dirname, '../../plugin/PushoverWatchdog');
const backend = process.env.WATCHDOG_BACKEND || path.join(pluginDir, 'pushover-watchdog_server.js');
const source = fs.readFileSync(backend, 'utf8');
const flush = async () => { for (let i = 0; i < 60; i++) await Promise.resolve(); };

function createMonitor(t, options = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'watchdog-monitor-'));
  const configDir = path.join(dir, 'plugins_configs');
  const configPath = path.join(configDir, 'PushoverWatchdog.json');
  fs.mkdirSync(configDir);
  const config = {
    pushoverUserKey: 'synthetic-user', pushoverApiToken: 'synthetic-token', frequencies: ['91.600'], ...options.config
  };
  if (options.rawConfig !== null) fs.writeFileSync(configPath, options.rawConfig ?? JSON.stringify(config));

  let mono = 100000;
  let wall = Date.parse('2026-12-25T00:00:00Z');
  const timers = new Set();
  const addTimer = (fn, delay = 0, repeat = false) => {
    const handle = { fn, delay, repeat, at: mono + delay };
    timers.add(handle);
    return handle;
  };
  const sockets = [];
  class Socket extends EventEmitter {
    static OPEN = 1;
    static CONNECTING = 0;
    readyState = 0;
    constructor(url) { super(); this.url = url; sockets.push(this); }
    open() { this.readyState = 1; this.emit('open'); }
    drop() { this.readyState = 3; this.emit('close'); }
    close() { this.readyState = 3; }
    terminate() { this.readyState = 3; }
  }
  const socketFor = suffix => sockets.findLast(s => s.url.endsWith(suffix) && s.readyState < 2);

  const requests = [];
  const provider = { respond: () => 200 };
  const https = { request(requestOptions, onResponse) {
    const req = new EventEmitter();
    let body = '';
    req.write = chunk => { body += chunk; };
    req.destroy = error => { if (error) req.emit('error', error); };
    req.end = () => {
      const entry = { host: requestOptions.hostname, form: Object.fromEntries(new URLSearchParams(body)), at: mono };
      requests.push(entry);
      const status = provider.respond(entry);
      queueMicrotask(() => {
        if (status instanceof Error) { req.emit('error', status); return; }
        const res = new EventEmitter();
        res.statusCode = status;
        res.destroy = () => {};
        onResponse(res);
        res.emit('end');
      });
    };
    return req;
  } };

  const logs = [];
  const commands = [];
  let followsTuning = false;
  const audio = new EventEmitter();
  const receiver = { freq: '91.600', sig: 70, pi: 'E201', ps: 'PLAY', rds: true, st: true, bw: 0, eq: 0, ims: 0, rt0: '', rt1: '', rt_flag: 0 };
  const pluginsWss = new EventEmitter();
  pluginsWss.clients = new Set();
  const serverConfig = { webserver: { webserverPort: 8080 }, ...options.serverConfig };
  const modules = {
    https, ws: Socket,
    perf_hooks: { performance: { now: () => mono } },
    fs: { ...fs, watch: () => ({ close() {}, on() {} }), ...(options.failRename && { renameSync() { throw new Error('read-only'); } }) },
    '../../server/console': { logInfo: x => logs.push(['info', x]), logWarn: x => logs.push(['warn', x]), logError: x => logs.push(['error', x]) },
    '../../server/server_config': { serverConfig },
    '../../server/datahandler': { dataToSend: receiver },
    '../../server/plugins_api': { getPluginsWss: () => pluginsWss, sendPrivilegedCommand: async command => {
      commands.push(command);
      if (followsTuning && command.startsWith('T')) receiver.freq = (Number(command.slice(1)) / 1000).toFixed(3);
      return true;
    } },
    '../../server/stream/3las.server': { Server: { StdIn: audio } },
    './rds-group-monitor': require(path.join(pluginDir, 'rds-group-monitor.js'))
  };
  const sandbox = {
    Buffer, URL, URLSearchParams, console,
    process: { pid: process.pid, platform: process.platform, stdin: {} },
    Date: class extends Date { constructor(...args) { super(...(args.length ? args : [wall])); } static now() { return wall; } },
    __dirname: path.join(dir, 'plugins/PushoverWatchdog'),
    setTimeout: (fn, delay) => addTimer(fn, delay), setInterval: (fn, delay) => addTimer(fn, delay, true),
    clearTimeout: handle => timers.delete(handle), clearInterval: handle => timers.delete(handle),
    require: name => modules[name] || require(name)
  };
  vm.createContext(sandbox);
  vm.runInContext(`${source}\nglobalThis.testApi = { runtime, saveConfig: json => saveConfig(JSON.parse(json)), currentStatusPayload, dispatchNotifications, getConfig: () => config, rtLog: () => radioTextLogEntries };`, sandbox, { filename: backend });
  const api = sandbox.testApi;
  t.after(() => { api.runtime.stop(); fs.rmSync(dir, { recursive: true, force: true }); });

  const feeds = { receiver: true, audio: true, groups: true, refuse: false };
  let audioLevel = 8000;
  function pcm() {
    const buffer = Buffer.alloc(400);
    for (let i = 0; i < 200; i++) buffer.writeInt16LE(i % 2 ? audioLevel : -audioLevel, i * 2);
    return buffer;
  }
  async function step() {
    mono += 500;
    wall += 500;
    for (const socket of sockets) {
      if (socket.readyState !== 0) continue;
      if (feeds.refuse) { socket.emit('error', new Error('refused')); socket.drop(); } else socket.open();
    }
    if (feeds.receiver) socketFor('/text')?.emit('message', Buffer.from(JSON.stringify(receiver)));
    if (feeds.receiver && feeds.groups) {
      const block = feeds.groups === 'unreadable' ? '----' : '0408';
      socketFor('/rds')?.emit('message', Buffer.from(`G:\r\nE201${block}E0CD2020\r\n\r\n`));
    }
    if (feeds.audio) audio.emit('data', pcm());
    for (const handle of [...timers]) {
      if (!timers.has(handle) || handle.at > mono) continue;
      if (handle.repeat) handle.at += handle.delay; else timers.delete(handle);
      handle.fn();
    }
    await flush();
  }
  const run = async seconds => { for (let i = 0; i < seconds * 2; i++) await step(); };
  const titles = () => requests.map(r => r.form.title?.replace('FM-DX: ', ''));
  return {
    ...api, dir,
    // Pass JSON as the real transport does; objects of another realm are not plain there.
    saveConfig: value => api.saveConfig(JSON.stringify(value)),
    configPath, receiver, feeds, provider, requests, titles, logs, commands, audio, sockets, timers, pluginsWss, run, flush,
    followTuning: () => { followsTuning = true; },
    setAudio: level => { audioLevel = level; },
    jumpWallClock: ms => { wall += ms; },
    clear: () => { requests.length = 0; }
  };
}

module.exports = { createMonitor, flush };
