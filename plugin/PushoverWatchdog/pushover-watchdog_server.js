'use strict';

/*
  Pushover Watchdog for FM-DX Webserver v1.4.x - by Play Radio Constanta
  - Hot-reloads plugins_configs/PushoverWatchdog.json without server restart.
  - Checks configured FM frequencies in rotation.
  - Sends Pushover alerts for:
      1) signal below threshold / white noise: RF signal below the user-defined expected level, evaluated in the configured signal unit
      2) blank / silence: RF signal present, but captured audio below threshold for a configured period
      3) RDS missing: RF signal present, but no valid RDS identity (PI or PS) is decoded for a configured period
      4) stereo indicator unstable/off: the webserver stereo flag drops repeatedly while signal/audio are otherwise OK
      5) RDS group stream loss: a previously active raw RDS group stream stops delivering usable group B blocks
      6) RDS group interruption: configurable number of short four-frame decode interruptions within a rolling minute
      7) monitoring input loss: receiver data or captured audio stops arriving, so the checks above cannot work
  - Sends optional recovery notifications.
  - Provides rolling RadioText logging, retained for the most recent 7 days.
  - Supports independently switchable Pushover, Telegram and Zabbix notification channels.
  - Can re-apply receiver bandwidth / cEQ / iMS settings after watchdog-initiated tuning.
*/

const fs = require('fs');
const path = require('path');
const https = require('https');
const net = require('net');
const crypto = require('crypto');
const { performance } = require('perf_hooks');
const WebSocket = require('ws');

const { logInfo, logWarn, logError } = require('../../server/console');
const { serverConfig } = require('../../server/server_config');
const dataHandler = require('../../server/datahandler');
const pluginsApi = require('../../server/plugins_api');
const audioServer = require('../../server/stream/3las.server');
const {
  BASE_INTERRUPTION_UNREADABLE_FRAMES,
  DEFAULT_INTERRUPTION_EVENTS_PER_MINUTE,
  normalizeInterruptionEventsPerMinute,
  registerInterruptionEvent,
  advanceRdsGroupInterruptionState,
  resetRdsGroupInterruptionState
} = require('./rds-group-monitor');

const PLUGIN_NAME = 'Pushover Watchdog';
const CONFIG_PATH = path.join(__dirname, '../../plugins_configs/PushoverWatchdog.json');
const RT_LOG_PATH = path.join(__dirname, '../../plugins_configs/PushoverWatchdog_RadioText.jsonl');
const RT_SEQUENCE_STATE_PATH = path.join(__dirname, '../../plugins_configs/PushoverWatchdog_RadioText_state.json');
const DBF_TO_DBUV_OFFSET = 11.25;
const DBF_TO_DBM_OFFSET = 120;
const MAX_PLUGIN_MESSAGE_BYTES = 65536;
const MAX_PLUGIN_BUFFERED_BYTES = 256 * 1024;
const MAX_PLUGIN_PENDING_ACTIONS = 8;
const MAX_PLUGIN_TOTAL_PENDING_ACTIONS = 256;
const MAX_PLUGIN_ACTIVE_ACTIONS = 64;
const MAX_PLUGIN_CLIENTS = 512;
const PLUGIN_REJECTION_INTERVAL_MS = 5000;
const REJECTION_LOG_INTERVAL_MS = 10 * 60 * 1000;
const PLUGIN_ACTION_TYPES = new Set([
  'PushoverWatchdog:getConfig', 'PushoverWatchdog:getRtLog',
  'PushoverWatchdog:saveConfig', 'PushoverWatchdog:test', 'PushoverWatchdog:testChannel'
]);
const MAX_PUSHOVER_MESSAGE_CHARS = 950;
const MAX_PUSHOVER_EMERGENCY_SECONDS = 10800;
const MAX_TELEGRAM_MESSAGE_CHARS = 4000;
const MAX_FREQUENCIES = 64;
const MIN_FREQUENCY_MHZ = 0.001;
const MAX_FREQUENCY_MHZ = 1000;
const MIN_TUNE_COMMAND_GAP_MS = 3000;
const MAX_NOTIFICATION_RESPONSE_BYTES = 32768;
const MAX_CONFIG_STRING_CHARS = 512;
const MAX_TEXT_WS_MESSAGE_BYTES = 262144;
const MAX_RDS_GROUP_WS_MESSAGE_BYTES = 65536;
const LOCAL_FEED_RECONNECT_MS = 5000;
// The tuner reports several times per second. Older values are not evaluated.
const RECEIVER_DATA_STALE_MS = 5000;
const AUDIO_DATA_STALE_MS = 10000;
const MIN_INPUT_LOSS_SECONDS = 10;
const RDS_GROUP_ARM_VALID_PACKETS = 3;
const RDS_GROUP_INTERRUPTION_UNREADABLE_FRAMES = BASE_INTERRUPTION_UNREADABLE_FRAMES;
const RDS_GROUP_TARGET_STABLE_MS = 2000;
const MAX_STATUS_STRING_CHARS = 128;
const RT_LOG_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
const RT_LOG_CLEANUP_INTERVAL_MS = 60 * 60 * 1000;
const MAX_RT_LOG_PAGE_SIZE = 250;
const DEFAULT_RT_LOG_PAGE_SIZE = 100;
const MAX_RT_SEQUENCE_STATES = 256;
// Version 2 signatures no longer contain the changeable PS name.
const RT_SEQUENCE_STATE_VERSION = 2;
// Hard safety bounds: normal seven-day rolling retention remains unchanged, while
// malformed or abnormally noisy input cannot grow memory/disk without limit.
const MAX_CONFIG_FILE_BYTES = 256 * 1024;
const MAX_RT_SEQUENCE_STATE_FILE_BYTES = 256 * 1024;
const MAX_RT_LOG_FILE_BYTES = 32 * 1024 * 1024;
const MAX_RT_LOG_ENTRIES = 100000;
const MAX_STEREO_HISTORY_SAMPLES = 7200;
const ADMIN_SESSION_REFRESH_TIMEOUT_MS = 5000;
const NOTIFICATION_TOTAL_TIMEOUT_MS = 12000;
// Pushover asks clients to wait at least five seconds before repeating a request.
const NOTIFICATION_RETRY_BASE_MS = 5000;
const NOTIFICATION_RETRY_MAX_MS = 5 * 60 * 1000;
const NOTIFICATION_RETRY_LIFETIME_MS = 60 * 60 * 1000;
const NOTIFICATION_DELAYED_AFTER_MS = 30000;
const MAX_QUEUED_NOTIFICATIONS = 20;
const PRIVATE_FILE_MODE = 0o600;
// FM-DX publishes RadioText progressively as characters are decoded. Wait until
// the active RT message has remained unchanged before writing it to history.
const RT_LOG_STABLE_MS = 4000;
const RT_LOG_MIN_STABLE_OBSERVATIONS = 2;
const RUNTIME_KEY = '__PushoverWatchdogRuntime';

// Fault conditions and the wording used when they recover.
const FREQUENCY_CONDITIONS = Object.freeze({
  noCarrier: 'carrier',
  rdsMissing: 'RDS',
  rdsGroupsMissing: 'RDS group stream',
  rdsGroupInterrupted: 'RDS group decoding',
  blank: 'modulation',
  stereoUnstable: 'stereo indicator'
});
const INPUT_CONDITIONS = Object.freeze({
  receiverLost: 'receiver data',
  audioLost: 'audio feed'
});
const CONDITION_LABELS = Object.freeze({ ...FREQUENCY_CONDITIONS, ...INPUT_CONDITIONS });

// FM-DX can reload plugins inside the same Node.js process. Keep a small
// runtime registry so an old copy does not leave active timers, WebSockets,
// or event listeners behind after a reload.
if (globalThis[RUNTIME_KEY] && typeof globalThis[RUNTIME_KEY].stop === 'function') {
  try { globalThis[RUNTIME_KEY].stop(); } catch (_) {}
}

const runtime = {
  timers: new Set(),
  cleanups: new Set(),
  stopped: false,
  stop() {
    if (this.stopped) return;
    this.stopped = true;
    for (const timer of this.timers) {
      try { clearTimeout(timer); clearInterval(timer); } catch (_) {}
    }
    this.timers.clear();
    for (const cleanup of this.cleanups) {
      try { cleanup(); } catch (_) {}
    }
    this.cleanups.clear();
  }
};
globalThis[RUNTIME_KEY] = runtime;

function runtimeSetTimeout(fn, delay) {
  if (runtime.stopped) return null;
  const timer = setTimeout(() => {
    runtime.timers.delete(timer);
    if (!runtime.stopped) fn();
  }, delay);
  runtime.timers.add(timer);
  return timer;
}

function runtimeSetInterval(fn, delay) {
  if (runtime.stopped) return null;
  const timer = setInterval(() => {
    if (!runtime.stopped) fn();
  }, delay);
  runtime.timers.add(timer);
  return timer;
}

function runtimeClearTimer(timer) {
  if (!timer) return;
  clearTimeout(timer);
  clearInterval(timer);
  runtime.timers.delete(timer);
}

// Fault and cooldown timing must not depend on wall-clock corrections (NTP).
function monotonicNow() {
  return performance.now();
}

function runtimeAddCleanup(fn) {
  if (runtime.stopped) {
    try { fn(); } catch (_) {}
    return fn;
  }
  runtime.cleanups.add(fn);
  return fn;
}

const defaultConfig = {
  enabled: true,

  pushoverEnabled: true,
  pushoverUserKey: '',
  pushoverApiToken: '',
  pushoverDevice: '',
  pushoverSound: 'pushover',
  pushoverPriority: 0,
  pushoverRetrySeconds: 60,
  pushoverExpireSeconds: 1800,

  telegramEnabled: false,
  telegramBotToken: '',
  telegramChatId: '',
  telegramThreadId: '',

  zabbixEnabled: false,
  zabbixServer: '',
  zabbixPort: 10051,
  zabbixHost: 'FM-DX Webserver',
  zabbixKey: 'fm_dx.watchdog.alert',

  radioTextLoggingEnabled: false,

  frequencies: ['91.600'],
  checkIntervalSeconds: 2,
  tuneSettleSeconds: 4,
  dwellSeconds: 30,
  forceRetuneSeconds: 10,
  forceRetuneBandwidthHz: 'keep',
  forceRetuneCeq: 'keep',
  forceRetuneIms: 'keep',

  signalUnit: 'dbuv',
  signalThreshold: 20,
  noCarrierSeconds: 20,

  rdsMissingSeconds: 30,
  requireCarrierForRds: true,

  // Raw /rds group monitoring is opt-in. It is armed only after the current
  // target has delivered several usable groups, so a station that never sends
  // RDS groups cannot create a false "lost groups" alert.
  rdsGroupMonitoringEnabled: false,
  rdsGroupMissingSeconds: 10,
  rdsGroupInterruptionEventsPerMinute: DEFAULT_INTERRUPTION_EVENTS_PER_MINUTE,
  rdsGroupRequireCarrier: true,

  blankSeconds: 30,
  audioSilenceThresholdDbfs: -45,
  requireCarrierForBlank: true,

  stereoMonitorEnabled: true,
  stereoWindowSeconds: 60,
  stereoMinDrops: 3,
  stereoMinOffSamples: 2,
  stereoRequireCarrier: true,
  stereoRequireAudio: true,
  stereoRequireRdsValid: false,
  stereoRecoverySeconds: 30,

  // Alert when receiver data or previously available audio stops arriving, since
  // the other checks are blind meanwhile. Minimum 10; 0 disables this alert.
  inputLossSeconds: 60,

  recoverySeconds: 10,
  alertCooldownMinutes: 10,
  sendRecoveryNotifications: true,

  includeRdsInfo: true,
  debugLogging: false
};

const UI_CONFIG_KEYS = Object.freeze([
  'enabled',
  'pushoverEnabled',
  'pushoverDevice',
  'pushoverSound',
  'pushoverPriority',
  'pushoverRetrySeconds',
  'pushoverExpireSeconds',
  'telegramEnabled',
  'telegramChatId',
  'telegramThreadId',
  'zabbixEnabled',
  'zabbixServer',
  'zabbixPort',
  'zabbixHost',
  'zabbixKey',
  'radioTextLoggingEnabled',
  'frequencies',
  'checkIntervalSeconds',
  'tuneSettleSeconds',
  'dwellSeconds',
  'forceRetuneSeconds',
  'forceRetuneBandwidthHz',
  'forceRetuneCeq',
  'forceRetuneIms',
  'signalUnit',
  'signalThreshold',
  'noCarrierSeconds',
  'rdsMissingSeconds',
  'requireCarrierForRds',
  'blankSeconds',
  'audioSilenceThresholdDbfs',
  'requireCarrierForBlank',
  'rdsGroupMonitoringEnabled',
  'rdsGroupMissingSeconds',
  'rdsGroupInterruptionEventsPerMinute',
  'rdsGroupRequireCarrier',
  'stereoMonitorEnabled',
  'stereoWindowSeconds',
  'stereoMinDrops',
  'stereoMinOffSamples',
  'stereoRequireCarrier',
  'stereoRequireAudio',
  'stereoRequireRdsValid',
  'stereoRecoverySeconds',
  'inputLossSeconds',
  'recoverySeconds',
  'alertCooldownMinutes',
  'sendRecoveryNotifications',
  'includeRdsInfo'
]);

