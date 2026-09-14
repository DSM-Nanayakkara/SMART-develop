#pragma once

//=======================================================================
// ESP32-CAM configuration.
//
// The camera talks to two things: the main controller triggers it, and the
// server receives the JPEG. It never talks to the door hardware directly.
//=======================================================================

//================ WiFi =================

// Must be the same network as the controller and the server.
#define WIFI_SSID      "YOUR_WIFI_NAME"
#define WIFI_PASSWORD  "YOUR_WIFI_PASSWORD"

#define WIFI_CONNECT_TIMEOUT_MS   20000UL
#define WIFI_RETRY_INTERVAL_MS    10000UL

// The controller reaches this board at a compiled-in address, so it must not
// move. Either reserve it on the router by MAC, or set USE_STATIC_IP to 1 and
// fill in the block below.
#define USE_STATIC_IP  0

#if USE_STATIC_IP
  #define STATIC_IP       192, 168, 1, 51
  #define STATIC_GATEWAY  192, 168, 1, 1
  #define STATIC_SUBNET   255, 255, 255, 0
  #define STATIC_DNS      192, 168, 1, 1
#endif

//================ Backend ==============

// Same server as the controller uses. No trailing slash.
#define SERVER_BASE_URL  "https://smart-develop-production.up.railway.app"

// Must match DEVICE_API_KEY in project/server/src/config.js
#define DEVICE_API_KEY   "dev-device-key-8f42c1a9"

#define HTTP_CONNECT_TIMEOUT_MS   4000
#define HTTP_RESPONSE_TIMEOUT_MS  10000

//================ Trigger ==============

// Shared secret the controller must present on /capture. Must match
// CAMERA_TRIGGER_KEY in the controller's config.h. Without it, anyone on the
// WiFi could make the camera take and upload pictures.
#define CAMERA_TRIGGER_KEY  "dev-camera-key-5c31d7b2"

// Ignore repeat triggers this close together, so one incident does not
// produce a burst of near-identical uploads.
#define TRIGGER_COOLDOWN_MS  3000UL

/*
 * Backup path: also ask the server whether a capture is waiting.
 *
 * The controller normally pushes the trigger straight here, which is the fast
 * path (about 200 ms). Polling covers the case where the controller cannot
 * reach this board - a DHCP lease moved, the camera rebooted, AP isolation is
 * on - at the cost of up to POLL_INTERVAL_MS of delay.
 *
 * Running both is the recommended setup: they de-duplicate on event id.
 */
#define ENABLE_SERVER_POLLING  1
#define POLL_INTERVAL_MS       3000UL

//================ Image ================

// FRAMESIZE_SVGA (800x600) is a good balance: recognisable face, ~50-90 KB.
// Drop to FRAMESIZE_VGA on a board without PSRAM.
#define CAPTURE_FRAME_SIZE   FRAMESIZE_SVGA

// 10 is high quality, 63 is low. Lower number = bigger file.
#define CAPTURE_JPEG_QUALITY 10

// Frames to grab and throw away before the real one. The sensor's auto
// exposure and white balance need a few frames to settle, and without this
// the first capture after an idle period comes out green or washed out.
#define WARMUP_FRAMES  3

// The white LED next to the lens. Useful at night, blinding indoors, and it
// tells an intruder they have been photographed. 0 disables it.
#define USE_FLASH_LED      0
#define FLASH_LED_PIN      4
#define FLASH_SETTLE_MS    120
