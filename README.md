# PushoverWatchdog FM-DX

**PushoverWatchdog FM-DX** is a plugin for **FM-DX Webserver** that monitors a selected FM frequency and sends alerts through **Pushover**, **Telegram** & **Zabbix** when reception, modulation, RDS or stereo indicator problems are detected.

Created by **Dragos Ilie, initially for monitoring FM frequency of Play Radio in Constanța**.

The plugin is designed for FM monitoring setups using TEF / Headless TEF receivers and FM-DX Webserver.

---

## Features

- Signal below threshold / white noise detection
- Blank audio / no modulation detection
- Missing valid RDS detection
- Sudden RDS group-stream loss detection (optional)
- Short RDS group decoding-interruption detection (`--` gaps after 4 consecutive unreadable groups), with a configurable interruption-events-per-minute trigger
- Stereo indicator instability detection
- Receiver data and audio feed loss detection, so the monitor does not go blind unnoticed
- Recovery notifications
- Pushover, Telegram & Zabbix alert integration
- Emergency priority support for Pushover notifications
- Configurable monitored frequency or frequency list
- Configurable force-retune interval
- Hot-reload configuration support
- Login-protected configuration panel
- RadioText log with rolling retention: the most recent 7 days only

---

## Requirements

To use this plugin, you need:

- A compatible **FM-DX Webserver** installation
- A working **TEF / Headless TEF** receiver
- Internet access for notifications

---

## Installation

Copy the plugin files into your FM-DX Webserver installation:

```text
plugins/PushoverWatchdog.js
plugins/PushoverWatchdog/
```

Enable the plugin in FM-DX Webserver settings:

```text
PushoverWatchdog/pushover-watchdog.js
```

Restart FM-DX Webserver after installing or replacing the plugin files.

After restart, log in to the web interface and open:

```text
FM Monitor
```

Use this panel to configure your notifications and monitoring settings.

---

## Configuration File

The plugin creates and reads this configuration file:

```text
plugins_configs/PushoverWatchdog.json
```

---

## Documentation

Additional setup guides are available in the project Wiki:

