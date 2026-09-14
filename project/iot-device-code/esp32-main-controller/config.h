#pragma once

//=======================================================================
// Everything you need to edit before flashing lives in this file.
//
// PROTOTYPE NOTE: the API key below is a shared secret compiled into the
// binary. Anyone who can read the flash (esptool.py read_flash takes a few
// seconds over USB) can read it. That is an accepted trade-off at this stage
// only - see ../../docs/SECURITY.md for what replaces it.
//=======================================================================

//================ WiFi =================

#define WIFI_SSID      "YOUR_WIFI_NAME"
#define WIFI_PASSWORD  "YOUR_WIFI_PASSWORD"

// How long setup() waits for the first connection before giving up and
// running offline. The lock keeps working without a network.
#define WIFI_CONNECT_TIMEOUT_MS   15000UL

// How often loop() retries a dropped link while idle.
#define WIFI_RETRY_INTERVAL_MS    20000UL

//================ Backend ==============

// The machine running project/server. Use the LAN IP printed by `npm start`.
// No trailing slash.
#define SERVER_BASE_URL  "https://smart-develop-production.up.railway.app"

// Must match DEVICE_API_KEY in project/server/src/config.js
#define DEVICE_API_KEY   "dev-device-key-8f42c1a9"

// Identifies this controller in the event log.
#define DEVICE_ID        "esp32-s3-main"

// Heartbeat interval. The server marks the controller offline after 60 s, so
// keep this comfortably under that.
#define HEARTBEAT_INTERVAL_MS     15000UL

// While the alarm is sounding, how often to ask the server whether the phone
// has cleared it. Every 2 s makes the reset feel immediate without hammering.
#define RESET_POLL_INTERVAL_MS    2000UL

#define HTTP_CONNECT_TIMEOUT_MS   3000
#define HTTP_RESPONSE_TIMEOUT_MS  5000

//================ Camera module ========

// The ESP32-CAM runs a small HTTP server on the same LAN. Give it a fixed
// address - either a DHCP reservation on your router or a static IP in the
// camera's config.h - because this address is compiled in here.
//
// If the camera is unreachable the controller carries on regardless: the
// capture is still queued server-side and the camera picks it up on its next
// poll (see ../../docs/CAMERA-INTEGRATION.md).
#define CAMERA_BASE_URL  "http://192.168.1.51"

// Shared secret between the controller and the camera, so a stranger on the
// same WiFi cannot make the camera fire. Must match the camera's config.h.
#define CAMERA_TRIGGER_KEY  "dev-camera-key-5c31d7b2"

// The camera answers the trigger immediately and uploads afterwards, so this
// only needs to cover the round trip to the camera itself.
#define CAMERA_TRIGGER_TIMEOUT_MS  4000

//================ Behaviour ============

// Report the door being opened while the system is locked as a forced entry.
// Set to 0 if your reed switch is noisy and causes false positives.
#define ENABLE_FORCED_DOOR_EVENT  1

// Lock actuator. The bench prototype in resources/esp32_code.md drives a servo;
// the block diagram shows a relay driving a 12 V solenoid. Pick one.
//   1 = servo on SERVO_PIN
//   0 = active-LOW relay on RELAY_PIN
#define USE_SERVO_ACTUATOR  1
