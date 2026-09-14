# Mobile client

Expo (React Native), SDK 57. Two screens, no navigation library, one polling loop.

---

## Why Expo rather than bare React Native

The deciding factor is that Expo Go runs the app on a real phone from a QR code, with no Android
Studio, no Xcode and no Mac. For a project whose whole point is to be tested next to a physical
door, that is the difference between testing it and not.

It also brings `expo-notifications`, which handles the Android notification channel, the runtime
permission prompt and the cold-start notification response — about 200 lines of platform-specific
plumbing that is easy to get subtly wrong.

The cost, which is real: **Expo Go cannot receive remote push notifications** (that needs a
development build), and adding a native module means rebuilding rather than reloading. Neither
bites until push notifications are added, at which point `npx expo run:android` produces a
development build and everything keeps working.

---

## Structure

```
mobile-client/
├── App.js                        wiring: monitor hook -> screens, notification taps
├── app.json                      Expo config (cleartext HTTP, dark theme, notification colour)
└── src/
    ├── config.js                 server address, API key, intervals   <- edit this
    ├── theme.js                  palette, state->wording tables, relative time
    ├── lib/
    │   ├── api.js                fetch wrapper: key header, timeouts, typed errors
    │   ├── notifications.js      permission, Android channel, raising and tapping
    │   └── useSecurityMonitor.js the polling loop and new-event detection
    └── screens/
        ├── HomeScreen.js         lock state, alert banner, event history
        └── EventDetailScreen.js  the photo, the details, the reset button
```

Nearly all the behaviour is in `useSecurityMonitor`. The screens are presentational — they take
props and render them, which is what makes them easy to change.

---

## The polling loop

`useSecurityMonitor` fetches `/api/status` and `/api/events` every 4 seconds while the app is in
the foreground, and stops when it is backgrounded (`AppState`), because the timers get throttled
there anyway and draining the battery in exchange for nothing is a poor trade.

**Deciding what is new.** The hook keeps the timestamp of the newest event it has already
notified about. On the first successful poll that timestamp is *seeded* from the current newest
event rather than starting at zero — otherwise opening the app would replay a notification for
every event in the history.

The honest consequence: **events that happened while the app was closed appear in the list but do
not buzz.** A local notification could not have fired then regardless, so this is a limitation of
the approach rather than of the implementation. See below.

If several events arrive between polls (three failed attempts in a row), only the newest two get
notifications. Three stacked banners saying nearly the same thing is worse than one.

---

## Notifications: what actually happens

These are **local notifications** — the app raises them itself when its own poll finds something
new. They are not push messages, and nothing arrives from a server.

| Situation | Notification? |
|---|---|
| App open in the foreground | ✅ Yes, within ~4 s |
| App just backgrounded | ⚠️ Usually, for a while — the OS decides, and it will not be long |
| App backgrounded for a while | ❌ No. JS timers are suspended. |
| App swiped away, or phone rebooted | ❌ No |

So the current app is a *monitor*, not an *alerting system*. That is fine for a demonstration and
not fine for a door you care about.

### Making it real: push notifications

The work is mostly on the server, and it is not large.

1. **Development build instead of Expo Go** — `npx expo run:android` — because Expo Go cannot
   register for push.
2. **Register the device.** On launch, `Notifications.getExpoPushTokenAsync()` and POST the token
   to a new `/api/devices/push-token` endpoint, stored against the user account (which means
   Layer 3 of [SECURITY.md](SECURITY.md) should come first — otherwise the server is storing push
   tokens against nobody).
3. **Send from the server.** In the `POST /api/device/events` handler, after storing the event,
   POST to `https://exp.host/--/api/v2/push/send`:

   ```js
   await fetch('https://exp.host/--/api/v2/push/send', {
     method: 'POST',
     headers: { 'content-type': 'application/json' },
     body: JSON.stringify({
       to: pushToken,
       title: 'Security alert at your door',
       body: `${event.reason}. Tap to see who it was.`,
       data: { eventId: event.id },
       priority: 'high',
       channelId: 'security-alerts',
     }),
   });
   ```

   The app's existing tap handler already reads `data.eventId`, so the detail screen needs no
   changes at all.
4. **Keep the polling loop** — it stops being the delivery mechanism and becomes the screen
   refresh, which is what it should have been all along.

Expo's push service relays through FCM and APNs. Going direct to FCM avoids the third party and
costs an FCM service account plus more setup; for this project Expo's relay is the right size.

### The other half of the problem

Push notifications fix "the app was closed". They do not fix **the server being down or the
network being out** — nobody is alerted if nothing is running to alert them. A watchdog that
notices the controller's heartbeat has stopped (`lastSeenAt` is already recorded, nothing acts on
it) closes that gap, and belongs on the server.

---

## The photo arrives after the alert

The event is created the instant the PIN is rejected. The capture takes another 1–3 seconds —
camera wake, warm-up frames, upload. Opening the notification immediately therefore usually means
the image does not exist yet.

`EventDetailScreen` handles this rather than showing a broken image:

- the event carries `imagePending: true` until the upload lands,
- the screen shows a spinner and *"The camera is capturing and uploading…"*,
- it re-fetches the event every 2.5 s (`IMAGE_RETRY_INTERVAL_MS`),
- after 30 s (`IMAGE_WAIT_TIMEOUT_MS`) it gives up and says no photo was captured,
- and if the download itself fails it says that instead, distinctly.

The image is fetched with the API key in a request header rather than the URL, so it stays out of
the server's access log.

---

## Reset, and why the button waits

Tapping **Reset alert** clears the alert on the server. It does not reach the door unit directly —
nothing can (see [ARCHITECTURE.md](ARCHITECTURE.md#4-why-the-controller-pulls-instead-of-being-pushed-to)).
The server raises `resetRequested`, the controller collects it on its next poll — every 2 s while
alarming — silences the buzzer and acknowledges.

So between the tap and the buzzer stopping, the app shows:

> *Waiting for the door unit to confirm it has silenced the buzzer…*

which disappears when `security.resetRequested` goes back to false. If the controller is offline,
the message stays up, which is the truth: the alert is cleared in the app and there is still a
noise in the hallway.

---

## Configuration

Everything you need to change is in `src/config.js`:

```js
export const API_BASE_URL = 'http://192.168.1.50:3000';   // the LAN IP, never localhost
export const API_KEY = 'dev-mobile-key-3b77e0d5';         // matches APP_API_KEY on the server
export const POLL_INTERVAL_MS = 4000;
```

`app.json` carries two things that exist purely because the prototype speaks plain HTTP, and
should be removed once the server has TLS:

- `android.usesCleartextTraffic: true` — Android 9+ blocks cleartext by default
- `ios.infoPlist.NSAppTransportSecurity` — the iOS equivalent, plus
  `NSLocalNetworkUsageDescription`, which iOS 14+ requires before an app may talk to LAN addresses

---

## Running it

```bash
cd mobile-client
npm install
npm start          # then scan the QR code with Expo Go
```

The phone and the server must be on the same WiFi. If the app shows *"Cannot reach the server"*,
check in this order:

1. Open `http://<server-ip>:3000/health` in the phone's browser. If that fails it is the network,
   not the app.
2. Windows Firewall — the first `npm start` usually raises a prompt, and "Cancel" is the default
   muscle memory. Allow Node on private networks.
3. `API_BASE_URL` is the LAN IP, not `localhost` (which on a phone means the phone).
4. AP client isolation, common on guest networks, blocks device-to-device traffic entirely.

To check the app end to end without any hardware, run `npm run simulate` in the server directory
and press ENTER.