* [Notification integrations: Pushover, Telegram and Zabbix](https://github.com/iliedragos/PushOverWatchdog/wiki/How-to-create-notifications-for-Pushover,-Telegram-&-Zabbix)

---

## How It Works

The plugin periodically checks the currently tuned frequency and evaluates:

- Signal level
- Audio level
- RDS status
- PI / PS values
- Stereo indicator status

The main check interval is controlled by:

```json
"checkIntervalSeconds": 2
```

This means the plugin checks the receiver every 2 seconds.

The plugin does not need to poll the server every few milliseconds. Stereo instability is detected by analyzing stereo indicator changes over a longer time window.

---

## Frequency Monitoring

The monitored frequency or frequencies are configured using:

```json
"frequencies": [91.6]
```

With one frequency configured, the plugin monitors that frequency.

With multiple frequencies configured, the plugin can rotate between them.

Example:

```json
"frequencies": [91.6, 95.5, 101.1]
```

The time spent on each frequency is controlled by:

```json
"dwellSeconds": 30
```

---

## Force Retune

If the receiver is manually tuned away from the monitored frequency, the plugin can automatically tune it back after a configured delay.

Example:

```json
"forceRetuneSeconds": 300
```

This means the plugin waits 300 seconds before forcing the receiver back to the monitored frequency.

To disable force-retune:

```json
"forceRetuneSeconds": 0
```

With one configured frequency, `forceRetuneSeconds` acts as a grace period after the tuner is observed on another frequency.

---

## Important Monitoring Note

With a single TEF / Headless TEF receiver, the plugin cannot monitor another frequency in the background while the receiver is tuned elsewhere.

The receiver must be tuned to the monitored frequency for signal, audio, RDS and stereo checks to be accurate.

If `forceRetuneSeconds` is enabled, the plugin can bring the tuner back to the configured monitoring frequency after the selected delay.

---

## Alert Types

### Signal Below Threshold / White Noise

Triggered when the reported signal level stays below the configured threshold for the selected duration.

Example:

```json
{
  "signalUnit": "dbuv",
  "signalThreshold": 30,
  "noCarrierSeconds": 20
}
```

This alert is useful because TEF receivers may still report a visible signal value even when the received audio is mostly white noise.

The threshold should be configured according to the normal signal level of the monitored station, not as an absolute “zero RF” value.

---

### Blank Audio / No Modulation

Triggered when the carrier is present but the audio level stays below the configured dBFS threshold.

Example:

```json
{
  "blankSeconds": 30,
  "audioSilenceThresholdDbfs": -45,
  "requireCarrierForBlank": true
}
```

Recommended starting value:

```json
"audioSilenceThresholdDbfs": -45
```

If false alerts occur during quiet audio passages, use a lower value such as:

```json
"audioSilenceThresholdDbfs": -50
```

---

### Missing Valid RDS

Triggered when the signal is present but no valid RDS identification is decoded.

The plugin treats `RDS lock` as diagnostic information only.

Valid RDS is considered present when at least one of these is valid:

- PI
- PS

Example:

```json
{
  "rdsMissingSeconds": 30,
  "requireCarrierForRds": true
}
```

This means the plugin sends an alert if no valid PI or PS is detected for 30 seconds while the signal is above the configured threshold.

FM-DX Webserver keeps showing the last PI and PS after RDS disappears unless **RDS Timeout** is set in its own settings (the default is `0`, never clear). Set that timeout to a few seconds, or enable RDS group stream monitoring below; otherwise a complete RDS loss on an unchanged frequency cannot be seen by this check.

---

### RDS Group Stream Loss

This optional monitor watches the raw RDS group stream exposed by FM-DX Webserver’s local `/rds` WebSocket. It is designed for the case where PI/PS may remain visible for a while, but useful RDS groups have abruptly stopped arriving or decoding.

The monitor is deliberately conservative: it first waits for three usable groups on the currently monitored frequency, then alerts only when no further usable group arrives for the configured period. A usable group must contain a valid **block B**, because that block identifies the RDS group type/version such as `0A`, `2A` or `15A`.

If the receiver is temporarily tuned away from the configured watchdog frequency, RDS group monitoring is suspended and no groups from the temporary station are counted. When the receiver returns to the target frequency, the group monitor waits for a fresh baseline before it can alert again.

```json
{
  "rdsGroupMonitoringEnabled": true,
  "rdsGroupMissingSeconds": 10,
  "rdsGroupInterruptionEventsPerMinute": 1,
  "rdsGroupRequireCarrier": true
}
```

The default of 10 seconds is intended to catch a real interruption without reacting to a short decode glitch. The plugin does not treat a broken local `/rds` WebSocket as a transmitter fault: when that source is unavailable, group-loss alerting is paused until the connection returns and a new baseline is observed.

The same monitor also detects **short decoding interruptions** that are visible in RDS Expert as consecutive `--` group entries. The base event remains deliberately strict: after the normal three-group baseline is armed, **4 consecutive raw RDS frames whose block B is unreadable (`----`)** create one interruption event. One to three isolated unreadable frames are ignored, and a usable group resets the four-frame streak.

`rdsGroupInterruptionEventsPerMinute` controls how many **distinct** base interruption events must occur inside a rolling 60-second window before the plugin sends an **RDS group interruption** alert. The default is `1`, which preserves the v1.0.4 behaviour. For example, a value of `3` means the watchdog must observe three separate four-frame interruptions within 60 seconds. A continuous run of 12 unreadable frames is still only one interruption event because a usable group must appear before another event can begin. Values are normalized by the server to an integer between 1 and 600.

This short-interruption check follows the same target-frequency safeguards as the long-duration monitor: it is ignored while the receiver is temporarily tuned away from the configured watchdog frequency, during the target-settle period, when the local `/rds` source is unavailable, and—when enabled—while the RF signal is below the configured carrier threshold. The rolling interruption history is cleared whenever those safeguards suspend/reset RDS group tracking, preventing stale events from being reused after monitoring resumes.

---

### Stereo Indicator Instability

Triggered when the stereo indicator becomes unstable inside a configured time window.

Example:

```json
{
  "stereoMonitorEnabled": true,
  "stereoWindowSeconds": 60,
  "stereoMinDrops": 3,
  "stereoMinOffSamples": 2,
  "stereoRequireCarrier": true,
  "stereoRequireAudio": true,
  "stereoRequireRdsValid": false,
  "stereoRecoverySeconds": 30
}
```

This does not query the server every few milliseconds.

It uses the normal check interval and analyzes stereo stability over a longer window.

Example alert condition:

```text
Stereo indicator dropped 3 times in the last 60 seconds.
```

---

### Stereo instability alerts during manual testing

The plugin monitors the stereo indicator reported by FM-DX Webserver. If manual changes cause repeated stereo on/off transitions, an alert may be triggered.

---

### "Rejected unauthenticated plugin action" in the log

FM-DX Webserver ends all logins when it restarts. A page that was left open as administrator is then rejected until someone logs in again. Monitoring and notifications are not affected. The entry appears at most once every 10 minutes.

---

### Receiver Data / Audio Feed Loss

Triggered when the monitor itself stops receiving input, for example after a tuner cable, xdrd or audio capture failure. Without this alert the last good values would look like a healthy station.

```json
"inputLossSeconds": 60
```

The minimum is 10 seconds. Set it to `0` to disable the alert. Audio loss is reported only if audio was received since FM-DX Webserver started. Receiver loss is not reported when FM-DX Webserver is configured to shut the tuner down automatically while nobody is listening.

While receiver data is missing, or while the receiver is tuned elsewhere, the other checks are paused: that time counts neither toward a fault nor toward a recovery. Rotation between configured frequencies is different: a fault that is still present at the next visit counts from when it was first seen, so that short visits can still detect it.

---

## Recovery Notifications

If enabled, the plugin sends a notification when a previously detected issue returns to normal.

```json
"sendRecoveryNotifications": true
```

Recovery is confirmed only after the condition remains normal for the configured recovery period:

```json
"recoverySeconds": 10
```

Each fault recovers independently, so a problem that persists does not hide the recovery of another one. Faults that recover together are reported in one message. Every alert is followed by its own recovery message, unless the check or the frequency is removed from the configuration while the fault is open; `alertCooldownMinutes` limits only the reminders for a fault that is still active.

---

## Notification Delivery

If a notification service cannot be reached or reports a server error, the plugin retries for up to one hour, first after 5 seconds and then at most every 5 minutes. Order is preserved per channel, and a late message states when the event was detected. If a service accepts a message but its answer is lost, that message can arrive twice. Requests that the service rejects, for example because of a wrong key, are not repeated.

---

## Configuration Hot Reload

The plugin supports hot-reloading of its configuration file.

Changes made to the configuration file are applied automatically without restarting FM-DX Webserver.

If the file contains a JSON error, it is left unchanged and the problem is written to the FM-DX Webserver log. When this happens at startup, monitoring stays disabled. Correct the file and it is loaded automatically; saving from the panel is refused until then.

A restart is only required after replacing or updating the plugin files.

---

## RadioText logging

Pushover Watchdog can keep a rolling RadioText history directly inside the FM-DX Webserver admin interface. When enabled, the plugin stores only stable, fully received RadioText messages, avoiding partial RDS text while it is still loading.

The log is available from a dedicated **RadioText log** button in the admin panel and keeps the most recent 7 days of entries. Older entries are removed automatically, so the log remains lightweight while still providing a useful recent history.

RadioText A/B sequences are tracked separately, which prevents repetitive entries when the same promo text or song title is broadcast repeatedly. A new log entry is created only when a stable RadioText sequence actually changes.

---

## Security Notes

The configuration panel and RadioText history are available only to administrator-authenticated FM-DX sessions.
Notification credentials remain server-side in `plugins_configs/PushoverWatchdog.json` and are not returned through the shared plugin WebSocket.

FM-DX Webserver itself rebroadcasts every message that a browser sends on the plugin WebSocket to all connected plugin clients. When an administrator presses **Save settings**, the submitted values (such as thresholds, Telegram chat ID and Zabbix server, but never keys or tokens) are therefore visible to those clients. See `SECURITY.md`.

Unauthenticated/non-admin users cannot:

- Open the FM Monitor configuration panel
- Request the plugin configuration or RadioText history
- Receive Pushover/Telegram credentials through the plugin UI
- Save configuration changes
- Send test notifications


---

## Example Notifications from Pushover

<img width="540" height="441" alt="white noise" src="https://github.com/user-attachments/assets/0ae1af83-c189-4e5b-be82-b8dc0f44371f" />
<img width="540" height="1141" alt="stereo" src="https://github.com/user-attachments/assets/3d75cc36-540b-4f30-b602-68eedd508117" />
<img width="540" height="1467" alt="RDS+modulation" src="https://github.com/user-attachments/assets/2f203784-fd71-4891-9496-57fedfd3978e" />
<img width="540" height="395" alt="blank" src="https://github.com/user-attachments/assets/eb6382f6-1bae-46da-b80e-144a86d674f7" />

---