function mergeAndNormalizeConfig(rawConfig) {
  const merged = { ...defaultConfig, ...(rawConfig || {}) };
  merged.enabled = normalizeBoolean(merged.enabled, defaultConfig.enabled);
  merged.pushoverEnabled = normalizeBoolean(merged.pushoverEnabled, defaultConfig.pushoverEnabled);
  merged.telegramEnabled = normalizeBoolean(merged.telegramEnabled, defaultConfig.telegramEnabled);
  merged.zabbixEnabled = normalizeBoolean(merged.zabbixEnabled, defaultConfig.zabbixEnabled);
  merged.radioTextLoggingEnabled = normalizeBoolean(merged.radioTextLoggingEnabled, defaultConfig.radioTextLoggingEnabled);
  merged.requireCarrierForRds = normalizeBoolean(merged.requireCarrierForRds, defaultConfig.requireCarrierForRds);
  merged.rdsGroupMonitoringEnabled = normalizeBoolean(merged.rdsGroupMonitoringEnabled, defaultConfig.rdsGroupMonitoringEnabled);
  merged.rdsGroupRequireCarrier = normalizeBoolean(merged.rdsGroupRequireCarrier, defaultConfig.rdsGroupRequireCarrier);
  merged.requireCarrierForBlank = normalizeBoolean(merged.requireCarrierForBlank, defaultConfig.requireCarrierForBlank);
  merged.stereoMonitorEnabled = normalizeBoolean(merged.stereoMonitorEnabled, defaultConfig.stereoMonitorEnabled);
  merged.stereoRequireCarrier = normalizeBoolean(merged.stereoRequireCarrier, defaultConfig.stereoRequireCarrier);
  merged.stereoRequireAudio = normalizeBoolean(merged.stereoRequireAudio, defaultConfig.stereoRequireAudio);
  merged.stereoRequireRdsValid = normalizeBoolean(merged.stereoRequireRdsValid, defaultConfig.stereoRequireRdsValid);
  merged.sendRecoveryNotifications = normalizeBoolean(merged.sendRecoveryNotifications, defaultConfig.sendRecoveryNotifications);
  merged.includeRdsInfo = normalizeBoolean(merged.includeRdsInfo, defaultConfig.includeRdsInfo);
  merged.debugLogging = normalizeBoolean(merged.debugLogging, defaultConfig.debugLogging);
  merged.frequencies = normalizeFrequencies(merged.frequencies);
  merged.pushoverUserKey = cleanConfigString(merged.pushoverUserKey, 128);
  merged.pushoverApiToken = cleanConfigString(merged.pushoverApiToken, 128);
  merged.pushoverDevice = cleanConfigString(merged.pushoverDevice, 128);
  merged.pushoverSound = cleanConfigString(merged.pushoverSound, 64) || defaultConfig.pushoverSound;
  merged.telegramBotToken = cleanConfigString(merged.telegramBotToken, 256);
  merged.telegramChatId = cleanConfigString(merged.telegramChatId, 128);
  merged.telegramThreadId = cleanConfigString(merged.telegramThreadId, 32);
  merged.zabbixServer = cleanConfigString(merged.zabbixServer, 255);
  merged.zabbixHost = cleanConfigString(merged.zabbixHost, 255) || defaultConfig.zabbixHost;
  merged.zabbixKey = cleanConfigString(merged.zabbixKey, 255) || defaultConfig.zabbixKey;
  merged.zabbixPort = Math.trunc(positiveNumber(merged.zabbixPort, defaultConfig.zabbixPort, 1));
  if (merged.zabbixPort > 65535) merged.zabbixPort = defaultConfig.zabbixPort;
  merged.forceRetuneBandwidthHz = normalizeRetuneBandwidth(merged.forceRetuneBandwidthHz);
  merged.forceRetuneCeq = normalizeReceiverToggle(merged.forceRetuneCeq);
  merged.forceRetuneIms = normalizeReceiverToggle(merged.forceRetuneIms);
  merged.checkIntervalSeconds = positiveNumber(merged.checkIntervalSeconds, defaultConfig.checkIntervalSeconds, 1);
  merged.tuneSettleSeconds = positiveNumber(merged.tuneSettleSeconds, defaultConfig.tuneSettleSeconds, 0);
  merged.dwellSeconds = positiveNumber(merged.dwellSeconds, defaultConfig.dwellSeconds, 5);
  merged.forceRetuneSeconds = positiveNumber(merged.forceRetuneSeconds, defaultConfig.forceRetuneSeconds, 0);
  merged.signalUnit = normalizeSignalUnit(merged.signalUnit || defaultConfig.signalUnit);
  merged.signalThreshold = finiteNumber(merged.signalThreshold, defaultConfig.signalThreshold);
  merged.noCarrierSeconds = positiveNumber(merged.noCarrierSeconds, defaultConfig.noCarrierSeconds, 1);
  merged.rdsMissingSeconds = positiveNumber(merged.rdsMissingSeconds, defaultConfig.rdsMissingSeconds, 1);
  merged.rdsGroupMissingSeconds = positiveNumber(merged.rdsGroupMissingSeconds, defaultConfig.rdsGroupMissingSeconds, 1);
  merged.rdsGroupInterruptionEventsPerMinute = normalizeInterruptionEventsPerMinute(merged.rdsGroupInterruptionEventsPerMinute);
  merged.blankSeconds = positiveNumber(merged.blankSeconds, defaultConfig.blankSeconds, 1);
  merged.audioSilenceThresholdDbfs = finiteNumber(merged.audioSilenceThresholdDbfs, defaultConfig.audioSilenceThresholdDbfs);
  merged.stereoWindowSeconds = positiveNumber(merged.stereoWindowSeconds, defaultConfig.stereoWindowSeconds, Math.max(2, Number(merged.checkIntervalSeconds || defaultConfig.checkIntervalSeconds)));
  merged.stereoMinDrops = positiveNumber(merged.stereoMinDrops, defaultConfig.stereoMinDrops, 1);
  merged.stereoMinOffSamples = positiveNumber(merged.stereoMinOffSamples, defaultConfig.stereoMinOffSamples, 1);
  merged.stereoRecoverySeconds = positiveNumber(merged.stereoRecoverySeconds, defaultConfig.stereoRecoverySeconds, 1);
  merged.inputLossSeconds = positiveNumber(merged.inputLossSeconds, defaultConfig.inputLossSeconds, 0);
  // Shorter gaps cannot be told apart from normal feed jitter.
  if (merged.inputLossSeconds > 0) merged.inputLossSeconds = Math.max(MIN_INPUT_LOSS_SECONDS, merged.inputLossSeconds);
  merged.recoverySeconds = positiveNumber(merged.recoverySeconds, defaultConfig.recoverySeconds, 1);
  merged.alertCooldownMinutes = positiveNumber(merged.alertCooldownMinutes, defaultConfig.alertCooldownMinutes, 0);
  merged.pushoverPriority = Math.max(-2, Math.min(2, Math.trunc(finiteNumber(merged.pushoverPriority, defaultConfig.pushoverPriority))));
  merged.pushoverRetrySeconds = Math.min(
    MAX_PUSHOVER_EMERGENCY_SECONDS,
    positiveNumber(merged.pushoverRetrySeconds, defaultConfig.pushoverRetrySeconds, 30)
  );
  merged.pushoverExpireSeconds = Math.min(
    MAX_PUSHOVER_EMERGENCY_SECONDS,
    positiveNumber(merged.pushoverExpireSeconds, defaultConfig.pushoverExpireSeconds, 30)
  );
  if (merged.pushoverExpireSeconds < merged.pushoverRetrySeconds) {
    merged.pushoverExpireSeconds = merged.pushoverRetrySeconds;
  }
  return merged;
}

function normalizeBoolean(value, fallback = false) {
  if (typeof value === 'boolean') return value;
  if (typeof value === 'number') return value !== 0;
  const normalized = String(value ?? '').trim().toLowerCase();
  if (['true', '1', 'yes', 'on', 'enabled'].includes(normalized)) return true;
  if (['false', '0', 'no', 'off', 'disabled'].includes(normalized)) return false;
  return Boolean(fallback);
}

function normalizeRadioTextFlag(value) {
  const normalized = String(value ?? '').trim();
  if (normalized === '0') return 0;
  if (normalized === '1') return 1;
  return null;
}

// Number('') and Number(null) are 0; treat blank or non-numeric types as absent.
function toNumber(value) {
  if (typeof value === 'number') return value;
  return typeof value === 'string' && value.trim() ? Number(value) : NaN;
}

function finiteNumber(value, fallback) {
  const n = toNumber(value);
  return Number.isFinite(n) ? n : fallback;
}

function positiveNumber(value, fallback, min) {
  const n = toNumber(value);
  return Number.isFinite(n) ? Math.max(min, n) : fallback;
}

function normalizeReceiverToggle(value) {
  const v = String(value ?? '').trim().toLowerCase();
  return v === 'enabled' || v === 'disabled' ? v : 'keep';
}

function normalizeRetuneBandwidth(value) {
  const v = String(value ?? '').trim().toLowerCase();
  if (!v || v === 'keep') return 'keep';
  const n = Number(v);
  return Number.isFinite(n) && n >= 0 && n <= 500000 ? Math.round(n) : 'keep';
}

function cleanConfigString(value, maxChars = MAX_CONFIG_STRING_CHARS) {
  return String(value ?? '')
    .replace(/[\u0000-\u001F\u007F]/g, '')
    .trim()
    .slice(0, Math.max(0, maxChars));
}

