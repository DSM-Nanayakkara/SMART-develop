/*
 * Password-Based Door Lock System with RFID Integration
 * ESP32-CAM capture module.
 *
 * Replaces the Telegram sketch in resources/camera-module-example-code.md.
 * Same camera handling, different destination: instead of pushing photos to a
 * chat, this board waits to be told about a security event and uploads the
 * JPEG to our own server, tagged with that event's id so the phone can show
 * the picture next to the alert that caused it.
 *
 * Two ways to get triggered, and they work together:
 *
 *   1. Push (fast path). The controller calls
 *        GET http://<this-board>/capture?eventId=<id>&key=<secret>
 *      We answer 202 immediately and do the work in loop(), because a capture
 *      plus an upload takes a second or two and holding a socket open that
 *      long would stall the door controller.
 *
 *   2. Poll (backup). Every POLL_INTERVAL_MS we ask the server whether any
 *      event is still waiting for its image. Covers the camera being
 *      unreachable from the controller.
 *
 * Both paths de-duplicate on event id, so nothing gets uploaded twice.
 *
 * Board: AI Thinker ESP32-CAM (the RHYX-M21-45 module is pin-compatible).
 * Partition scheme: Huge APP. PSRAM: enabled.
 */

#include "esp_camera.h"
#include <WiFi.h>
#include <WebServer.h>
#include <HTTPClient.h>

#include "config.h"

//=========================
// AI Thinker ESP32-CAM Pins
//=========================
#define PWDN_GPIO_NUM     32
#define RESET_GPIO_NUM    -1
#define XCLK_GPIO_NUM      0
#define SIOD_GPIO_NUM     26
#define SIOC_GPIO_NUM     27

#define Y9_GPIO_NUM       35
#define Y8_GPIO_NUM       34
#define Y7_GPIO_NUM       39
#define Y6_GPIO_NUM       36
#define Y5_GPIO_NUM       21
#define Y4_GPIO_NUM       19
#define Y3_GPIO_NUM       18
#define Y2_GPIO_NUM        5

#define VSYNC_GPIO_NUM    25
#define HREF_GPIO_NUM     23
#define PCLK_GPIO_NUM     22

//=========================
// State
//=========================

WebServer server(80);

// Event id handed to us by the controller (or found by polling) that still
// needs a picture. Empty when there is nothing to do.
String pendingEventId = "";

// Last event we actually uploaded, so the push and poll paths cannot both
// upload the same capture.
String lastHandledEventId = "";

unsigned long lastTriggerTime = 0;
unsigned long lastWifiAttempt = 0;
unsigned long lastPollTime    = 0;

unsigned long uploadsOk     = 0;
unsigned long uploadsFailed = 0;

//----------------------------------------
// Camera
//----------------------------------------

void startCamera()
{
  camera_config_t config;

  config.ledc_channel = LEDC_CHANNEL_0;
  config.ledc_timer   = LEDC_TIMER_0;

  config.pin_d0 = Y2_GPIO_NUM;
  config.pin_d1 = Y3_GPIO_NUM;
  config.pin_d2 = Y4_GPIO_NUM;
  config.pin_d3 = Y5_GPIO_NUM;
  config.pin_d4 = Y6_GPIO_NUM;
  config.pin_d5 = Y7_GPIO_NUM;
  config.pin_d6 = Y8_GPIO_NUM;
  config.pin_d7 = Y9_GPIO_NUM;

  config.pin_xclk  = XCLK_GPIO_NUM;
  config.pin_pclk  = PCLK_GPIO_NUM;
  config.pin_vsync = VSYNC_GPIO_NUM;
  config.pin_href  = HREF_GPIO_NUM;

  config.pin_sscb_sda = SIOD_GPIO_NUM;
  config.pin_sscb_scl = SIOC_GPIO_NUM;

  config.pin_pwdn  = PWDN_GPIO_NUM;
  config.pin_reset = RESET_GPIO_NUM;

  config.xclk_freq_hz = 20000000;
  config.pixel_format = PIXFORMAT_JPEG;

  if (psramFound())
  {
    config.frame_size  = CAPTURE_FRAME_SIZE;
    config.jpeg_quality = CAPTURE_JPEG_QUALITY;
    config.fb_count     = 2;              // double buffering = less capture stall
    config.fb_location  = CAMERA_FB_IN_PSRAM;
    config.grab_mode    = CAMERA_GRAB_LATEST;
  }
  else
  {
    // No PSRAM: a single VGA frame is about all the DRAM will take.
    config.frame_size  = FRAMESIZE_VGA;
    config.jpeg_quality = 12;
    config.fb_count     = 1;
    config.fb_location  = CAMERA_FB_IN_DRAM;
    config.grab_mode    = CAMERA_GRAB_WHEN_EMPTY;
  }

  esp_err_t err = esp_camera_init(&config);

  if (err != ESP_OK)
  {
    Serial.printf("Camera init failed (0x%x)\n", err);
    // Nothing this board does is useful without a camera. Reboot rather than
    // sit there answering triggers it cannot serve.
    delay(3000);
    ESP.restart();
  }

  Serial.println("Camera ready");
}

