# Mobile client

Expo (React Native) app. Shows the door's state, raises a notification when somebody fails to get
in, displays the photo, and clears the alert.

```bash
npm install
npm start          # scan the QR code with Expo Go
```

**Before the first run**, set the server address in [`src/config.js`](src/config.js):

```js
export const API_BASE_URL = 'http://192.168.1.50:3000';   // the LAN IP, never localhost
```

`npm start` in the server directory prints the addresses to choose from. The phone must be on the
same WiFi.

## Test it without hardware

```bash
cd ../server && npm run simulate
```

Press ENTER to fire a failed attempt; the notification should reach the phone within a few
seconds. Three presses trigger the lockout, and **Reset alert** clears it.

## Layout

```
App.js                        wiring: monitor hook -> screens, notification taps
app.json                      Expo config
src/
├── config.js                 server address, API key, intervals   <- edit this
├── theme.js                  palette, state wording, relative time
├── lib/
│   ├── api.js                fetch wrapper with the key, timeouts, typed errors
│   ├── notifications.js      permission, Android channel, raising and tapping
│   └── useSecurityMonitor.js the polling loop and new-event detection
└── screens/
    ├── HomeScreen.js         lock state, alert banner, event history
    └── EventDetailScreen.js  the photo, the details, the reset button
```

## Two things to know

**Notifications are local, not push.** The app raises them itself when its 4-second poll finds a
new event, so they only arrive while the app is in the foreground. Making them real push
notifications is a well-understood next step, written up in
[../docs/MOBILE-APP.md](../docs/MOBILE-APP.md#making-it-real-push-notifications).

**The photo arrives a second or two after the alert**, because the camera has to wake, capture and
upload. The detail screen shows a spinner and retries until it lands, then gives up after 30 s and
says so.

Full write-up, including troubleshooting: [../docs/MOBILE-APP.md](../docs/MOBILE-APP.md).