function isPlainObject(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function safeStatusString(value, maxChars = MAX_STATUS_STRING_CHARS) {
  return cleanConfigString(value, maxChars);
}

function safeErrorMessage(error, fallback = 'Unknown error') {
  const message = error && typeof error === 'object' && 'message' in error
    ? error.message
    : error;
  return safeStatusString(message, 512) || safeStatusString(error?.code, 64) || fallback;
}

function sanitizeReceiverData(raw) {
  if (!isPlainObject(raw)) return {};
  return {
    freq: finiteNumber(raw.freq, NaN),
    sig: finiteNumber(raw.sig, NaN),
    pi: safeStatusString(raw.pi, 16),
    ps: safeStatusString(raw.ps, 16),
    rds: typeof raw.rds === 'boolean' || typeof raw.rds === 'number' ? raw.rds : safeStatusString(raw.rds, 32),
    st: typeof raw.st === 'boolean' || typeof raw.st === 'number' ? raw.st : safeStatusString(raw.st, 32),
    bw: finiteNumber(raw.bw, NaN),
    eq: typeof raw.eq === 'boolean' || typeof raw.eq === 'number' ? raw.eq : safeStatusString(raw.eq, 8),
    ims: typeof raw.ims === 'boolean' || typeof raw.ims === 'number' ? raw.ims : safeStatusString(raw.ims, 8),
    rt0: safeStatusString(raw.rt0, 128),
    rt1: safeStatusString(raw.rt1, 128),
    rtFlag: normalizeRadioTextFlag(raw.rt_flag ?? raw.rtFlag)
  };
}

function normalizeSignalUnit(unit) {
  const u = String(unit || '').trim().toLowerCase();
  if (u === 'dbuv' || u === 'dbµv' || u === 'dbμv') return 'dbuv';
  if (u === 'dbm') return 'dbm';
  return 'dbf';
}

function signalUnitLabel(unit = config?.signalUnit) {
  const u = normalizeSignalUnit(unit);
  if (u === 'dbuv') return 'dBµV';
  if (u === 'dbm') return 'dBm';
  return 'dBf';
}

function signalFromRawDbf(rawDbf, unit = config?.signalUnit) {
  const v = Number(rawDbf);
  if (!Number.isFinite(v)) return NaN;
  const u = normalizeSignalUnit(unit);
  if (u === 'dbuv') return v - DBF_TO_DBUV_OFFSET;
  if (u === 'dbm') return v - DBF_TO_DBM_OFFSET;
  return v;
}

function formatSignal(rawDbf) {
  const raw = Number(rawDbf);
  if (!Number.isFinite(raw)) return 'n/a';
  const unit = normalizeSignalUnit(config.signalUnit);
  const display = signalFromRawDbf(raw, unit);
  const main = `${display.toFixed(1)} ${signalUnitLabel(unit)}`;
  if (unit === 'dbf') return main;
  return `${main} (raw ${raw.toFixed(1)} dBf)`;
}

function readBoundedUtf8File(filePath, maxBytes, description) {
  const size = fs.statSync(filePath).size;
  if (size > maxBytes) throw new Error(`${description} exceeds the safety limit of ${maxBytes} bytes.`);
  return fs.readFileSync(filePath, 'utf8');
}

function restrictPrivateFile(filePath) {
  if (process.platform === 'win32') return;
  try { fs.chmodSync(filePath, PRIVATE_FILE_MODE); } catch (_) {}
}

function writePrivateFileAtomicChunks(filePath, chunks) {
  // Keep transient files private and avoid a predictable temporary filename.
  // The exclusive create prevents overwriting an attacker-created symlink on
  // multi-user POSIX hosts where the configuration directory is writable.
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.${crypto.randomBytes(8).toString('hex')}.tmp`;
  let fd;
  try {
    fd = fs.openSync(tmpPath, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL, PRIVATE_FILE_MODE);
    for (const chunk of chunks) {
      if (chunk) fs.writeFileSync(fd, chunk, { encoding: 'utf8' });
    }
    fs.closeSync(fd);
    fd = undefined;
    restrictPrivateFile(tmpPath);
    fs.renameSync(tmpPath, filePath);
    restrictPrivateFile(filePath);
  } finally {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch (_) {}
    }
    try { if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath); } catch (_) {}
  }
}

function writePrivateFileAtomic(filePath, contents) {
  writePrivateFileAtomicChunks(filePath, [contents]);
}

function appendPrivateUtf8File(filePath, contents) {
  // Preserve efficient append behaviour for the rolling log while refusing to
  // follow a substituted symbolic link on POSIX systems.
  const noFollow = typeof fs.constants.O_NOFOLLOW === 'number' ? fs.constants.O_NOFOLLOW : 0;
  const flags = fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_APPEND | noFollow;
  let fd;
  try {
    fd = fs.openSync(filePath, flags, PRIVATE_FILE_MODE);
    fs.writeFileSync(fd, contents, { encoding: 'utf8' });
  } catch (err) {
    if (err && (err.code === 'ELOOP' || err.code === 'EMLINK')) {
      throw new Error('Refused to append to a symbolic-link RadioText log path.');
    }
    throw err;
  } finally {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch (_) {}
    }
  }
  restrictPrivateFile(filePath);
}

function readConfigFile() {
  // Some Windows editors prepend a byte order mark, which JSON.parse rejects.
  const text = readBoundedUtf8File(CONFIG_PATH, MAX_CONFIG_FILE_BYTES, 'Pushover Watchdog config').replace(/^\uFEFF/, '');
  const parsed = JSON.parse(text);
  if (!isPlainObject(parsed)) throw new Error('The configuration must be a JSON object.');
  restrictPrivateFile(CONFIG_PATH);
  return mergeAndNormalizeConfig(parsed);
}

function ensureConfig() {
  const dir = path.dirname(CONFIG_PATH);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });

  let loaded;
  if (fs.existsSync(CONFIG_PATH)) {
    try {
      loaded = readConfigFile();
    } catch (err) {
      // The file holds the only copy of the notification credentials. Never
      // replace it because of a typing mistake; hot reload applies the fix.
      // Until then stay disabled instead of tuning to the default frequency.
      logError(`[${PLUGIN_NAME}] Configuration could not be loaded and was left unchanged: ${configErrorMessage(err)} Monitoring is disabled until ${CONFIG_PATH} is corrected.`);
      return mergeAndNormalizeConfig({ enabled: false });
    }
  } else {
    loaded = mergeAndNormalizeConfig({});
  }

  // Add settings introduced by newer versions to the file.
  try {
    writeConfigFile(loaded);
  } catch (err) {
    logWarn(`[${PLUGIN_NAME}] Configuration file could not be updated: ${safeErrorMessage(err)}`);
  }
  return loaded;
}

// JSON.parse errors can quote part of the file, including credentials.
function configErrorMessage(err) {
  return err instanceof SyntaxError ? 'the file is not valid JSON.' : safeErrorMessage(err);
}

function writeConfigFile(nextConfig) {
  writePrivateFileAtomic(CONFIG_PATH, `${JSON.stringify(nextConfig, null, 2)}\n`);
  rememberConfigMtime();
}

function rememberConfigMtime() {
  try {
    configMtimeMs = fs.statSync(CONFIG_PATH).mtimeMs;
  } catch (_) {}
}

function configAffectsFrequencyLoop(oldConfig, newConfig) {
  return JSON.stringify(oldConfig?.frequencies || []) !== JSON.stringify(newConfig?.frequencies || []) ||
    Number(oldConfig?.dwellSeconds) !== Number(newConfig?.dwellSeconds) ||
    Number(oldConfig?.tuneSettleSeconds) !== Number(newConfig?.tuneSettleSeconds) ||
    Number(oldConfig?.checkIntervalSeconds) !== Number(newConfig?.checkIntervalSeconds) ||
    Number(oldConfig?.forceRetuneSeconds) !== Number(newConfig?.forceRetuneSeconds) ||
    String(oldConfig?.forceRetuneBandwidthHz) !== String(newConfig?.forceRetuneBandwidthHz) ||
    String(oldConfig?.forceRetuneCeq) !== String(newConfig?.forceRetuneCeq) ||
    String(oldConfig?.forceRetuneIms) !== String(newConfig?.forceRetuneIms);
}

function applyConfig(nextConfig, reason) {
  const previous = config;
  config = nextConfig;
  if (configAffectsFrequencyLoop(previous, config)) {
    resetFrequencyStates();
  }
  if (previous.radioTextLoggingEnabled !== config.radioTextLoggingEnabled) {
    // Pending progressive RT must not survive a logging toggle. The settled A/B
    // sequence state deliberately remains intact to avoid duplicate entries.
    clearPendingRadioTextCandidate();
  }
  if (previous.enabled !== config.enabled ||
      previous.rdsGroupMonitoringEnabled !== config.rdsGroupMonitoringEnabled ||
      previous.rdsGroupRequireCarrier !== config.rdsGroupRequireCarrier ||
      Number(previous.rdsGroupMissingSeconds) !== Number(config.rdsGroupMissingSeconds) ||
      Number(previous.rdsGroupInterruptionEventsPerMinute) !== Number(config.rdsGroupInterruptionEventsPerMinute)) {
    resetAllRdsGroupTracking();
    if (!config.rdsGroupMonitoringEnabled) rdsGroupFeed.close();
  }
  if (previous.stereoMonitorEnabled && !config.stereoMonitorEnabled) {
    for (const st of states.values()) {
      st.stereoHistory = [];
      st.conditions.stereoUnstable = createCondition();
    }
  }
  sendPluginMessage('PushoverWatchdog:config', sanitizedConfigForUi(config));
  sendPluginMessage('PushoverWatchdog:status', currentStatusPayload());
  logInfo(`[${PLUGIN_NAME}] Configuration reloaded (${reason}).`);
}

function warnConfigThrottled(message) {
  const now = monotonicNow();
  if (lastConfigErrorAt && now - lastConfigErrorAt < 30000) return;
  lastConfigErrorAt = now;
  logWarn(`[${PLUGIN_NAME}] ${message}`);
}

function startConfigHotReload() {
  // The file is replaced atomically on save, which detaches fs.watch on Linux,
  // so one modification-time check per second is the single reload mechanism.
  runtimeSetInterval(() => {
    let mtime;
    try {
      mtime = fs.statSync(CONFIG_PATH).mtimeMs;
    } catch (err) {
      warnConfigThrottled(`Config file stat failed: ${safeErrorMessage(err)}`);
      return;
    }
    if (mtime === configMtimeMs) return;
    try {
      const reloaded = readConfigFile();
      configMtimeMs = mtime;
      lastConfigErrorAt = 0;
      applyConfig(reloaded, 'file change');
    } catch (err) {
      warnConfigThrottled(`Config reload skipped: ${configErrorMessage(err)}`);
    }
  }, 1000);
}

function saveConfig(newConfig) {
  // FM-DX broadcasts client-originated /data_plugins messages to other plugin
  // clients. Accept only fields represented by this UI schema; server-only and
  // forward-compatible values remain authoritative on disk. Reading once here
  // also avoids overwriting a credential that an administrator has just edited
  // directly before fs.watch/polling has reloaded it.
  const rawUiUpdate = isPlainObject(newConfig) ? newConfig : {};
  const uiUpdate = {};
  for (const key of UI_CONFIG_KEYS) {
    if (Object.prototype.hasOwnProperty.call(rawUiUpdate, key)) uiUpdate[key] = rawUiUpdate[key];
  }
  let secretSource = config;
  if (fs.existsSync(CONFIG_PATH)) {
    try {
      secretSource = readConfigFile();
    } catch (err) {
      throw new Error(`The configuration file on the server could not be read and was left unchanged: ${configErrorMessage(err)} Correct it, then save again.`);
    }
  }
  const merged = mergeAndNormalizeConfig({
    // Preserve server-only and forward-compatible keys that are not represented
    // by the current admin form. UI values still take precedence for editable
    // settings, while notification credentials remain server-authoritative.
    ...secretSource,
    ...uiUpdate,
    pushoverUserKey: secretSource.pushoverUserKey,
    pushoverApiToken: secretSource.pushoverApiToken,
    telegramBotToken: secretSource.telegramBotToken
  });
  writeConfigFile(merged);
  applyConfig(merged, 'UI save');
  return merged;
}

function normalizeFrequencies(value) {
  let list = value;
  if (typeof value === 'string') {
    list = value.split(/[\s,;]+/);
  }
  if (!Array.isArray(list)) list = [];
  const out = [];
  const seen = new Set();
  for (const item of list) {
    const n = Number(String(item).replace(',', '.').trim());
    if (!(n >= MIN_FREQUENCY_MHZ && n <= MAX_FREQUENCY_MHZ)) continue;
    const f = n.toFixed(3);
    if (!seen.has(f)) {
      seen.add(f);
      out.push(f);
      if (out.length >= MAX_FREQUENCIES) break;
    }
  }
  return out;
}

let configMtimeMs = 0;
let lastConfigErrorAt = 0;
let lastForcedTuneAt = 0;
let offTargetSinceAt = 0;
let lastTuneCommandAt = 0;
let lastTuneCommandFreq = null;
let config = ensureConfig();
let freqIndex = 0;
let activeFrequency = null;
let activeTuneStartedAt = 0;
let lastCheckAt = 0;
let lastData = null;
let observedTargetStableSinceAt = 0;
let states = new Map();
let currentAudio = {
  dbfs: -Infinity,
  lastUpdate: 0,
  attached: false,
};
let lastAudioStream = null;
let lastReceiverDataAt = 0;
let textFeedOpenedAt = 0;
let receiverDataStale = false;
let monitoringEnabledAt = 0;
let lastAudioDataAt = 0;
let inputConditions = createConditions(INPUT_CONDITIONS);
let audioDataHandler = null;
let audioCloseHandler = null;
let radioTextLogEntries = [];
// RadioText commonly alternates between two RDS A/B sequences (for example,
// now-playing text and a station/promo message). Keep the latest settled value
// for each sequence separately so that returning to an unchanged A or B text
// is not recorded as a new event.
let lastSettledRtBySequence = new Map();
let lastRtLogPruneAt = 0;
let rtLogRewritePending = false;
let pendingRtCandidate = null;
let pendingRtTimer = null;

function normalizeRadioTextLogEntry(raw) {
  if (!isPlainObject(raw)) return null;
  const timestamp = String(raw.timestamp || '');
  const timestampMs = Date.parse(timestamp);
  if (!Number.isFinite(timestampMs)) return null;
  const rt = safeStatusString(raw.rt, 256);
  if (!isNonEmptyText(rt)) return null;
  return {
    timestamp: new Date(timestampMs).toISOString(),
    frequency: frequencyKey(raw.frequency),
    pi: safeStatusString(raw.pi, 16),
    ps: safeStatusString(raw.ps, 16),
    rt,
    rt0: safeStatusString(raw.rt0, 128),
    rt1: safeStatusString(raw.rt1, 128),
    rtFlag: normalizeRadioTextFlag(raw.rtFlag ?? raw.rt_flag)
  };
}

function* radioTextLogFileChunks() {
  const targetBytes = 256 * 1024;
  let lines = [];
  let bytes = 0;
  for (const entry of radioTextLogEntries) {
    const line = `${JSON.stringify(entry)}\n`;
    const lineBytes = Buffer.byteLength(line, 'utf8');
    if (bytes > 0 && bytes + lineBytes > targetBytes) {
      yield lines.join('');
      lines = [];
      bytes = 0;
    }
    lines.push(line);
    bytes += lineBytes;
  }
  if (lines.length > 0) yield lines.join('');
}

function rewriteRadioTextLog() {
  const dir = path.dirname(RT_LOG_PATH);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  writePrivateFileAtomicChunks(RT_LOG_PATH, radioTextLogFileChunks());
}

function readRadioTextLogBounded() {
  const size = fs.statSync(RT_LOG_PATH).size;
  if (size <= MAX_RT_LOG_FILE_BYTES) {
    restrictPrivateFile(RT_LOG_PATH);
    return fs.readFileSync(RT_LOG_PATH, 'utf8');
  }
  const fd = fs.openSync(RT_LOG_PATH, 'r');
  try {
    const start = size - MAX_RT_LOG_FILE_BYTES;
    const buffer = Buffer.allocUnsafe(MAX_RT_LOG_FILE_BYTES);
    const bytesRead = fs.readSync(fd, buffer, 0, buffer.length, start);
    let tail = buffer.subarray(0, bytesRead).toString('utf8');
    const firstNewLine = tail.indexOf('\n');
    tail = firstNewLine >= 0 ? tail.slice(firstNewLine + 1) : '';
    logWarn(`[${PLUGIN_NAME}] RadioText log exceeded the memory safety cap; only the most recent bounded tail was retained.`);
    return tail;
  } finally {
    fs.closeSync(fd);
    restrictPrivateFile(RT_LOG_PATH);
  }
}

function pruneRadioTextLog(now = Date.now(), forceRewrite = false, deferRewrite = false) {
  const cutoff = now - RT_LOG_RETENTION_MS;
  const previousLength = radioTextLogEntries.length;
  let expiredCount = 0;
  while (expiredCount < radioTextLogEntries.length && Date.parse(radioTextLogEntries[expiredCount].timestamp) < cutoff) {
    expiredCount++;
  }
  if (expiredCount) radioTextLogEntries.splice(0, expiredCount);

  if (radioTextLogEntries.length > MAX_RT_LOG_ENTRIES) {
    radioTextLogEntries.splice(0, radioTextLogEntries.length - MAX_RT_LOG_ENTRIES);
    logWarn(`[${PLUGIN_NAME}] RadioText log reached the safety entry cap; oldest retained entries were discarded.`);
  }
  rtLogRewritePending = rtLogRewritePending || forceRewrite || radioTextLogEntries.length !== previousLength;
  if (rtLogRewritePending && !deferRewrite) {
    try {
      rewriteRadioTextLog();
      rtLogRewritePending = false;
    } catch (err) {
      // Disk failures must not escape the periodic maintenance pass. Keep the
      // pending rewrite so the next pass retries it.
      logWarn(`[${PLUGIN_NAME}] RadioText log maintenance write failed: ${safeErrorMessage(err)}`);
    }
  }
  lastRtLogPruneAt = now;
}

function loadRadioTextLog() {
  try {
    if (!fs.existsSync(RT_LOG_PATH)) {
      radioTextLogEntries = [];
      rewriteRadioTextLog();
      return;
    }
    radioTextLogEntries = readRadioTextLogBounded()
      .split(/\r?\n/)
      .filter(Boolean)
      .map(line => {
        try { return normalizeRadioTextLogEntry(JSON.parse(line)); } catch (_) { return null; }
      })
      .filter(Boolean)
      .sort((a, b) => Date.parse(a.timestamp) - Date.parse(b.timestamp));
    pruneRadioTextLog(Date.now(), true);
  } catch (err) {
    radioTextLogEntries = [];
    logWarn(`[${PLUGIN_NAME}] RadioText log could not be loaded: ${err.message}`);
  }
}

function currentRadioText(data) {
  const rt0 = isNonEmptyText(data?.rt0) ? String(data.rt0).trim() : '';
  const rt1 = isNonEmptyText(data?.rt1) ? String(data.rt1).trim() : '';
  const rtFlag = normalizeRadioTextFlag(data?.rtFlag ?? data?.rt_flag);

  // FM-DX exposes RT A/B as rt0 and rt1 and identifies the active message via
  // rt_flag. Never join the old and current buffers into one logged event.
  let rt = '';
  if (rtFlag === 0) rt = rt0;
  else if (rtFlag === 1) rt = rt1;
  else rt = rt0 || rt1; // compatibility fallback for payloads without rt_flag

  return { rt, rt0, rt1, rtFlag };
}

function radioTextIdentity(pi, ps) {
  // PS often scrolls or changes with the programme, so it identifies the station
  // only while no PI code is available.
  return isNonEmptyText(pi) ? `pi:${safeStatusString(pi, 16)}` : `ps:${safeStatusString(ps, 16)}`;
}

function radioTextSignature(frequency, pi, ps, rt) {
  // The signature represents the fully settled text for one station.
  return [frequencyKey(frequency), radioTextIdentity(pi, ps), safeStatusString(rt, 256)].join('|');
}

function radioTextSequenceKey(frequency, pi, ps, rtFlag) {
  const normalizedFlag = normalizeRadioTextFlag(rtFlag);
  const sequence = normalizedFlag === null ? 'single' : `rt${normalizedFlag}`;
  return [frequencyKey(frequency), radioTextIdentity(pi, ps), sequence].join('|');
}

function rememberSettledRadioTextSequence(sequenceKey, signature) {
  if (!isNonEmptyText(sequenceKey) || !isNonEmptyText(signature)) return;
  // Refresh insertion order so an unusually large set of monitored services can
  // be bounded without retaining stale receiver state forever.
  lastSettledRtBySequence.delete(sequenceKey);
  lastSettledRtBySequence.set(sequenceKey, signature);
  while (lastSettledRtBySequence.size > MAX_RT_SEQUENCE_STATES) {
    lastSettledRtBySequence.delete(lastSettledRtBySequence.keys().next().value);
  }
}

function writeRadioTextSequenceState() {
  try {
    const dir = path.dirname(RT_SEQUENCE_STATE_PATH);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    const body = {
      version: RT_SEQUENCE_STATE_VERSION,
      sequences: Object.fromEntries(lastSettledRtBySequence)
    };
    writePrivateFileAtomic(RT_SEQUENCE_STATE_PATH, `${JSON.stringify(body, null, 2)}\n`);
  } catch (err) {
    logWarn(`[${PLUGIN_NAME}] RadioText sequence state could not be written: ${err.message}`);
  }
}

function rebuildRadioTextSequenceStateFromRetainedLog() {
  lastSettledRtBySequence = new Map();
  for (const entry of radioTextLogEntries) {
    const key = radioTextSequenceKey(entry.frequency, entry.pi, entry.ps, entry.rtFlag);
    const signature = radioTextSignature(entry.frequency, entry.pi, entry.ps, entry.rt);
    rememberSettledRadioTextSequence(key, signature);
  }
}

function loadRadioTextSequenceState() {
  try {
    if (fs.existsSync(RT_SEQUENCE_STATE_PATH)) {
      const parsed = JSON.parse(readBoundedUtf8File(RT_SEQUENCE_STATE_PATH, MAX_RT_SEQUENCE_STATE_FILE_BYTES, 'RadioText sequence state'));
      restrictPrivateFile(RT_SEQUENCE_STATE_PATH);
      if (isPlainObject(parsed) && parsed.version === RT_SEQUENCE_STATE_VERSION && isPlainObject(parsed.sequences)) {
        lastSettledRtBySequence = new Map();
        for (const [key, signature] of Object.entries(parsed.sequences)) {
          if (isNonEmptyText(key) && isNonEmptyText(signature)) {
            rememberSettledRadioTextSequence(key, signature);
          }
        }
        return;
      }
    }
  } catch (err) {
    logWarn(`[${PLUGIN_NAME}] RadioText sequence state could not be loaded: ${err.message}`);
  }
  // The state file is missing or from an older version. Seed the sequence
  // tracker from retained history so the upgrade does not immediately repeat
  // the most recently recorded A/B texts.
  rebuildRadioTextSequenceStateFromRetainedLog();
  writeRadioTextSequenceState();
}

function clearPendingRadioTextCandidate() {
  runtimeClearTimer(pendingRtTimer);
  pendingRtTimer = null;
  pendingRtCandidate = null;
}

runtimeAddCleanup(clearPendingRadioTextCandidate);

function appendFinalRadioTextEntry(candidate) {
  if (!candidate) return;
  if (lastSettledRtBySequence.get(candidate.sequenceKey) === candidate.signature) return;
  const entry = {
    timestamp: new Date().toISOString(),
    frequency: candidate.frequency,
    pi: candidate.pi,
    ps: candidate.ps,
    rt: candidate.rt,
    rt0: candidate.rt0,
    rt1: candidate.rt1,
    rtFlag: candidate.rtFlag
  };

  try {
    appendPrivateUtf8File(RT_LOG_PATH, `${JSON.stringify(entry)}\n`);
    radioTextLogEntries.push(entry);
    rememberSettledRadioTextSequence(candidate.sequenceKey, candidate.signature);
    writeRadioTextSequenceState();
    if (radioTextLogEntries.length > MAX_RT_LOG_ENTRIES || !lastRtLogPruneAt || Date.now() - lastRtLogPruneAt >= RT_LOG_CLEANUP_INTERVAL_MS) {
      pruneRadioTextLog(Date.now(), false, true);
    }
    sendPluginMessage('PushoverWatchdog:rtLogChanged', { latest: entry });
  } catch (err) {
    logWarn(`[${PLUGIN_NAME}] RadioText log write failed: ${err.message}`);
  }
}

function commitPendingRadioTextCandidate(expectedSignature) {
  pendingRtTimer = null;
  const candidate = pendingRtCandidate;
  if (!candidate || candidate.signature !== expectedSignature) return;
  if (candidate.confirmations < RT_LOG_MIN_STABLE_OBSERVATIONS) {
    clearPendingRadioTextCandidate();
    return;
  }

  const latestData = lastData;
  const latestText = currentRadioText(latestData);
  const latestSignature = radioTextSignature(latestData?.freq, latestData?.pi, latestData?.ps, latestText.rt);
  if (!config.radioTextLoggingEnabled || !isRdsPresent(latestData) || !hasValidRdsIdentity(latestData) || latestSignature !== expectedSignature) {
    clearPendingRadioTextCandidate();
    return;
  }

  appendFinalRadioTextEntry(candidate);
  clearPendingRadioTextCandidate();
}

function recordRadioTextIfChanged(data) {
  if (!config.radioTextLoggingEnabled || !data || !isRdsPresent(data) || !hasValidRdsIdentity(data)) {
    clearPendingRadioTextCandidate();
    return;
  }

  const text = currentRadioText(data);
  if (!isNonEmptyText(text.rt)) {
    clearPendingRadioTextCandidate();
    return;
  }

  const signature = radioTextSignature(data.freq, data.pi, data.ps, text.rt);
  const sequenceKey = radioTextSequenceKey(data.freq, data.pi, data.ps, text.rtFlag);
  if (lastSettledRtBySequence.get(sequenceKey) === signature) {
    clearPendingRadioTextCandidate();
    return;
  }

  const candidate = {
    signature,
    sequenceKey,
    frequency: frequencyKey(data.freq),
    pi: safeStatusString(data.pi, 16),
    ps: safeStatusString(data.ps, 16),
    rt: safeStatusString(text.rt, 256),
    rt0: safeStatusString(text.rt0, 128),
    rt1: safeStatusString(text.rt1, 128),
    rtFlag: text.rtFlag,
    confirmations: 1
  };

  if (pendingRtCandidate && pendingRtCandidate.signature === signature) {
    pendingRtCandidate = { ...candidate, confirmations: pendingRtCandidate.confirmations + 1 };
    return;
  }

  clearPendingRadioTextCandidate();
  pendingRtCandidate = candidate;
  pendingRtTimer = runtimeSetTimeout(() => commitPendingRadioTextCandidate(signature), RT_LOG_STABLE_MS);
}

function radioTextLogPage(request = {}) {
  pruneRadioTextLog(Date.now(), false, true);
  const requestedLimit = Math.trunc(finiteNumber(request.limit, DEFAULT_RT_LOG_PAGE_SIZE));
  const limit = Math.max(1, Math.min(MAX_RT_LOG_PAGE_SIZE, requestedLimit));
  const parsedBefore = request.before ? Date.parse(String(request.before)) : Infinity;
  const beforeMs = Number.isFinite(parsedBefore) ? parsedBefore : Infinity;
  const entries = [];
  let hasMore = false;
  // Entries are maintained chronologically; walk backwards and stop as soon as
  // the requested page is full rather than copying/sorting the complete history.
  for (let index = radioTextLogEntries.length - 1; index >= 0; index -= 1) {
    const entry = radioTextLogEntries[index];
    if (Date.parse(entry.timestamp) >= beforeMs) continue;
    if (entries.length < limit) entries.push(entry);
    else {
      hasMore = true;
      break;
    }
  }
  return {
    entries,
    retentionDays: 7,
    hasMore,
    nextBefore: entries.length ? entries[entries.length - 1].timestamp : null
  };
}

function logDebug(message) {
  if (config.debugLogging) logInfo(`[${PLUGIN_NAME}] ${message}`);
}

function frequencyKey(freq) {
  const n = Number(freq);
  return Number.isFinite(n) ? n.toFixed(3) : (safeStatusString(freq, 32) || 'unknown');
}

function createCondition() {
  return { since: 0, alerted: false, lastAlertAt: 0, recoverySince: 0 };
}

function createConditions(definitions) {
  return Object.fromEntries(Object.keys(definitions).map(kind => [kind, createCondition()]));
}

// Open alerts are kept so that they can still be closed by a recovery message.
function restartConditionTimers(conditions) {
  for (const condition of Object.values(conditions)) {
    condition.since = 0;
    condition.recoverySince = 0;
  }
}

function getState(freq) {
  const key = frequencyKey(freq);
  if (!states.has(key)) {
    states.set(key, {
      conditions: createConditions(FREQUENCY_CONDITIONS),
      suspendedAt: 0,
      stereoHistory: [],
      rdsGroupLastSeenAt: 0,
      rdsGroupHeldAt: 0,
      rdsGroupLastType: '',
      rdsGroupValidPackets: 0,
      rdsGroupArmed: false,
      rdsGroupUnreadableStreak: 0,
      rdsGroupInterruptionEventTimes: []
    });
  }
  return states.get(key);
}

function resetFrequencyStates() {
  const previous = states;
  states = new Map();
  for (const freq of config.frequencies) {
    const conditions = previous.get(frequencyKey(freq))?.conditions;
    if (!conditions) continue;
    restartConditionTimers(conditions);
    getState(freq).conditions = conditions;
  }
  freqIndex = 0;
  activeFrequency = null;
  activeTuneStartedAt = 0;
  offTargetSinceAt = 0;
  observedTargetStableSinceAt = 0;
}

function resetObservedTargetStability() {
  observedTargetStableSinceAt = 0;
}

// Alert flags are kept: an open RDS group alert must still be closed by a
// recovery message after the receiver returns and delivers a fresh baseline.
function clearRdsGroupObservationState(st) {
  st.rdsGroupLastSeenAt = 0;
  st.rdsGroupHeldAt = 0;
  st.rdsGroupLastType = '';
  st.rdsGroupValidPackets = 0;
  st.rdsGroupArmed = false;
  resetRdsGroupInterruptionState(st);
}

function suspendRdsGroupTrackingForOffTarget(freq, observedFreq) {
  if (!config.rdsGroupMonitoringEnabled) return;
  const st = getState(freq);
  if (!st.rdsGroupValidPackets) return;
  clearRdsGroupObservationState(st);
  logDebug(`RDS group monitoring suspended for ${frequencyKey(freq)} MHz because the receiver is temporarily on ${Number.isFinite(Number(observedFreq)) ? Number(observedFreq).toFixed(3) : 'another'} MHz.`);
}

function resetAllRdsGroupTracking() {
  for (const st of states.values()) {
    clearRdsGroupObservationState(st);
    if (config.rdsGroupMonitoringEnabled) continue;
    st.conditions.rdsGroupsMissing = createCondition();
    st.conditions.rdsGroupInterrupted = createCondition();
  }
}

// While the target cannot be observed, elapsed fault/recovery time stands still.
function suspendEvaluation(now) {
  for (const st of states.values()) {
    if (!st.suspendedAt) st.suspendedAt = now;
  }
}

function resumeEvaluation(st, now) {
  if (!st.suspendedAt) return;
  const gap = now - st.suspendedAt;
  st.suspendedAt = 0;
  for (const condition of Object.values(st.conditions)) {
    if (condition.since) condition.since += gap;
    if (condition.recoverySince) condition.recoverySince += gap;
  }
}

const pluginClientBroadcasts = new WeakMap();

function sendPluginMessage(type, value) {
  // Every Pushover Watchdog backend message is administrator-only. Defaulting
  // the whole helper to private delivery prevents future message types from
  // becoming public merely because a sensitivity allowlist was not updated.
  if (runtime.stopped) return;
  const wss = pluginsApi.getPluginsWss();
  if (!wss) return;
  wss.clients.forEach(client => {
    if (!isAdminAuthenticatedWs(client) || client.readyState !== WebSocket.OPEN) return;
    // Revalidate broadcasts too: a logged-out browser can retain its socket.
    // Keep only the newest value of each broadcast while a reload is pending,
    // avoiding an ever-growing callback queue if the session store is slow.
    const pending = pluginClientBroadcasts.get(client);
    if (pending) { pending.set(type, value); return; }
    const messages = new Map([[type, value]]);
    pluginClientBroadcasts.set(client, messages);
    refreshAdminAuthenticatedWs(client).then(authenticated => {
      pluginClientBroadcasts.delete(client);
      if (!authenticated) return;
      for (const [messageType, messageValue] of messages) {
        sendPluginMessageTo(client, messageType, messageValue);
      }
    });
  });
}

function sendPluginMessageTo(client, type, value) {
  if (runtime.stopped || !client || client.readyState !== WebSocket.OPEN) return;
  const message = { type, value };
  if (type !== 'PushoverWatchdog:channel' && client.__pushoverWatchdogChannelToken) {
    message.channelToken = client.__pushoverWatchdogChannelToken;
  }
  try {
    const payload = JSON.stringify(message);
    if (client.bufferedAmount + Buffer.byteLength(payload) > MAX_PLUGIN_BUFFERED_BYTES) {
      disconnectPluginClient(client);
      return;
    }
    client.send(payload);
  } catch (_) {}
}

function ensurePluginClientChannel(client) {
  if (!client || client.__pushoverWatchdogOriginAllowed !== true) return null;
  if (!client.__pushoverWatchdogChannelToken) {
    try {
      client.__pushoverWatchdogChannelToken = crypto.randomBytes(24).toString('base64url');
    } catch (err) {
      logError(`[${PLUGIN_NAME}] Failed to create plugin-channel token: ${safeErrorMessage(err)}`);
      return null;
    }
    sendPluginMessageTo(client, 'PushoverWatchdog:channel', {
      token: client.__pushoverWatchdogChannelToken
    });
  }
  return client.__pushoverWatchdogChannelToken;
}

function isAdminAuthenticatedWs(client) {
  return !!(client &&
    client.__pushoverWatchdogOriginAllowed === true &&
    client.__pushoverWatchdogSession?.isAdminAuthenticated === true);
}

function rejectUnauthenticated(client, action) {
  const state = pluginClientMessageHandlers.get(client)?.state;
  if (!state) return;
  logRejection(action);
  const now = Date.now();
  if (now - state.lastRejectionAt < PLUGIN_REJECTION_INTERVAL_MS) return;
  state.lastRejectionAt = now;
  sendPluginMessageTo(client, 'PushoverWatchdog:toast', {
    level: 'error',
    message: `Administrator login required to ${action}.`,
    // A stalled session store does not prove that the session has ended.
    loginRequired: client.__pushoverWatchdogSessionTimedOut !== true
  });
}

// One shared interval bounds the log for stale pages that keep retrying and for
// an attacker who rotates connections.
function logRejection(action) {
  const now = monotonicNow();
  if (now - rejectionLog.at < REJECTION_LOG_INTERVAL_MS) {
    rejectionLog.suppressed++;
    return;
  }
  const repeats = rejectionLog.suppressed ? ` ${rejectionLog.suppressed} more since the previous report.` : '';
  rejectionLog.at = now;
  rejectionLog.suppressed = 0;
  logWarn(`[${PLUGIN_NAME}] Rejected unauthenticated plugin action: ${action}. A page left open since before a server restart needs a new administrator login.${repeats}`);
}

function detachAudioMonitor() {
  if (lastAudioStream) {
    try {
      if (audioDataHandler) lastAudioStream.off('data', audioDataHandler);
      if (audioCloseHandler) {
        lastAudioStream.off('close', audioCloseHandler);
        lastAudioStream.off('end', audioCloseHandler);
        lastAudioStream.off('error', audioCloseHandler);
      }
    } catch (_) {}
  }
  lastAudioStream = null;
  audioDataHandler = null;
  audioCloseHandler = null;
  currentAudio.attached = false;
  currentAudio.lastUpdate = 0;
  currentAudio.dbfs = -Infinity;
}

runtimeAddCleanup(detachAudioMonitor);

function attachAudioMonitor() {
  const srv = audioServer.Server;
  const stream = srv && srv.StdIn;
  if (!stream || stream === process.stdin || stream === lastAudioStream) return;
  if (stream.destroyed || stream.readableEnded) return;

  // If FM-DX swaps the audio stream without closing the old one, remove the old
  // listeners before attaching to the new stream. This prevents duplicate audio
  // analysis work and listener accumulation.
  detachAudioMonitor();

  lastAudioStream = stream;
  currentAudio.attached = true;

  audioDataHandler = (buffer) => {
    try {
      processAudioBuffer(buffer);
    } catch (err) {
      logWarn(`[${PLUGIN_NAME}] Audio analysis error: ${err.message}`);
    }
  };

  audioCloseHandler = () => {
    if (lastAudioStream === stream) detachAudioMonitor();
  };

  stream.on('data', audioDataHandler);
  stream.on('close', audioCloseHandler);
  stream.on('end', audioCloseHandler);
  stream.on('error', audioCloseHandler);

  logInfo(`[${PLUGIN_NAME}] Audio monitor attached to FM-DX audio stream.`);
}

function pcm16LeDbfs(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 2) return null;

  let sumSquares = 0;
  let samples = 0;
  for (let i = 0; i + 1 < buffer.length; i += 2) {
    const sample = buffer.readInt16LE(i);
    sumSquares += sample * sample;
    samples++;
  }
  if (!samples) return null;

  // Divide once after accumulation instead of normalizing every sample. This is
  // mathematically equivalent and keeps the hot audio path lighter.
  const rms = Math.sqrt(sumSquares / samples) / 32768;
  return rms > 0 ? 20 * Math.log10(rms) : -Infinity;
}

function processAudioBuffer(buffer) {
  const dbfs = pcm16LeDbfs(buffer);
  if (dbfs === null) return;

  // Light smoothing, enough for silence detection without overreacting to one quiet buffer.
  if (!Number.isFinite(currentAudio.dbfs)) currentAudio.dbfs = dbfs;
  else currentAudio.dbfs = (currentAudio.dbfs * 0.75) + (dbfs * 0.25);
  currentAudio.lastUpdate = lastAudioDataAt = monotonicNow();
}

function disposeLocalWebSocket(socket) {
  if (!socket) return;
  try { socket.removeAllListeners(); } catch (_) {}
  // A CONNECTING ws can emit an error while being terminated. Keep one no-op
  // listener after removing plugin listeners so teardown cannot become an
  // unhandled EventEmitter 'error'.
  try { socket.on('error', () => {}); } catch (_) {}
  try {
    if (socket.readyState === WebSocket.CONNECTING && typeof socket.terminate === 'function') socket.terminate();
    else socket.close();
  } catch (_) {}
}

// One client implementation for the FM-DX loopback feeds (/text and /rds).
function createLocalFeed({ endpoint, maxPayload, isEnabled, onOpen, onMessage, onClose }) {
  let socket = null;
  let reconnectTimer = null;
  let outageLogged = false;

  // Report an outage once instead of on every reconnect attempt.
  const logOutage = detail => {
    if (outageLogged) return;
    outageLogged = true;
    logWarn(`[${PLUGIN_NAME}] ${endpoint} WebSocket ${detail}. Retrying every ${LOCAL_FEED_RECONNECT_MS / 1000} seconds.`);
  };

  const connect = () => {
    if (runtime.stopped || socket || reconnectTimer || !isEnabled()) return;
    const webserverPort = serverConfig.webserver.webserverPort || 8080;
    const current = new WebSocket(`ws://127.0.0.1:${webserverPort}${endpoint}`, { maxPayload, perMessageDeflate: false });
    socket = current;
    current.on('open', () => {
      outageLogged = false;
      logInfo(`[${PLUGIN_NAME}] Connected to ${endpoint} WebSocket.`);
      onOpen();
    });
    current.on('message', message => {
      try { onMessage(message); } catch (err) { logDebug(`Ignored malformed ${endpoint} WebSocket message: ${safeErrorMessage(err)}`); }
    });
    current.on('error', err => logOutage(`error: ${safeErrorMessage(err)}`));
    current.on('close', () => {
      if (socket !== current) return;
      socket = null;
      onClose();
      logOutage('closed');
      reconnectTimer = runtimeSetTimeout(() => {
        reconnectTimer = null;
        connect();
      }, LOCAL_FEED_RECONNECT_MS);
    });
  };

  const close = () => {
    runtimeClearTimer(reconnectTimer);
    reconnectTimer = null;
    if (!socket) return;
    disposeLocalWebSocket(socket);
    socket = null;
    onClose();
  };
  runtimeAddCleanup(close);

  return { connect, close, isConnected: () => socket?.readyState === WebSocket.OPEN };
}

