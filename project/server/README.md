# Server

Fastify API. Stores security events and camera captures, holds the alert state, and relays the
phone's reset request to the door controller.

```bash
npm install
npm start          # listens on 0.0.0.0:3000 and prints its LAN addresses
npm run dev        # same, with --watch
npm run smoke      # 30 assertions across every route
npm run simulate   # pretend to be the hardware (see below)
```

Node 20+. One dependency: `fastify`.

## Layout

```
server/
├── src/
│   ├── server.js          startup, JPEG body parser, error handling
│   ├── config.js          keys, paths, limits  <- edit this
│   ├── lib/
│   │   ├── db.js          JSON store: atomic writes, serialised mutations, pruning
│   │   └── auth.js        two-role API key checking
│   └── routes/
│       ├── device.js      /api/device/*  (ESP32 boards)
│       └── app.js         /api/*         (mobile client)
├── scripts/
│   ├── smoke-test.js      end-to-end API check
│   └── simulate-device.js fake door controller for testing without hardware
└── database/              db.json + images/  (gitignored)
```

Full endpoint reference with `curl` examples: [../docs/API.md](../docs/API.md).

## Configuration

Defaults are in [`src/config.js`](src/config.js); every one can be overridden by an environment
variable of the same name.

| | Default | |
|---|---|---|
| `PORT` | 3000 | |
| `HOST` | 0.0.0.0 | Must not be 127.0.0.1, or the phone and boards cannot reach it |
| `DEVICE_API_KEY` | `dev-device-key-8f42c1a9` | Also in both `config.h` files |
| `APP_API_KEY` | `dev-mobile-key-3b77e0d5` | Also in `mobile-client/src/config.js` |
| `DATABASE_DIR` | `./database` | |
| `MAX_IMAGE_BYTES` | 2 MB | |
| `MAX_EVENTS` | 200 | Older events are pruned with their images |
| `LOG_LEVEL` | info | `debug` shows every request |

## Testing without hardware

```bash
npm start              # terminal 1
npm run simulate       # terminal 2
```

The simulator heartbeats like the controller, fires a failed attempt with a photo each time you
press ENTER, and acknowledges resets that come from the phone — so the whole notification →
photo → reset loop works before any board is flashed.

```bash
npm run simulate -- --once                # one event, then exit
npm run simulate -- --image face.jpg      # use a real photo instead of the placeholder
BASE_URL=http://192.168.1.50:3000 npm run simulate
```

## Notes

**The JSON store** keeps the whole document in memory and rewrites it after every mutation.
Mutations are serialised through one promise chain, writes are write-to-temp-then-rename, and a
corrupt file on startup is moved aside rather than overwritten. It is the right size for a bench
prototype and the wrong shape for anything bigger — [../docs/NEXT-STEPS.md](../docs/NEXT-STEPS.md)
covers the move to SQLite.

**Image uploads are raw JPEG bodies**, not multipart, because building a multipart envelope on an
ESP32 means holding the frame plus the envelope in RAM. `server.js` registers a content-type
parser for `image/jpeg` and `application/octet-stream`.

**Windows and OneDrive:** the atomic rename intermittently fails with `EPERM` when the sync client
or Defender has the file open. The flush retries with a backoff and falls back to an in-place
write. This showed up on the first test run — it is not theoretical.

**Firewall:** the first `npm start` raises a Windows Firewall prompt. Allow Node on *private*
networks, or nothing on the LAN can reach the server.