//----------------------------------------
// WiFi
//----------------------------------------

void connectWiFi()
{
  WiFi.mode(WIFI_STA);
  WiFi.setSleep(false);

#if USE_STATIC_IP
  IPAddress ip(STATIC_IP);
  IPAddress gateway(STATIC_GATEWAY);
  IPAddress subnet(STATIC_SUBNET);
  IPAddress dns(STATIC_DNS);

  if (!WiFi.config(ip, gateway, subnet, dns))
  {
    Serial.println("Static IP config failed - falling back to DHCP");
  }
#endif

  WiFi.begin(WIFI_SSID, WIFI_PASSWORD);

  Serial.print("WiFi connecting");

  unsigned long start = millis();

  while (WiFi.status() != WL_CONNECTED &&
         millis() - start < WIFI_CONNECT_TIMEOUT_MS)
  {
    delay(400);
    Serial.print(".");
  }

  Serial.println();

  if (WiFi.status() == WL_CONNECTED)
  {
    Serial.print("WiFi connected, IP: ");
    Serial.println(WiFi.localIP());
    Serial.println("Put this address in the controller's CAMERA_BASE_URL");
  }
  else
  {
    Serial.println("WiFi failed - will retry in loop()");
  }
}

void maintainWiFi()
{
  if (WiFi.status() == WL_CONNECTED) return;

  unsigned long now = millis();

  if (now - lastWifiAttempt < WIFI_RETRY_INTERVAL_MS) return;

  lastWifiAttempt = now;

  Serial.println("WiFi lost - reconnecting");

  WiFi.disconnect();
  WiFi.begin(WIFI_SSID, WIFI_PASSWORD);
}

//----------------------------------------
// HTTP endpoints
//----------------------------------------

void handleCapture()
{
  String key     = server.arg("key");
  String eventId = server.arg("eventId");

  if (key != CAMERA_TRIGGER_KEY)
  {
    Serial.println("Trigger rejected - bad key");
    server.send(401, "application/json", "{\"error\":\"unauthorized\"}");
    return;
  }

  if (eventId.length() == 0)
  {
    server.send(400, "application/json", "{\"error\":\"eventId required\"}");
    return;
  }

  unsigned long now = millis();

  if (now - lastTriggerTime < TRIGGER_COOLDOWN_MS && pendingEventId.length() > 0)
  {
    Serial.println("Trigger ignored - still busy with the previous one");
    server.send(429, "application/json", "{\"error\":\"cooldown\"}");
    return;
  }

  lastTriggerTime = now;
  pendingEventId  = eventId;

  Serial.print("Trigger accepted for event ");
  Serial.println(eventId);

  // Answer straight away. Capturing and uploading takes 1-2 s and the door
  // controller is sitting in front of a person waiting to move on.
  server.send(202, "application/json", "{\"ok\":true,\"queued\":true}");
}

void handleStatus()
{
  String body = String("{\"ok\":true,\"ip\":\"") + WiFi.localIP().toString() +
                "\",\"rssi\":" + String(WiFi.RSSI()) +
                ",\"uploadsOk\":" + String(uploadsOk) +
                ",\"uploadsFailed\":" + String(uploadsFailed) +
                ",\"pending\":\"" + pendingEventId + "\"" +
                ",\"freeHeap\":" + String(ESP.getFreeHeap()) + "}";

  server.send(200, "application/json", body);
}

void handleNotFound()
{
  server.send(404, "application/json", "{\"error\":\"not_found\"}");
}

//----------------------------------------
// Capture + upload
//----------------------------------------

camera_fb_t* captureFrame()
{
#if USE_FLASH_LED
  digitalWrite(FLASH_LED_PIN, HIGH);
  delay(FLASH_SETTLE_MS);
#endif

  // Throw away the first few frames so auto-exposure has settled. Without
  // this the picture of whoever is at the door is often unusable.
  for (int i = 0; i < WARMUP_FRAMES; i++)
  {
    camera_fb_t* warm = esp_camera_fb_get();
    if (warm) esp_camera_fb_return(warm);
  }

  camera_fb_t* fb = esp_camera_fb_get();

#if USE_FLASH_LED
  digitalWrite(FLASH_LED_PIN, LOW);
#endif

  return fb;
}