const textFeed = createLocalFeed({
  endpoint: '/text',
  maxPayload: MAX_TEXT_WS_MESSAGE_BYTES,
  isEnabled: () => true,
  onOpen: () => { textFeedOpenedAt = monotonicNow(); },
  onMessage: message => {
    lastData = sanitizeReceiverData(JSON.parse(message.toString()));
    lastReceiverDataAt = monotonicNow();
    receiverDataStale = false;
    updateObservedFrequencyTracking(lastData, lastReceiverDataAt);
    recordRadioTextIfChanged(lastData);
  },
  onClose: () => { lastData = null; }
});

const rdsGroupFeed = createLocalFeed({
  endpoint: '/rds',
  maxPayload: MAX_RDS_GROUP_WS_MESSAGE_BYTES,
  isEnabled: () => config.enabled && config.rdsGroupMonitoringEnabled,
  onOpen: () => { if (activeFrequency) clearRdsGroupObservationState(getState(activeFrequency)); },
  onMessage: recordRdsGroupFrames,
  onClose: () => {}
});

// FM-DX exposes raw RDS group frames on the local /rds WebSocket. Each frame
// contains four blocks and uses ---- for a block that did not decode cleanly.
// Group type/version live in block B. Keep valid and unreadable block-B frames
// distinct so short decode interruptions can be detected without changing the
// existing long-duration group-stream-loss logic.
function parseRdsGroupFrameEvents(message) {
  const text = Buffer.isBuffer(message) ? message.toString('utf8') : String(message ?? '');
  const events = [];
  const framePattern = /G:\r?\n([0-9A-Fa-f-]{16})\r?\n/g;
  let match;
  while ((match = framePattern.exec(text)) !== null) {
    const frame = match[1];
    if (!/^(?:[0-9A-Fa-f]{4}|----){4}$/.test(frame)) continue;
    const blockB = frame.slice(4, 8);
    if (blockB === '----') {
      events.push({ usable: false, type: '' });
      continue;
    }
    if (!/^[0-9A-Fa-f]{4}$/.test(blockB)) continue;
    const blockValue = Number.parseInt(blockB, 16);
    if (!Number.isInteger(blockValue)) continue;
    const groupNumber = (blockValue >>> 12) & 0x0f;
    const version = (blockValue & 0x0800) === 0 ? 'A' : 'B';
    events.push({ usable: true, type: `${groupNumber}${version}` });
  }
  return events;
}

