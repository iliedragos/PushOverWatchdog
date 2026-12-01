'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const {
  normalizeInterruptionEventsPerMinute, registerInterruptionEvent,
  advanceRdsGroupInterruptionState, resetRdsGroupInterruptionState
} = require('../plugin/PushoverWatchdog/rds-group-monitor.js');

test('interruption threshold input remains finite and bounded', () => {
  assert.equal(normalizeInterruptionEventsPerMinute(-100), 1);
  assert.equal(normalizeInterruptionEventsPerMinute(10000), 600);
  assert.equal(normalizeInterruptionEventsPerMinute(NaN), 1);
  assert.equal(normalizeInterruptionEventsPerMinute('12.7'), 12);
});
test('unreadable group streak only counts after arming and emits once per streak', () => {
  const state = {rdsGroupArmed: false, rdsGroupUnreadableStreak: 0};
  const unreadable = {usable: false};
  const readable = {usable: true};
  assert.equal(advanceRdsGroupInterruptionState(state, Array(10).fill(unreadable)).thresholdReached, false);
  assert.equal(state.rdsGroupUnreadableStreak, 0);
  state.rdsGroupArmed = true;
  assert.equal(advanceRdsGroupInterruptionState(state, Array(3).fill(unreadable)).thresholdReached, false);
  assert.equal(advanceRdsGroupInterruptionState(state, [unreadable]).thresholdReached, true);
  assert.equal(advanceRdsGroupInterruptionState(state, [unreadable]).thresholdReached, false);
  assert.equal(advanceRdsGroupInterruptionState(state, [readable, ...Array(4).fill(unreadable)]).thresholdReached, true);
  resetRdsGroupInterruptionState(state);
  assert.equal(state.rdsGroupUnreadableStreak, 0);
  assert.deepEqual(state.rdsGroupInterruptionEventTimes, []);
});
test('rolling interruption window removes stale/future/invalid events and caps memory', () => {
  const result = registerInterruptionEvent([0, 39999, 40000, 99999, 100001, NaN, -1], 100000, 3);
  assert.deepEqual(result.timestamps, [40000, 99999, 100000]);
  assert.equal(result.thresholdReached, true);
  assert.equal(registerInterruptionEvent(Array(2000).fill(100000), 100000, 600).count, 1024);
  assert.deepEqual(registerInterruptionEvent([1], Infinity, 1), {timestamps: [], count: 0, thresholdReached: false});
});