/*
 * POST the JPEG straight to the server as the raw request body.
 *
 * No multipart envelope: the server accepts image/jpeg as-is, which means the
 * frame buffer goes out exactly as the sensor produced it, with no second
 * copy in RAM. On a board with 4 MB of PSRAM that still matters, because the
 * TLS-free HTTP client wants a contiguous buffer.
 */
bool uploadCapture(const String& eventId)
{
  if (WiFi.status() != WL_CONNECTED)
  {
    Serial.println("Upload skipped - no WiFi");
    return false;
  }

  camera_fb_t* fb = captureFrame();

  if (!fb)
  {
    Serial.println("Capture failed");
    return false;
  }

  Serial.printf("Captured %u bytes, uploading...\n", fb->len);

  HTTPClient http;

  http.setConnectTimeout(HTTP_CONNECT_TIMEOUT_MS);
  http.setTimeout(HTTP_RESPONSE_TIMEOUT_MS);
  http.setReuse(false);

  String url = String(SERVER_BASE_URL) + "/api/device/events/" + eventId + "/image";

  if (!http.begin(url))
  {
    Serial.println("HTTP begin failed");
    esp_camera_fb_return(fb);
    return false;
  }

  http.addHeader("x-api-key", DEVICE_API_KEY);
  http.addHeader("Content-Type", "image/jpeg");

  int status = http.POST(fb->buf, fb->len);

  String response = (status > 0) ? http.getString() : String("");

  http.end();
  esp_camera_fb_return(fb);

  if (status == 200)
  {
    uploadsOk++;
    Serial.println("Upload OK");
    return true;
  }

  uploadsFailed++;
  Serial.printf("Upload failed (status %d): %s\n", status, response.c_str());
  return false;
}

//----------------------------------------
// Polling backup
//----------------------------------------

#if ENABLE_SERVER_POLLING

String jsonFieldString(const String& body, const char* key)
{
  int at = body.indexOf(String("\"") + key + "\"");

  if (at < 0) return "";

  int colon = body.indexOf(':', at);

  if (colon < 0) return "";

  int firstQuote = body.indexOf('"', colon);

  if (firstQuote < 0) return "";

  int lastQuote = body.indexOf('"', firstQuote + 1);

  if (lastQuote < 0) return "";

  return body.substring(firstQuote + 1, lastQuote);
}

void pollServerForWork()
{
  if (WiFi.status() != WL_CONNECTED) return;

  HTTPClient http;

  http.setConnectTimeout(HTTP_CONNECT_TIMEOUT_MS);
  http.setTimeout(HTTP_RESPONSE_TIMEOUT_MS);
  http.setReuse(false);

  String url = String(SERVER_BASE_URL) + "/api/device/camera/pending";

  if (!http.begin(url)) return;

  http.addHeader("x-api-key", DEVICE_API_KEY);

  int status = http.GET();

  if (status == 200)
  {
    String body    = http.getString();
    String eventId = jsonFieldString(body, "eventId");

    // Skip what we have already done: the push trigger usually gets there
    // first, and the server only clears imagePending once the upload lands.
    if (eventId.length() > 0 &&
        eventId != lastHandledEventId &&
        pendingEventId.length() == 0)
    {
      Serial.print("Poll found pending capture for ");
      Serial.println(eventId);

      pendingEventId = eventId;
    }
  }

  http.end();
}

#endif

//----------------------------------------
// Setup
//----------------------------------------

void setup()
{
  Serial.begin(115200);
  Serial.setDebugOutput(false);

#if USE_FLASH_LED
  pinMode(FLASH_LED_PIN, OUTPUT);
  digitalWrite(FLASH_LED_PIN, LOW);
#endif

  startCamera();
  connectWiFi();

  server.on("/capture", HTTP_GET, handleCapture);
  server.on("/capture", HTTP_POST, handleCapture);
  server.on("/status",  HTTP_GET, handleStatus);
  server.onNotFound(handleNotFound);

  server.begin();

  Serial.println("Trigger endpoint listening on port 80");
}

//----------------------------------------
// Loop
//----------------------------------------

void loop()
{
  server.handleClient();

  maintainWiFi();

  // The actual work, done outside the HTTP handler so the controller is never
  // left waiting on us.
  if (pendingEventId.length() > 0)
  {
    String eventId = pendingEventId;

    bool ok = uploadCapture(eventId);

    if (ok)
    {
      lastHandledEventId = eventId;
      pendingEventId = "";
    }
    else
    {
      // Clear it either way: the door event has already been recorded on the
      // server and the phone will show it without a picture. Retrying here
      // would mean uploading a photo of an empty doorway minutes later.
      pendingEventId = "";
    }
  }

#if ENABLE_SERVER_POLLING
  unsigned long now = millis();

  if (now - lastPollTime >= POLL_INTERVAL_MS)
  {
    lastPollTime = now;
    pollServerForWork();
  }
#endif

  delay(10);
}