function recordRdsGroupFrames(message) {
  if (!config.enabled || !config.rdsGroupMonitoringEnabled) return;
  const target = activeFrequency;
  const now = monotonicNow();
  if (!target || !canUseRdsGroupFramesForTarget(target, now)) return;
  const settleMs = Math.max(0, Number(config.tuneSettleSeconds)) * 1000;
  if ((now - activeTuneStartedAt) < settleMs) return;

  const events = parseRdsGroupFrameEvents(message);
  if (!events.length) return;

  const st = getState(target);
  const signal = signalFromRawDbf(Number(lastData?.sig));
  const signalOk = Number.isFinite(signal) && signal >= Number(config.signalThreshold);

  for (const event of events) {
    if (event.usable) {
      advanceRdsGroupInterruptionState(st, [event]);
      st.rdsGroupLastSeenAt = now;
      st.rdsGroupLastType = event.type;
      st.rdsGroupValidPackets = Math.min(1000000000, st.rdsGroupValidPackets + 1);
      if (!st.rdsGroupArmed && st.rdsGroupValidPackets >= RDS_GROUP_ARM_VALID_PACKETS) {
        st.rdsGroupArmed = true;
        logDebug(`RDS group monitoring armed on ${frequencyKey(target)} MHz after ${st.rdsGroupValidPackets} usable groups.`);
      }
      continue;
    }

    if (config.rdsGroupRequireCarrier && !signalOk) {
      resetRdsGroupInterruptionState(st);
      continue;
    }

    const transition = advanceRdsGroupInterruptionState(st, [event]);
    if (!transition.thresholdReached) continue;
    const condition = st.conditions.rdsGroupInterrupted;
    condition.recoverySince = 0;
    if (condition.alerted) continue;

    const windowState = registerInterruptionEvent(
      st.rdsGroupInterruptionEventTimes,
      now,
      config.rdsGroupInterruptionEventsPerMinute
    );
    st.rdsGroupInterruptionEventTimes = windowState.timestamps;
    if (!windowState.thresholdReached) continue;

    condition.alerted = true;
    condition.lastAlertAt = now;
    st.rdsGroupInterruptionEventTimes = [];
    const eventWord = windowState.count === 1 ? 'event' : 'events';
    sendAlert(
      'rdsGroupInterrupted',
      target,
      lastData || {},
      `RDS group decoding interruptions: ${windowState.count} ${eventWord} within 60 seconds; each event is ${RDS_GROUP_INTERRUPTION_UNREADABLE_FRAMES} consecutive unreadable groups (last usable group: ${st.rdsGroupLastType || 'unknown'}).`
    );
  }
}

function isAllowedWebSocketOrigin(request) {
  const origin = request?.headers?.origin;
  // Non-browser internal clients normally do not send Origin. They are still subject to session checks.
  if (!origin) return true;
  try {
    const originUrl = new URL(origin);
    const host = String(request?.headers?.host || '').toLowerCase();
    return originUrl.host.toLowerCase() === host;
  } catch (_) {
    return false;
  }
}

const pluginClientMessageHandlers = new Map();
const pluginClientAuthCancellations = new WeakMap();
let pluginPendingActions = 0;
let pluginActiveActions = 0;

function createPluginBudget(frames, bytes, seconds = 1) {
  return { frames, bytes, maxFrames: frames, maxBytes: bytes, seconds, at: Date.now() };
}

function takePluginBudget(budget, frames, bytes) {
  const now = Date.now();
  const elapsed = Math.max(0, now - budget.at) / (1000 * budget.seconds);
  budget.at = now;
  budget.frames = Math.min(budget.maxFrames, budget.frames + elapsed * budget.maxFrames);
  budget.bytes = Math.min(budget.maxBytes, budget.bytes + elapsed * budget.maxBytes);
  if (budget.frames < frames || budget.bytes < bytes) return false;
  budget.frames -= frames;
  budget.bytes -= bytes;
  return true;
}

// These budgets belong to this plugin; the shared WSS and its other listeners
// remain owned by FM-DX. Host maxPayload/connection limits are still required.
const pluginFrameBudget = createPluginBudget(2000, 16 * 1024 * 1024);
const pluginActionBudget = createPluginBudget(128, 0, 2);
const pluginConnectionBudget = createPluginBudget(128, 0, 2);
const rejectionLog = { at: -Infinity, suppressed: 0 };

function detachPluginClient(client) {
  const handlers = pluginClientMessageHandlers.get(client);
  if (handlers) {
    client.off('message', handlers.message);
    client.off('close', handlers.close);
    pluginClientMessageHandlers.delete(client);
    pluginPendingActions -= handlers.state.queue.length;
    handlers.state.queue.length = 0;
  }
  clearPluginClientAuthState(client);
}

function disconnectPluginClient(client) {
  detachPluginClient(client);
  // Terminate instead of waiting for a peer-controlled closing handshake.
  try { client.terminate(); } catch (_) {}
}

async function drainPluginActions(client, request, state, handleAction) {
  if (state.running || pluginActiveActions >= MAX_PLUGIN_ACTIVE_ACTIONS) return;
  state.running = true;
  pluginActiveActions++;
  try {
    while (state.queue.length && ownsPluginClient(client, request)) {
      const event = state.queue.shift();
      pluginPendingActions--;
      await handleAction(event);
    }
  } catch (_) {
    // EventEmitter does not consume rejected async-listener promises.
    disconnectPluginClient(client);
  } finally {
    state.running = false;
    pluginActiveActions--;
  }
}

function clearPluginClientAuthState(client) {
  if (!client) return;
  const cancel = pluginClientAuthCancellations.get(client);
  if (cancel) cancel();
  pluginClientAuthCancellations.delete(client);
  pluginClientAuthRefreshes.delete(client);
  pluginClientBroadcasts.delete(client);
  delete client.__pushoverWatchdogOriginAllowed;
  delete client.__pushoverWatchdogRequest;
  delete client.__pushoverWatchdogSession;
  delete client.__pushoverWatchdogChannelToken;
}

const pluginClientAuthRefreshes = new WeakMap();

function ownsPluginClient(client, request) {
  return !runtime.stopped && client?.readyState === WebSocket.OPEN &&
    pluginClientMessageHandlers.has(client) &&
    client.__pushoverWatchdogRequest === request;
}

function refreshAdminAuthenticatedWs(client) {
  const request = client?.__pushoverWatchdogRequest;
  if (!ownsPluginClient(client, request) || client.__pushoverWatchdogOriginAllowed !== true) return Promise.resolve(false);
  const pending = pluginClientAuthRefreshes.get(client);
  if (pending) return pending;
  const session = request?.session || client.__pushoverWatchdogSession;
  if (!session) return Promise.resolve(false);

  // Coalesce concurrent reloads, and discard continuations from closed sockets
  // or retired plugin copies before touching a replacement runtime's state. A
  // bounded timeout keeps a stalled external session store from retaining an
  // unresolved Promise and queued plugin broadcast indefinitely.
  const refresh = new Promise(resolve => {
    let settled = false;
    let timeoutTimer = null;
    let stopCleanup = null;

    const finish = (err, timedOut = false) => {
      if (settled) return;
      settled = true;
      pluginClientAuthCancellations.delete(client);
      runtimeClearTimer(timeoutTimer);
      timeoutTimer = null;
      if (stopCleanup) runtime.cleanups.delete(stopCleanup);
      stopCleanup = null;

      if (!ownsPluginClient(client, request)) { resolve(false); return; }
      client.__pushoverWatchdogSessionTimedOut = timedOut;
      client.__pushoverWatchdogSession = err ? null : (request?.session || session);
      resolve(isAdminAuthenticatedWs(client));
    };

    pluginClientAuthCancellations.set(client, () => finish(new Error('Plugin client disconnected.')));
    stopCleanup = runtimeAddCleanup(() => finish(new Error('Plugin runtime stopped.')));
    timeoutTimer = runtimeSetTimeout(
      () => finish(new Error('Administrator session refresh timed out.'), true),
      ADMIN_SESSION_REFRESH_TIMEOUT_MS
    );

    try {
      if (typeof session.reload === 'function') session.reload(err => finish(err));
      else finish();
    } catch (err) {
      finish(err);
    }
  });
  pluginClientAuthRefreshes.set(client, refresh);
  refresh.then(() => {
    if (pluginClientAuthRefreshes.get(client) === refresh) pluginClientAuthRefreshes.delete(client);
  });
  return refresh;
}

function detachPluginClientMessageHandlers() {
  for (const [client, handlers] of pluginClientMessageHandlers.entries()) {
    try { client.off('message', handlers.message); } catch (_) {}
    try { client.off('close', handlers.close); } catch (_) {}
    pluginPendingActions -= handlers.state.queue.length;
    handlers.state.queue.length = 0;
    clearPluginClientAuthState(client);
  }
  pluginClientMessageHandlers.clear();
}

runtimeAddCleanup(detachPluginClientMessageHandlers);

