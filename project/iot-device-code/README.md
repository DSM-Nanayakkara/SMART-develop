# Firmware

Two sketches, two boards.

```
iot-device-code/
├── esp32-main-controller/     ESP32-S3 UNO — the door
│   ├── esp32-main-controller.ino
│   └── config.h               <- edit this
└── esp32-cam-module/          ESP32-CAM — the camera
    ├── esp32-cam-module.ino
    └── config.h               <- edit this
```

Open the `.ino` in the Arduino IDE; `config.h` appears as a second tab. Everything you need to
change is in `config.h` — neither sketch needs editing for a normal setup.

---

## What changed from the original sketches

The access-control logic in [`resources/esp32_code.md`](../../resources/esp32_code.md) is intact.
The differences:

| | |
|---|---|
| **WiFi + heartbeat** | Reports state every 15 s so the app can show the door unit as online. |
| **Event reporting** | Every failed attempt is POSTed before the buzzer starts, so the notification lands as the alarm begins rather than after it. |
| **Camera trigger** | Hands the server's event id to the ESP32-CAM, which uploads the photo itself. |
| **The alarm returns** | `alarm()` used to be `while (true)` — three wrong attempts meant a power cycle. It now polls the server every 2 s and stops when the phone clears the alert, then acknowledges. |
| **Forced-door detection** | The door opening while locked is reported as `door-forced` and photographed. Disable with `ENABLE_FORCED_DOOR_EVENT 0` if your reed switch is noisy. |
| **Relay option** | `USE_SERVO_ACTUATOR 0` switches from the servo to an active-LOW relay for a 12 V solenoid, as in the block diagram. |

**The door still works with the network down.** Every network call is best-effort: WiFi failing
at boot leaves the lock fully functional, an unreachable server means the attempt is not reported,
and an unreachable camera means an event with no photo. The only degraded behaviour is that a
lockout then needs a power cycle instead of a phone, which is exactly how the original behaved.

The camera sketch replaces the Telegram example in
[`resources/camera-module-example-code.md`](../../resources/camera-module-example-code.md). The
camera handling is the same — including the frame-buffer fix — but it uploads to our server
instead of a chat, and it is told *which event* it is photographing.

---

## Libraries

Arduino IDE → **Tools → Manage Libraries**:

| Library | Used by |
|---|---|
| MFRC522 (by GithubCommunity) | controller |
| LiquidCrystal I2C (by Frank de Brabander) | controller |
| Keypad (by Mark Stanley, Alexander Brevig) | controller |
| ESP32Servo (by Kevin Harrington) | controller |

`WiFi`, `HTTPClient`, `WebServer` and `esp_camera` ship with the ESP32 core — nothing to install.

**Board support:** ESP32 core **3.x**. The controller uses `ledcAttach(pin, freq, bits)`, which
is the 3.x signature; on 2.x it was `ledcSetup` + `ledcAttachPin`. If the buzzer code will not
compile, that is why. Pin the core version — a silent API change here breaks a lock.

---

## Board settings

### ESP32-S3 UNO (controller)

| | |
|---|---|
| Board | **ESP32S3 Dev Module** |
| USB CDC On Boot | **Enabled** (or the serial monitor stays blank) |
| Flash Size | 4 MB (or as fitted) |
| PSRAM | as fitted |

### ESP32-CAM

| | |
|---|---|
| Board | **AI Thinker ESP32-CAM** |
| Partition Scheme | **Huge APP (3MB No OTA/1MB SPIFFS)** — the default is too small |
| PSRAM | **Enabled** |

**Flashing an ESP32-CAM is fiddly**, and none of it is your code's fault:

1. It has no USB port. Use an FTDI adapter at **5 V**, or the adapter board shown in the diagram.
2. Bridge **GPIO0 to GND** before powering up to enter flash mode.
3. Press reset, then upload.
4. **Remove the GPIO0 jumper** and reset to run the sketch.
5. If it brownouts or reboots during WiFi connection, the supply is too weak — it draws ~300 mA in
   bursts. A laptop USB port through a thin cable is often not enough.

