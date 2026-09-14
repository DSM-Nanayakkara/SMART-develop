/*
 * Mobile client configuration.
 *
 * PROTOTYPE NOTE: the API key is bundled into the app. Anyone with the APK can
 * pull it out with `unzip` and a text editor, which means anyone with the APK
 * can read your door's camera captures and clear its alarm. That is acceptable
 * while this runs on a bench on a private WiFi and nowhere else - see
 * ../../docs/SECURITY.md for what has to change before it guards a real door.
 */

// The machine running project/server, as seen from the phone.
//
// It must be the LAN IP, not localhost: the phone is a different device.
// `npm start` in the server prints the addresses to choose from. The phone and
// the server have to be on the same WiFi.
export const API_BASE_URL = 'https://smart-develop-production.up.railway.app';

// Must match APP_API_KEY in project/server/src/config.js
export const API_KEY = 'dev-mobile-key-3b77e0d5';

/*
 * How often to ask the server what is going on.
 *
 * 4 s is a compromise: fast enough that an alert feels immediate, slow enough
 * that it does not flatten the phone's battery. This only runs while the app
 * is in the foreground - see the note on background delivery in
 * ../../docs/MOBILE-APP.md.
 */
export const POLL_INTERVAL_MS = 4000;

// A detail screen waiting on the camera re-checks this often until the image
// lands (the capture and upload take a second or two after the event).
export const IMAGE_RETRY_INTERVAL_MS = 2500;

// Give up waiting for a capture after this long and show "no image".
export const IMAGE_WAIT_TIMEOUT_MS = 30000;

// Network timeout for a single request. Short, because a poll that has not
// come back before the next one is due is useless.
export const REQUEST_TIMEOUT_MS = 6000;