function registerPluginWebSocketAuthHandlers() {
  const wss = pluginsApi.getPluginsWss();
  if (!wss) {
    runtimeSetTimeout(registerPluginWebSocketAuthHandlers, 1000);
    return;
  }

  const connectionHandler = (client, request) => {
    // Decline plugin attachment under aggregate pressure without disrupting
    // other plugins on the shared transport or allocating per-client state.
    // Administrators are always admitted: their channel token must arrive before
    // any forged one, even while anonymous connections exhaust the budget.
    const originAllowed = isAllowedWebSocketOrigin(request);
    const isAdmin = originAllowed && request?.session?.isAdminAuthenticated === true;
    if (!isAdmin && (pluginClientMessageHandlers.size >= MAX_PLUGIN_CLIENTS ||
        !takePluginBudget(pluginConnectionBudget, 1, 0))) return;
    client.__pushoverWatchdogOriginAllowed = originAllowed;
    client.__pushoverWatchdogRequest = request || null;
    client.__pushoverWatchdogSession = request?.session || null;
    const state = {
      queue: [], running: false, lastRejectionAt: -Infinity,
      budget: createPluginBudget(200, 2 * 1024 * 1024, 2)
    };

    const requireAdmin = async (action) => {
      if (await refreshAdminAuthenticatedWs(client)) {
        if (!ownsPluginClient(client, request)) return false;
        return !!ensurePluginClientChannel(client);
      }
      if (!ownsPluginClient(client, request)) return false;
      rejectUnauthenticated(client, action);
      return false;
    };

    const handleAction = async (event) => {
      if (event.type === 'PushoverWatchdog:getConfig') {
        if (!(await requireAdmin('view Pushover Watchdog settings'))) return;
        sendPluginMessageTo(client, 'PushoverWatchdog:config', sanitizedConfigForUi());
        return;
      }

      if (event.type === 'PushoverWatchdog:getRtLog') {
        if (!(await requireAdmin('view RadioText log'))) return;
        sendPluginMessageTo(client, 'PushoverWatchdog:rtLogPage', radioTextLogPage(isPlainObject(event.value) ? event.value : {}));
        return;
      }

      if (event.type === 'PushoverWatchdog:saveConfig') {
        if (!(await requireAdmin('save Pushover Watchdog settings'))) return;
        try {
          const saved = saveConfig(isPlainObject(event.value) ? event.value : {});
          sendPluginMessageTo(client, 'PushoverWatchdog:config', sanitizedConfigForUi(saved));
          sendPluginMessageTo(client, 'PushoverWatchdog:toast', { level: 'success', message: 'Pushover Watchdog settings saved.' });
          logInfo(`[${PLUGIN_NAME}] Configuration saved from authenticated UI.`);
        } catch (err) {
          sendPluginMessageTo(client, 'PushoverWatchdog:toast', { level: 'error', message: `Save failed: ${safeErrorMessage(err)}` });
        }
        return;
      }

      if (event.type === 'PushoverWatchdog:test' || event.type === 'PushoverWatchdog:testChannel') {
        if (!(await requireAdmin('send FM Monitor test notifications'))) return;
        const channel = event.type === 'PushoverWatchdog:test' ? 'pushover' : String(event.value?.channel || '').toLowerCase();
        await sendTestNotification(channel)
          .then(() => sendPluginMessageTo(client, 'PushoverWatchdog:toast', { level: 'success', message: `${channelLabel(channel)} test notification sent.` }))
          .catch(err => sendPluginMessageTo(client, 'PushoverWatchdog:toast', { level: 'error', message: `${channelLabel(channel)} test failed: ${safeErrorMessage(err)}` }));
      }
    };
    const messageHandler = (message) => {
      if (!ownsPluginClient(client, request)) return;
      const bytes = Buffer.byteLength(message);
      if (!takePluginBudget(state.budget, 1, bytes)) {
        // Before dispatch this might belong to another plugin. Stop our work
        // without terminating the host's shared connection or other listeners.
        detachPluginClient(client);
        return;
      }
      if (!takePluginBudget(pluginFrameBudget, 1, bytes)) return;
      // Preserve the existing per-frame ignore policy on the shared transport;
      // repeated oversized frames still exhaust the byte/count budget above.
      if (bytes > MAX_PLUGIN_MESSAGE_BYTES) return;
      let event;
      try { event = JSON.parse(message.toString()); } catch (_) { return; }
      if (!event || !PLUGIN_ACTION_TYPES.has(event.type)) return;
      if (state.queue.length >= MAX_PLUGIN_PENDING_ACTIONS) {
        disconnectPluginClient(client);
        return;
      }
      // Do not retain work when all execution slots are occupied. Existing
      // per-client queues are drained by their one active worker.
      if ((!state.running && pluginActiveActions >= MAX_PLUGIN_ACTIVE_ACTIONS) ||
          pluginPendingActions >= MAX_PLUGIN_TOTAL_PENDING_ACTIONS ||
          !takePluginBudget(pluginActionBudget, 1, 0)) return;
      state.queue.push(event);
      pluginPendingActions++;
      void drainPluginActions(client, request, state, handleAction);
    };
    const closeHandler = () => {
      client.off('message', messageHandler);
      pluginClientMessageHandlers.delete(client);
      pluginPendingActions -= state.queue.length;
      state.queue.length = 0;
      clearPluginClientAuthState(client);
    };
    pluginClientMessageHandlers.set(client, { message: messageHandler, close: closeHandler, state });
    client.on('message', messageHandler);
    client.once('close', closeHandler);
    if (isAdmin) ensurePluginClientChannel(client);
  };

  wss.on('connection', connectionHandler);
  runtimeAddCleanup(() => {
    try { wss.off('connection', connectionHandler); } catch (_) {}
  });

  logInfo(`[${PLUGIN_NAME}] Administrator-only WebSocket protection enabled.`);
}

function sanitizedConfigForUi(cfg = config) {
  // Use a strict allowlist instead of cloning the complete server config. This
  // prevents future server-only or secret fields from being exposed merely
  // because they were added to the config schema without updating a denylist.
  const visible = {};
  for (const key of UI_CONFIG_KEYS) visible[key] = cfg[key];
  visible.pushoverCredentialsConfigured = !!(cfg.pushoverUserKey && cfg.pushoverApiToken);
  visible.telegramBotConfigured = !!cfg.telegramBotToken;
  return visible;
}

function currentObservedFrequency() {
  const d = lastData || sanitizeReceiverData(dataHandler.dataToSend) || {};
  const f = Number(d.freq);
  return Number.isFinite(f) ? f : NaN;
}

function frequenciesMatch(observed, target, toleranceMhz = 0.015) {
  const observedNumber = Number(observed);
  const targetNumber = Number(target);
  return Number.isFinite(observedNumber) && Number.isFinite(targetNumber) && Math.abs(observedNumber - targetNumber) <= toleranceMhz;
}

function isObservedOnFrequency(freq, toleranceMhz = 0.015) {
  return frequenciesMatch(currentObservedFrequency(), freq, toleranceMhz);
}

function updateObservedFrequencyTracking(data, now) {
  const observed = Number(data?.freq);
  if (!Number.isFinite(observed)) {
    observedTargetStableSinceAt = 0;
    return;
  }

  if (!activeFrequency) {
    observedTargetStableSinceAt = 0;
    return;
  }

  if (frequenciesMatch(observed, activeFrequency)) {
    if (!observedTargetStableSinceAt) observedTargetStableSinceAt = now;
  } else {
    observedTargetStableSinceAt = 0;
    suspendRdsGroupTrackingForOffTarget(activeFrequency, observed);
  }
}

function canUseRdsGroupFramesForTarget(freq, now) {
  if (!isObservedOnFrequency(freq)) return false;
  if (!observedTargetStableSinceAt) return false;
  return (now - observedTargetStableSinceAt) >= RDS_GROUP_TARGET_STABLE_MS;
}

function receiverBoolean(value) {
  if (typeof value === 'boolean') return value;
  if (typeof value === 'number') return value > 0;
  const v = String(value ?? '').trim().toLowerCase();
  if (v === '1' || v === 'true' || v === 'on' || v === 'enabled') return true;
  if (v === '0' || v === 'false' || v === 'off' || v === 'disabled') return false;
  return null;
}

function applyReceiverOptionsAfterTune(reason) {
  if (runtime.stopped) return;
  const commands = [];
  if (config.forceRetuneBandwidthHz !== 'keep') {
    commands.push(`W${config.forceRetuneBandwidthHz}`);
  }

  if (config.forceRetuneCeq !== 'keep' || config.forceRetuneIms !== 'keep') {
    const d = lastData || sanitizeReceiverData(dataHandler.dataToSend) || {};
    const observedCeq = receiverBoolean(d.eq);
    const observedIms = receiverBoolean(d.ims);
    if ((config.forceRetuneCeq === 'keep' && observedCeq === null) || (config.forceRetuneIms === 'keep' && observedIms === null)) {
      logWarn(`[${PLUGIN_NAME}] Skipped cEQ/iMS retune option because the existing state could not be preserved.`);
    } else {
      const ceq = config.forceRetuneCeq === 'keep' ? observedCeq : config.forceRetuneCeq === 'enabled';
      const ims = config.forceRetuneIms === 'keep' ? observedIms : config.forceRetuneIms === 'enabled';
      commands.push(`G${ceq ? '1' : '0'}${ims ? '1' : '0'}`);
    }
  }

  for (const command of commands) {
    Promise.resolve(pluginsApi.sendPrivilegedCommand(command, true))
      .then(ok => {
        if (ok) logDebug(`Applied receiver option ${command} after tune (${reason}).`);
        else logWarn(`[${PLUGIN_NAME}] Could not apply receiver option ${command} after tune (${reason}).`);
      })
      .catch(err => logWarn(`[${PLUGIN_NAME}] Receiver option command ${command} failed after tune (${reason}): ${err.message}`));
  }
}

function tuneTo(freq, reason = 'scheduled', options = {}) {
  if (runtime.stopped) return;
  const mhz = Number(freq);
  if (!Number.isFinite(mhz)) return;

  const force = options && options.force === true;
  const key = frequencyKey(freq);
  const now = monotonicNow();

  if (!force && isObservedOnFrequency(freq)) {
    logDebug(`Skipped tune to ${key} MHz (${reason}) because receiver is already on target.`);
    return;
  }

  if (!force && lastTuneCommandFreq === key && (now - lastTuneCommandAt) < MIN_TUNE_COMMAND_GAP_MS) {
    logDebug(`Skipped duplicate tune to ${key} MHz (${reason}).`);
    return;
  }

  lastTuneCommandAt = now;
  lastTuneCommandFreq = key;
  const command = `T${Math.round(mhz * 1000)}`;
  Promise.resolve(pluginsApi.sendPrivilegedCommand(command, true))
    .then(ok => {
      if (runtime.stopped) return;
      if (ok) {
        clearRdsGroupObservationState(getState(key));
        logDebug(`Tuned to ${key} MHz (${reason})`);
        applyReceiverOptionsAfterTune(reason);
      } else {
        logWarn(`[${PLUGIN_NAME}] Could not tune to ${key} MHz (${reason}).`);
      }
    })
    .catch(err => logWarn(`[${PLUGIN_NAME}] Tune command failed for ${key} MHz (${reason}): ${err.message}`));
}

function chooseNextFrequency(now) {
  const freqs = Array.isArray(config.frequencies) ? config.frequencies : [];
  if (!freqs.length) return null;

  if (!activeFrequency) {
    activeFrequency = freqs[0];
    activeTuneStartedAt = now;
    offTargetSinceAt = 0;
    resetObservedTargetStability();
    tuneTo(activeFrequency, 'initial target');
    return activeFrequency;
  }

  // If only one frequency is configured, do not periodically retune it on dwellSeconds.
  // In single-frequency monitoring, forceRetuneSeconds is the only setting that should
  // bring a manually changed receiver back to the monitored frequency.
  if (freqs.length === 1) {
    const only = freqs[0];
    if (frequencyKey(activeFrequency) !== frequencyKey(only)) {
      activeFrequency = only;
      activeTuneStartedAt = now;
      offTargetSinceAt = 0;
      resetObservedTargetStability();
      tuneTo(activeFrequency, 'single target changed');
    }
    return activeFrequency;
  }

  if ((now - activeTuneStartedAt) >= Math.max(5, Number(config.dwellSeconds || 30)) * 1000) {
    freqIndex = (freqIndex + 1) % freqs.length;
    activeFrequency = freqs[freqIndex];
    activeTuneStartedAt = now;
    offTargetSinceAt = 0;
    resetObservedTargetStability();
    tuneTo(activeFrequency, 'next target');
  }
  return activeFrequency;
}

function currentStatusPayload() {
  const d = lastData || sanitizeReceiverData(dataHandler.dataToSend) || {};
  const activeState = activeFrequency ? states.get(frequencyKey(activeFrequency)) : null;
  const rdsGroupLastSeenAgeSeconds = activeState?.rdsGroupLastSeenAt
    ? Number(Math.max(0, (monotonicNow() - activeState.rdsGroupLastSeenAt) / 1000).toFixed(1))
    : null;
  return {
    activeFrequency,
    currentFrequency: d.freq,
    signal: signalFromRawDbf(d.sig),
    signalRawDbf: Number(d.sig),
    signalUnit: normalizeSignalUnit(config.signalUnit),
    signalUnitLabel: signalUnitLabel(config.signalUnit),
    pi: d.pi,
    ps: d.ps,
    rds: d.rds,
    rdsPresent: isRdsPresent(d),
    rdsValid: hasValidRdsIdentity(d),
    rdsGroupMonitoringEnabled: !!config.rdsGroupMonitoringEnabled,
    rdsGroupSocketConnected: rdsGroupFeed.isConnected(),
    rdsGroupArmed: !!activeState?.rdsGroupArmed,
    rdsGroupLastType: safeStatusString(activeState?.rdsGroupLastType || '', 4),
    rdsGroupLastSeenAgeSeconds,
    rdsGroupValidPackets: Number(activeState?.rdsGroupValidPackets || 0),
    stereo: isStereoOn(d),
    stereoRaw: d.st,
    rt0: d.rt0,
    rt1: d.rt1,
    bw: d.bw,
    eq: d.eq,
    ims: d.ims,
    radioTextLoggingEnabled: !!config.radioTextLoggingEnabled,
    radioTextLogCount: radioTextLogEntries.length,
    audioDbfs: Number.isFinite(currentAudio.dbfs) ? Number(currentAudio.dbfs.toFixed(1)) : null,
    audioAttached: currentAudio.attached,
    audioAgeSeconds: currentAudio.lastUpdate ? Number(((monotonicNow() - currentAudio.lastUpdate) / 1000).toFixed(1)) : null,
    enabled: !!config.enabled
  };
}

function tick() {
  if (runCheck(monotonicNow())) sendPluginMessage('PushoverWatchdog:status', currentStatusPayload());
}