---

## Pin map (controller)

Unchanged from the original.

| Peripheral | Pins |
|---|---|
| RFID RC522 (SPI) | SCK 12, MISO 13, MOSI 11, SS 10, RST 14 |
| LCD 16×2 (I²C) | SDA 8, SCL 9 — address `0x27` |
| Keypad 4×4 | rows 4, 5, 6, 7 — cols 15, 16, 17, 18 |
| Ultrasonic | TRIG 1, ECHO 2 |
| Reed switch | 47 |
| Buzzer | 40 |
| Servo *or* relay | 21 |

If the LCD stays blank, its address may be `0x3F` — run an I²C scanner. If the reed switch reads
inverted, flip `REED_CLOSED_STATE` to `HIGH`.

---

## Configuration checklist

Before flashing, in **both** `config.h` files:

- [ ] `WIFI_SSID` / `WIFI_PASSWORD` — the same network as the server and the phone
- [ ] `SERVER_BASE_URL` — the LAN IP printed by `npm start`, with the port, no trailing slash
- [ ] `DEVICE_API_KEY` — matches `deviceApiKey` in [`server/src/config.js`](../server/src/config.js)
- [ ] `CAMERA_TRIGGER_KEY` — the same string in both files

In the controller's `config.h` only:

- [ ] `CAMERA_BASE_URL` — the camera's address, which must be stable (DHCP reservation or static
      IP; see [CAMERA-INTEGRATION.md](../docs/CAMERA-INTEGRATION.md#1-give-the-camera-a-fixed-address))
- [ ] `USE_SERVO_ACTUATOR` — 1 for the servo, 0 for a relay-driven solenoid

**Flash the camera first.** It prints its IP at boot, which is what goes into the controller's
`CAMERA_BASE_URL`.

---

## Bringing it up

**1. Camera.** Flash it, open the serial monitor at 115200. It should print:

```
Camera ready
WiFi connected, IP: 192.168.1.51
Put this address in the controller's CAMERA_BASE_URL
Trigger endpoint listening on port 80
```

Check it from a computer on the same network:

```bash
curl http://192.168.1.51/status
```

**2. Controller.** Put the camera's address in `config.h`, flash, and watch for:

```
WiFi connected, IP: 192.168.1.52
System Ready
```

The server log should show a heartbeat every 15 s, and the app should show **Door unit online**.

**3. The whole loop.** Enter a wrong PIN. Expect, in order:

- server log: `security event recorded`
- camera serial: `Trigger accepted for event evt_…` then `Upload OK`
- server log: `capture uploaded`
- phone: a notification, and a photo behind it

Do it three times for the lockout, then press **Reset alert** in the app. Within about two seconds
the buzzer should stop and the controller should print `Alarm cleared from mobile app`.

---

## Troubleshooting

| Symptom | Cause |
|---|---|
| `HTTP POST failed: connection refused` | Server not running, or `SERVER_BASE_URL` has the wrong IP or a trailing slash |
| Everything works from `curl` but not the board | Windows Firewall is blocking Node on the private network |
| `401` in the server log | `DEVICE_API_KEY` does not match `server/src/config.js` |
| `Camera trigger failed (status -1)` | Camera address wrong or the board is down. Not fatal — the camera's polling backup picks the capture up within 3 s |
| `Camera trigger failed (status 401)` | `CAMERA_TRIGGER_KEY` differs between the two `config.h` files |
| Photos are green or washed out | Raise `WARMUP_FRAMES` |
| Camera reboots when uploading | Power supply. It needs ~300 mA in bursts |
| Buzzer will not compile | ESP32 core 2.x — `ledcAttach` changed signature in 3.x |
| Alarm never stops after a reset | Controller cannot reach the server; check the serial log for the 2-second poll |