// Returns false when the check interval has not elapsed yet.
function runCheck(now) {
  if (!config.enabled) {
    detachAudioMonitor();
    rdsGroupFeed.close();
    // Input-loss detection starts over when monitoring is enabled again.
    restartConditionTimers(inputConditions);
    monitoringEnabledAt = now;
    lastAudioDataAt = 0;
    suspendEvaluation(now);
    return true;
  }

  attachAudioMonitor();
  if (config.rdsGroupMonitoringEnabled) rdsGroupFeed.connect();

  if ((now - lastCheckAt) < config.checkIntervalSeconds * 1000) return false;
  lastCheckAt = now;

  const targetFreq = chooseNextFrequency(now);
  evaluateMonitoringInputs(targetFreq, now);
  if (!targetFreq) return true;

  const settleMs = config.tuneSettleSeconds * 1000;
  if ((now - activeTuneStartedAt) < settleMs) return true;

  if (isReceiverDataStale(now)) {
    // Old values prove neither a fault nor a recovery.
    suspendEvaluation(now);
    clearRdsGroupObservationState(getState(targetFreq));
    return true;
  }

  const d = lastData || sanitizeReceiverData(dataHandler.dataToSend) || {};
  updateObservedFrequencyTracking(d, now);
  if (!frequenciesMatch(d.freq, targetFreq)) {
    suspendEvaluation(now);
    maybeForceRetune(targetFreq, d.freq, now);
    return true;
  }
  offTargetSinceAt = 0;
  // A manual return to the only target needs the same settling time as a tune
  // command. Rotation already waits after each tune, and its visits can be short.
  if (config.frequencies.length === 1 && (now - observedTargetStableSinceAt) < settleMs) return true;

  evaluateFrequency(targetFreq, d, now);
  return true;
}

function isReceiverDataStale(now) {
  // Without a /text connection the shared in-process receiver object is used, and
  // its age is unknown. Data already known to be stale stays so until a message.
  if (textFeed.isConnected() && now - Math.max(lastReceiverDataAt, textFeedOpenedAt) > RECEIVER_DATA_STALE_MS) receiverDataStale = true;
  return receiverDataStale;
}

function evaluateMonitoringInputs(freq, now) {
  // With auto-shutdown FM-DX intentionally stops the tuner when nobody listens.
  const tunerMayStop = serverConfig.autoShutdown === true && serverConfig.xdrd?.wirelessConnection === true;
  const receiverStale = isReceiverDataStale(now);
  const audioStale = lastAudioDataAt > 0 && now - lastAudioDataAt > AUDIO_DATA_STALE_MS;
  const requiredSeconds = config.inputLossSeconds;

  updateCondition(inputConditions, 'receiverLost', {
    active: requiredSeconds > 0 && receiverStale && !tunerMayStop,
    since: Math.max(lastReceiverDataAt || textFeedOpenedAt, monitoringEnabledAt), requiredSeconds, freq, now,
    reason: elapsed => `No receiver data for ${Math.round(elapsed)} seconds. Signal, RDS and stereo cannot be monitored; check the tuner connection.`
  });
  updateCondition(inputConditions, 'audioLost', {
    active: requiredSeconds > 0 && audioStale,
    since: lastAudioDataAt, requiredSeconds, freq, now,
    reason: elapsed => `No captured audio for ${Math.round(elapsed)} seconds. Silence cannot be monitored; check the audio capture of FM-DX Webserver.`
  });
  settleRecoveries(inputConditions, {
    receiverLost: lastReceiverDataAt > 0 && now - lastReceiverDataAt <= RECEIVER_DATA_STALE_MS,
    audioLost: lastAudioDataAt > 0 && !audioStale
  }, { freq, now });
}

function maybeForceRetune(targetFreq, observedFreq, now) {
  const intervalSeconds = config.forceRetuneSeconds;
  if (intervalSeconds <= 0) return;
  const intervalMs = intervalSeconds * 1000;

  // forceRetuneSeconds is a grace period since the receiver was first observed away
  // from the monitored target, not merely a cooldown between retune commands.
  if (!offTargetSinceAt) {
    offTargetSinceAt = now;
    logDebug(`Receiver is off target ${frequencyKey(targetFreq)} MHz, observed ${Number.isFinite(observedFreq) ? observedFreq.toFixed(3) : 'unknown'} MHz. Starting force-retune grace timer.`);
    return;
  }

  if ((now - offTargetSinceAt) < intervalMs) return;
  if (lastForcedTuneAt && (now - lastForcedTuneAt) < Math.max(1000, Math.min(intervalMs, 10000))) return;

  lastForcedTuneAt = now;
  activeTuneStartedAt = now;
  offTargetSinceAt = 0;
  resetObservedTargetStability();
  tuneTo(targetFreq, `forced retune after ${intervalSeconds}s grace, observed ${Number.isFinite(observedFreq) ? observedFreq.toFixed(3) : 'unknown'} MHz`, { force: true });
}


function isNonEmptyText(value) {
  if (typeof value !== 'string') return false;
  const v = value.trim();
  return v.length > 0 && v !== '-' && v !== '?' && v.toLowerCase() !== 'n/a' && v.toLowerCase() !== 'null' && v.toLowerCase() !== 'undefined';
}

function isRdsLockPresent(data) {
  if (!data || typeof data !== 'object') return false;
  if (data.rds === true) return true;
  if (typeof data.rds === 'string') {
    const v = data.rds.trim().toLowerCase();
    return v === 'true' || v === 'yes' || v === '1' || v === 'locked' || v === 'present';
  }
  if (typeof data.rds === 'number') return data.rds > 0;
  return false;
}

function hasValidRdsIdentity(data) {
  if (!data || typeof data !== 'object') return false;
  return isNonEmptyText(data.pi) || isNonEmptyText(data.ps);
}

function isRdsPresent(data) {
  // Presence means the receiver reports a raw RDS lock/pilot.
  // This may be false/transient on weak signal, noise, or immediately after tuning.
  return isRdsLockPresent(data);
}

function isStereoOn(data) {
  if (!data || typeof data !== 'object') return false;
  const value = data.st;
  if (value === true) return true;
  if (value === false || value === null || typeof value === 'undefined') return false;
  if (typeof value === 'number') return value > 0;
  if (typeof value === 'string') {
    const v = value.trim().toLowerCase();
    return v === 'true' || v === 'yes' || v === '1' || v === 'stereo' || v === 'on';
  }
  return false;
}

function updateStereoHistory(st, now, stereoOn, canCheckStereo) {
  if (!canCheckStereo) {
    st.stereoHistory = [];
    return { drops: 0, offSamples: 0 };
  }

  const windowMs = config.stereoWindowSeconds * 1000;
  st.stereoHistory.push({ t: now, on: !!stereoOn });
  let expiredCount = 0;
  while (expiredCount < st.stereoHistory.length && now - st.stereoHistory[expiredCount].t > windowMs) expiredCount++;
  if (expiredCount) st.stereoHistory.splice(0, expiredCount);
  if (st.stereoHistory.length > MAX_STEREO_HISTORY_SAMPLES) {
    st.stereoHistory.splice(0, st.stereoHistory.length - MAX_STEREO_HISTORY_SAMPLES);
  }

  let drops = 0;
  let offSamples = 0;
  for (let i = 0; i < st.stereoHistory.length; i++) {
    if (!st.stereoHistory[i].on) offSamples++;
    if (i > 0 && st.stereoHistory[i - 1].on && !st.stereoHistory[i].on) drops++;
  }

  return { drops, offSamples };
}

// Tracks one fault and alerts when it has lasted long enough, then again after
// each cooldown while it remains active.
function updateCondition(conditions, kind, { active, since, requiredSeconds, reason, stillActiveSeconds, freq, data, now }) {
  const condition = conditions[kind];
  if (!active) {
    condition.since = 0;
    return;
  }
  if (!condition.since) condition.since = since || now;
  const elapsed = (now - condition.since) / 1000;
  if (elapsed < requiredSeconds) return;
  if (condition.alerted && now - condition.lastAlertAt < config.alertCooldownMinutes * 60000) return;

  const text = condition.alerted
    ? `${reason(elapsed)} Still active after ${Math.round(stillActiveSeconds ?? elapsed)} seconds.`
    : reason(elapsed);
  condition.alerted = true;
  condition.lastAlertAt = now;
  sendAlert(kind, freq, data, text);
}

// Each alerted fault recovers on its own, so a persistent fault cannot hide the
// recovery of another. Faults that are recovering together share one message.
function settleRecoveries(conditions, normal, { freq, data, now, secondsFor = {} }) {
  const recovered = [];
  let confirming = false;
  for (const [kind, condition] of Object.entries(conditions)) {
    if (!condition.alerted) continue;
    if (!normal[kind]) {
      condition.recoverySince = 0;
      continue;
    }
    if (!condition.recoverySince) condition.recoverySince = now;
    if ((now - condition.recoverySince) / 1000 >= (secondsFor[kind] ?? config.recoverySeconds)) recovered.push(kind);
    else confirming = true;
  }
  if (!recovered.length || confirming) return [];

  for (const kind of recovered) conditions[kind] = createCondition();
  if (config.sendRecoveryNotifications) {
    sendAlert('recovery', freq, data, `Recovered: ${recovered.map(kind => CONDITION_LABELS[kind]).join(' + ')} back to normal.`);
  }
  return recovered;
}

function evaluateFrequency(freq, data, now) {
  const st = getState(freq);
  resumeEvaluation(st, now);
  const signal = signalFromRawDbf(data.sig);
  const signalOk = Number.isFinite(signal) && signal >= config.signalThreshold;
  const audioFresh = currentAudio.lastUpdate > 0 && now - currentAudio.lastUpdate < AUDIO_DATA_STALE_MS;
  const audioSilent = audioFresh && currentAudio.dbfs <= config.audioSilenceThresholdDbfs;
  const canCheckBlank = audioFresh && (!config.requireCarrierForBlank || signalOk);
  const canCheckRds = !config.requireCarrierForRds || signalOk;
  // Alerting is based on decoded RDS identity (PI or PS). The raw RDS lock flag is
  // informational only, because it can be false/transient on noise.
  const rdsValid = hasValidRdsIdentity(data);
  const stereoOn = isStereoOn(data);
  const canCheckStereo = config.stereoMonitorEnabled &&
    (!config.stereoRequireCarrier || signalOk) &&
    (!config.stereoRequireAudio || (audioFresh && !audioSilent)) &&
    (!config.stereoRequireRdsValid || rdsValid);

  if (config.rdsGroupRequireCarrier && !signalOk) {
    resetRdsGroupInterruptionState(st);
    // Restart the group timeout when the carrier returns; the decoder needs a
    // moment to synchronize before missing groups mean anything.
    st.rdsGroupHeldAt = now;
  }

  const update = (kind, options) => updateCondition(st.conditions, kind, { freq, data, now, ...options });

  update('noCarrier', {
    active: !signalOk,
    requiredSeconds: config.noCarrierSeconds,
    reason: elapsed => `Signal below threshold / white noise detected for ${Math.round(elapsed)} seconds.`
  });

  update('rdsMissing', {
    active: canCheckRds && !rdsValid,
    requiredSeconds: config.rdsMissingSeconds,
    reason: elapsed => `RDS identity missing for ${Math.round(elapsed)} seconds.`
  });

  // RDS group stream loss. This is intentionally independent from PI/PS:
  // PI/PS can remain cached while raw RDS groups have already stopped arriving.
  // The monitor only arms after receiving several usable group B blocks on the
  // current target, so it detects a sudden loss without alarming on stations
  // that never provided raw group traffic. A local /rds connection problem also
  // suppresses this condition rather than being misreported as transmitter loss.
  const canCheckRdsGroups = config.rdsGroupMonitoringEnabled &&
    rdsGroupFeed.isConnected() &&
    st.rdsGroupArmed &&
    (!config.rdsGroupRequireCarrier || signalOk);
  const groupReferenceAt = Math.max(st.rdsGroupLastSeenAt, st.rdsGroupHeldAt);
  const rdsGroupsMissing = canCheckRdsGroups && (now - groupReferenceAt) / 1000 >= config.rdsGroupMissingSeconds;
  // Recovery needs a real group; a restarted timeout alone proves nothing.
  const rdsGroupsArriving = canCheckRdsGroups && !rdsGroupsMissing && st.rdsGroupLastSeenAt > st.rdsGroupHeldAt;
  update('rdsGroupsMissing', {
    active: rdsGroupsMissing,
    since: groupReferenceAt,
    requiredSeconds: config.rdsGroupMissingSeconds,
    reason: () => `RDS group stream missing for ${Math.round((now - st.rdsGroupLastSeenAt) / 1000)} seconds (last usable group: ${st.rdsGroupLastType || 'unknown'}).`
  });

  update('blank', {
    active: canCheckBlank && audioSilent,
    requiredSeconds: config.blankSeconds,
    reason: elapsed => `Blank / no modulation detected for ${Math.round(elapsed)} seconds.`
  });

  const stereo = updateStereoHistory(st, now, stereoOn, canCheckStereo);
  const stereoWindowSeconds = Math.round(config.stereoWindowSeconds);
  update('stereoUnstable', {
    active: canCheckStereo && (stereo.drops >= config.stereoMinDrops || stereo.offSamples >= config.stereoMinOffSamples),
    requiredSeconds: 0,
    stillActiveSeconds: stereoWindowSeconds,
    reason: () => `Stereo indicator unstable/off: ${stereo.drops} drop(s), ${stereo.offSamples} off sample(s) in the last ${stereoWindowSeconds} seconds.`
  });

  const recovered = settleRecoveries(st.conditions, {
    noCarrier: signalOk,
    rdsMissing: canCheckRds && rdsValid,
    rdsGroupsMissing: rdsGroupsArriving,
    rdsGroupInterrupted: rdsGroupsArriving && st.rdsGroupUnreadableStreak === 0,
    blank: canCheckBlank && !audioSilent,
    stereoUnstable: canCheckStereo && stereoOn
  }, { freq, data, now, secondsFor: { stereoUnstable: config.stereoRecoverySeconds } });
  // Samples from the closed incident must not immediately raise it again.
  if (recovered.includes('stereoUnstable')) st.stereoHistory = [];
}

function formatRds(data) {
  if (!config.includeRdsInfo) return '';
  const lines = [];
  const rdsLock = isRdsLockPresent(data);
  const rdsValid = hasValidRdsIdentity(data);
  lines.push(`PI: ${isNonEmptyText(data?.pi) ? String(data.pi).trim() : '?'}`);
  if (isNonEmptyText(data?.ps)) lines.push(`PS: ${String(data.ps).trim()}`);
  // Prefer the active A/B buffer; the other one may hold an outdated message.
  const { rt, rt0, rt1 } = currentRadioText(data);
  if (rt || rt0 || rt1) lines.push(`RT: ${rt || rt0 || rt1}`);
  lines.push(`RDS lock: ${rdsLock ? 'yes' : '?'}`);
  lines.push(`RDS valid: ${rdsValid ? 'yes' : 'no'}`);
  if (config.rdsGroupMonitoringEnabled && activeFrequency) {
    const st = states.get(frequencyKey(activeFrequency));
    if (st?.rdsGroupArmed) {
      const age = st.rdsGroupLastSeenAt ? Math.max(0, (monotonicNow() - st.rdsGroupLastSeenAt) / 1000).toFixed(1) : '?';
      lines.push(`RDS group: ${st.rdsGroupLastType || '?'} (${age}s ago)`);
    }
  }
  return lines.length ? '\n' + lines.join('\n') : '';
}

const ALERT_TITLES = Object.freeze({
  noCarrier: 'FM-DX: Signal below threshold / white noise',
  rdsMissing: 'FM-DX: RDS missing',
  rdsGroupsMissing: 'FM-DX: RDS group stream lost',
  rdsGroupInterrupted: 'FM-DX: RDS group interruption',
  blank: 'FM-DX: Blank / no modulation',
  stereoUnstable: 'FM-DX: Stereo indicator unstable',
  receiverLost: 'FM-DX: Receiver data lost',
  audioLost: 'FM-DX: Audio feed lost',
  recovery: 'FM-DX: Recovery'
});

// Without receiver data the message contains only the reason and the target.
function sendAlert(kind, freq, data, reason) {
  const lines = [reason];
  if (freq) lines.push(`Frequency: ${frequencyKey(freq)} MHz`);
  if (data) {
    lines.push(
      `Signal: ${formatSignal(data.sig)}`,
      `Signal threshold: ${config.signalThreshold.toFixed(1)} ${signalUnitLabel(config.signalUnit)}`,
      `Audio: ${Number.isFinite(currentAudio.dbfs) ? `${currentAudio.dbfs.toFixed(1)} dBFS` : 'n/a'}`,
      `Stereo indicator: ${isStereoOn(data) ? 'yes' : 'no'}`,
      formatRds(data)
    );
  }
  dispatchNotifications(ALERT_TITLES[kind] || 'FM-DX Watchdog', lines.filter(Boolean).join('\n'), kind, freq);
}

function channelLabel(channel) {
  const names = { pushover: 'Pushover', telegram: 'Telegram', zabbix: 'Zabbix' };
  return names[channel] || 'Notification channel';
}

function sendTestNotification(channel) {
  const title = 'FM-DX Watchdog test';
  const message = 'Test notification from FM Monitor.';
  return sendToChannel(channel, { title, message, kind: 'test', occurredAt: Date.now() });
}

function sendToChannel(channel, notification) {
  if (channel === 'pushover') return sendPushover(notification.title, notification.message);
  if (channel === 'telegram') return sendTelegram(notification.title, notification.message);
  if (channel === 'zabbix') return sendZabbix(notification);
  return Promise.reject(new Error('Unknown notification channel.'));
}

function retryableError(message) {
  return Object.assign(new Error(message), { retryable: true });
}

const notificationQueues = new Map();

function dispatchNotifications(title, message, kind, freq) {
  const channels = ['pushover', 'telegram', 'zabbix'].filter(channel => config[`${channel}Enabled`]);
  if (!channels.length) {
    logDebug(`Alert ${kind} was detected, but all notification channels are disabled.`);
    return;
  }
  const notification = { title, message, kind, freq, occurredAt: Date.now(), queuedAt: monotonicNow() };
  for (const channel of channels) enqueueNotification(channel, notification);
}

// One request at a time per channel keeps alerts and recoveries in order. The
// first entry is the one being delivered; only later entries may be replaced.
function enqueueNotification(channel, notification) {
  let queue = notificationQueues.get(channel);
  if (!queue) notificationQueues.set(channel, queue = []);
  // A repeated reminder replaces the waiting one unless a recovery lies between.
  const previous = queue.findLastIndex(item => item.freq === notification.freq && [notification.kind, 'recovery'].includes(item.kind));
  if (previous > 0 && queue[previous].kind === notification.kind && notification.kind !== 'recovery') queue.splice(previous, 1);
  if (queue.length >= MAX_QUEUED_NOTIFICATIONS) {
    // Recoveries close incidents, so give up the oldest waiting alert first.
    const oldestAlert = queue.findIndex((item, index) => index > 0 && item.kind !== 'recovery');
    const [dropped] = queue.splice(Math.max(1, oldestAlert), 1);
    logWarn(`[${PLUGIN_NAME}] ${channelLabel(channel)} queue is full; dropped an undelivered notification: ${dropped.kind}${dropped.freq ? ` ${frequencyKey(dropped.freq)} MHz` : ''}.`);
  }
  queue.push(notification);
  if (queue.length === 1) void drainNotifications(channel, queue);
}

async function drainNotifications(channel, queue) {
  while (queue.length && !runtime.stopped) {
    await deliverNotification(channel, queue[0]);
    queue.shift();
  }
}

async function deliverNotification(channel, notification) {
  const suffix = notification.freq ? ` ${frequencyKey(notification.freq)} MHz` : '';
  const label = `[${PLUGIN_NAME}] ${channelLabel(channel)} alert`;
  let delay = NOTIFICATION_RETRY_BASE_MS;
  while (!runtime.stopped && config[`${channel}Enabled`]) {
    const age = monotonicNow() - notification.queuedAt;
    // Say when the event happened, so a late alert is not read as a new one.
    const message = age > NOTIFICATION_DELAYED_AFTER_MS
      ? `Delayed notification, detected at ${new Date(notification.occurredAt).toISOString()}.\n${notification.message}`
      : notification.message;
    try {
      await sendToChannel(channel, { ...notification, message });
      if (!runtime.stopped) logInfo(`${label} sent: ${notification.kind}${suffix}.`);
      return;
    } catch (err) {
      if (runtime.stopped) return;
      const retry = err?.retryable === true && age + delay < NOTIFICATION_RETRY_LIFETIME_MS;
      logError(`${label} failed: ${safeErrorMessage(err)}${retry ? `. Retrying in ${delay / 1000} seconds.` : ''}`);
      if (!retry) return;
    }
    await new Promise(resolve => runtimeSetTimeout(resolve, delay));
    delay = Math.min(delay * 3, NOTIFICATION_RETRY_MAX_MS);
  }
}

function truncateText(value, maxChars) {
  const text = String(value ?? '');
  if (text.length <= maxChars) return text;
  return text.slice(0, Math.max(0, maxChars - 1)) + '…';
}

function postFormUrlEncoded({ hostname, path: requestPath, body, label, retryRateLimit = false }) {
  if (runtime.stopped) return Promise.reject(new Error('Pushover Watchdog runtime stopped.'));
  return new Promise((resolve, reject) => {
    let settled = false;
    let cleanup = null;
    let deadlineTimer = null;
    const finish = (error, value) => {
      if (settled) return;
      settled = true;
      runtimeClearTimer(deadlineTimer);
      deadlineTimer = null;
      if (cleanup) runtime.cleanups.delete(cleanup);
      if (error) reject(error);
      else resolve(value);
    };

    const req = https.request({
      method: 'POST',
      hostname,
      path: requestPath,
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        'Content-Length': Buffer.byteLength(body)
      },
      timeout: 10000
    }, (res) => {
      let response = '';
      let responseBytes = 0;
      res.on('data', chunk => {
        responseBytes += chunk.length || Buffer.byteLength(String(chunk));
        if (responseBytes > MAX_NOTIFICATION_RESPONSE_BYTES) {
          finish(new Error(`${label} response exceeded the safety limit.`));
          res.destroy();
          return;
        }
        response += chunk.toString();
      });
      res.on('end', () => {
        if (res.statusCode >= 200 && res.statusCode < 300) finish(null, response);
        // Providers know the request credentials and may reflect them in any
        // response field. Keep their bodies out of logs and browser diagnostics.
        // A 4xx answer rejects the request itself, so only server-side trouble or
        // a temporary rate limit is worth repeating.
        else if (res.statusCode >= 500 || (retryRateLimit && res.statusCode === 429)) finish(retryableError(`${label} HTTP ${res.statusCode}`));
        else finish(new Error(`${label} HTTP ${res.statusCode}`));
      });
      res.on('aborted', () => finish(retryableError(`${label} response was aborted before completion.`)));
      res.on('error', err => finish(retryableError(safeErrorMessage(err))));
    });
    req.on('timeout', () => req.destroy(new Error(`${label} request timeout`)));
    req.on('error', err => finish(retryableError(safeErrorMessage(err))));
    deadlineTimer = runtimeSetTimeout(() => {
      const error = retryableError(`${label} request exceeded the total time limit.`);
      finish(error);
      req.destroy(error);
    }, NOTIFICATION_TOTAL_TIMEOUT_MS);
    cleanup = runtimeAddCleanup(() => {
      const error = new Error('Pushover Watchdog runtime stopped.');
      finish(error);
      req.destroy(error);
    });
    req.write(body);
    req.end();
  });
}

function sendPushover(title, message) {
  if (!config.pushoverUserKey || !config.pushoverApiToken) {
    return Promise.reject(new Error('Pushover User Key or API Token is missing.'));
  }

  const payload = new URLSearchParams();
  payload.set('token', config.pushoverApiToken);
  payload.set('user', config.pushoverUserKey);
  payload.set('title', title);
  payload.set('message', truncateText(message, MAX_PUSHOVER_MESSAGE_CHARS));
  const priority = Math.max(-2, Math.min(2, Math.trunc(Number(config.pushoverPriority ?? 0))));
  payload.set('priority', String(priority));
  if (priority === 2) {
    const retry = Math.min(MAX_PUSHOVER_EMERGENCY_SECONDS, Math.max(30, Math.trunc(Number(config.pushoverRetrySeconds || 60))));
    const expire = Math.min(MAX_PUSHOVER_EMERGENCY_SECONDS, Math.max(retry, Math.trunc(Number(config.pushoverExpireSeconds || 1800))));
    payload.set('retry', String(retry));
    payload.set('expire', String(expire));
  }
  if (config.pushoverDevice) payload.set('device', config.pushoverDevice);
  if (config.pushoverSound) payload.set('sound', config.pushoverSound);

  return postFormUrlEncoded({
    hostname: 'api.pushover.net',
    path: '/1/messages.json',
    body: payload.toString(),
    label: 'Pushover'
  });
}

function sendTelegram(title, message) {
  if (!config.telegramBotToken || !config.telegramChatId) {
    return Promise.reject(new Error('Telegram Bot Token or Chat ID is missing.'));
  }
  if (!/^[0-9]+:[A-Za-z0-9_-]+$/.test(config.telegramBotToken)) {
    return Promise.reject(new Error('Telegram Bot Token format is invalid.'));
  }

  const payload = new URLSearchParams();
  payload.set('chat_id', config.telegramChatId);
  payload.set('text', truncateText(`${title}\n\n${message}`, MAX_TELEGRAM_MESSAGE_CHARS));
  payload.set('link_preview_options', JSON.stringify({ is_disabled: true }));
  if (config.telegramThreadId) payload.set('message_thread_id', config.telegramThreadId);

  return postFormUrlEncoded({
    hostname: 'api.telegram.org',
    path: `/bot${config.telegramBotToken}/sendMessage`,
    body: payload.toString(),
    label: 'Telegram',
    retryRateLimit: true
  });
}

function sendZabbix({ title, message, kind, freq, occurredAt }) {
  if (runtime.stopped) return Promise.reject(new Error('Pushover Watchdog runtime stopped.'));
  return new Promise((resolve, reject) => {
    if (!config.zabbixServer || !config.zabbixHost || !config.zabbixKey) {
      reject(new Error('Zabbix server, host name or trapper key is missing.'));
      return;
    }

    const event = {
      title,
      message,
      kind,
      frequency: freq ? frequencyKey(freq) : '',
      timestamp: new Date(occurredAt).toISOString()
    };
    const requestPayload = Buffer.from(JSON.stringify({
      request: 'sender data',
      data: [{
        host: config.zabbixHost,
        key: config.zabbixKey,
        value: JSON.stringify(event),
        clock: Math.floor(occurredAt / 1000)
      }]
    }), 'utf8');
    const header = Buffer.alloc(13);
    header.write('ZBXD\x01', 0, 'latin1');
    header.writeBigUInt64LE(BigInt(requestPayload.length), 5);
    const socket = net.createConnection({ host: config.zabbixServer, port: config.zabbixPort });
    let response = Buffer.alloc(0);
    let settled = false;
    let cleanup = null;
    let deadlineTimer = null;

    const finish = (error, value) => {
      if (settled) return;
      settled = true;
      runtimeClearTimer(deadlineTimer);
      deadlineTimer = null;
      if (cleanup) runtime.cleanups.delete(cleanup);
      try { socket.destroy(); } catch (_) {}
      if (error) reject(error); else resolve(value);
    };

    const parseResponseIfComplete = () => {
      if (response.length < 13 || response.subarray(0, 5).toString('latin1') !== 'ZBXD\x01') return false;
      const expectedLength = Number(response.readBigUInt64LE(5));
      if (!Number.isSafeInteger(expectedLength) || expectedLength < 0 || expectedLength > MAX_NOTIFICATION_RESPONSE_BYTES) {
        finish(new Error('Invalid or oversized Zabbix response.'));
        return true;
      }
      if (response.length < 13 + expectedLength) return false;
      try {
        const body = response.subarray(13, 13 + expectedLength).toString('utf8');
        const parsed = body ? JSON.parse(body) : {};
        const failed = typeof parsed.info === 'string'
          ? Number((parsed.info.match(/failed:\s*(\d+)/i) || [])[1] || 0)
          : 0;
        if (parsed.response !== 'success' || failed > 0) {
          finish(new Error(`Zabbix rejected data: ${truncateText(parsed.info || body, 512)}`));
        } else {
          finish(null, parsed);
        }
      } catch (err) {
        finish(new Error(`Invalid Zabbix response: ${err.message}`));
      }
      return true;
    };

    socket.setTimeout(10000);
    socket.on('connect', () => socket.write(Buffer.concat([header, requestPayload])));
    socket.on('data', chunk => {
      if (response.length + chunk.length > MAX_NOTIFICATION_RESPONSE_BYTES + 13) {
        finish(new Error('Oversized Zabbix response.'));
        return;
      }
      response = Buffer.concat([response, chunk]);
      parseResponseIfComplete();
    });
    socket.on('end', () => {
      if (!settled && !parseResponseIfComplete()) {
        finish(retryableError('Incomplete Zabbix response.'));
      }
    });
    socket.on('timeout', () => finish(retryableError('Zabbix connection timeout')));
    socket.on('error', err => finish(retryableError(safeErrorMessage(err))));
    socket.on('close', () => {
      if (!settled) finish(retryableError('Zabbix connection closed before a complete response.'));
    });
    deadlineTimer = runtimeSetTimeout(
      () => finish(retryableError('Zabbix request exceeded the total time limit.')),
      NOTIFICATION_TOTAL_TIMEOUT_MS
    );
    cleanup = runtimeAddCleanup(() => finish(new Error('Pushover Watchdog runtime stopped.')));
  });
}

loadRadioTextLog();
loadRadioTextSequenceState();
startConfigHotReload();
textFeed.connect();
rdsGroupFeed.connect();
registerPluginWebSocketAuthHandlers();
runtimeSetInterval(tick, 1000);
runtimeSetInterval(() => pruneRadioTextLog(Date.now(), false), RT_LOG_CLEANUP_INTERVAL_MS);

logInfo(`[${PLUGIN_NAME}] Loaded. Config: ${CONFIG_PATH}`);
