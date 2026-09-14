#include "esp_camera.h"
#include <WiFi.h>
#include <WiFiClientSecure.h>
#include <UniversalTelegramBot.h>

//=========================
// WiFi
//=========================
const char* ssid     = "YOUR_WIFI_NAME";
const char* password = "YOUR_WIFI_PASSWORD";

//=========================
// Telegram
//=========================
#define BOT_TOKEN "YOUR_BOT_TOKEN"
#define CHAT_ID   "YOUR_CHAT_ID"

WiFiClientSecure client;
UniversalTelegramBot bot(BOT_TOKEN, client);

//=========================
// Trigger Pin
//=========================
#define TRIGGER_PIN 13

// Non-blocking cooldown / debounce settings
const unsigned long TRIGGER_COOLDOWN_MS = 3000;  // min time between alerts
const unsigned long WIFI_RETRY_MS       = 10000; // how often to retry a dropped WiFi link
const unsigned long LOOP_POLL_MS        = 50;

bool previousState = false;
unsigned long lastTriggerTime = 0;
unsigned long lastWifiAttempt = 0;
unsigned long lastPollTime = 0;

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

  config.xclk_freq_hz  = 20000000;
  config.pixel_format  = PIXFORMAT_JPEG;

  // Use PSRAM if available for a bigger, smoother-captured image.
  // Falls back to safe settings on boards without PSRAM.
  if (psramFound())
  {
    config.frame_size   = FRAMESIZE_SVGA;  // bigger image, PSRAM can handle it
    config.jpeg_quality  = 10;
    config.fb_count      = 2;              // double buffering = less capture stall
    config.fb_location   = CAMERA_FB_IN_PSRAM;
    config.grab_mode     = CAMERA_GRAB_LATEST;
  }
  else
  {
    config.frame_size   = FRAMESIZE_VGA;
    config.jpeg_quality  = 12;
    config.fb_count      = 1;
    config.fb_location   = CAMERA_FB_IN_DRAM;
    config.grab_mode     = CAMERA_GRAB_WHEN_EMPTY;
  }

  esp_err_t err = esp_camera_init(&config);

  if (err != ESP_OK)
  {
    Serial.printf("Camera Init Failed (0x%x)\n", err);
    while (true) { delay(1000); }
  }

  Serial.println("Camera Ready");
}

//----------------------------------------
void connectWiFi()
{
  WiFi.mode(WIFI_STA);
  WiFi.begin(ssid, password);

  Serial.print("Connecting");

  unsigned long start = millis();
  while (WiFi.status() != WL_CONNECTED && millis() - start < 20000)
  {
    delay(500);
    Serial.print(".");
  }

  Serial.println();

  if (WiFi.status() == WL_CONNECTED)
  {
    Serial.println("WiFi Connected");
    Serial.println(WiFi.localIP());
    client.setInsecure(); // Telegram HTTPS without cert validation (accepted tradeoff on ESP32)
  }
  else
  {
    Serial.println("WiFi Connect Failed - will retry in loop()");
  }
}

//----------------------------------------
// UniversalTelegramBot's sendPhotoByBinary callbacks are plain C function
// pointers (not std::function), so they can't capture anything. We use a
// global frame-buffer pointer + a one-shot "data available" flag instead,
// matching the library's own official ESP32-Cam example.
//----------------------------------------
camera_fb_t * streamFb = NULL;
bool streamDataAvailable = false;

bool isMoreDataAvailable()
{
  if (streamDataAvailable)
  {
    streamDataAvailable = false; // one-shot: whole buffer is handed over in a single call
    return true;
  }
  return false;
}

byte * getNextBuffer()
{
  return streamFb ? streamFb->buf : nullptr;
}

int getNextBufferLen()
{
  return streamFb ? streamFb->len : 0;
}

// Streams the JPEG straight out of the already-captured frame buffer.
// Fixes the original bug of calling esp_camera_fb_get() again inside the
// per-chunk callback, which grabbed a brand-new frame every time (and could
// stall outright with fb_count == 1, since no spare buffer was free).
void sendPhotoTelegram()
{
  camera_fb_t * fb = esp_camera_fb_get();

  if (!fb)
  {
    Serial.println("Camera Capture Failed");
    return;
  }

  Serial.println("Sending Photo...");

  streamFb = fb;
  streamDataAvailable = true;

  String response = bot.sendPhotoByBinary(
      CHAT_ID,
      "image/jpeg",
      fb->len,
      isMoreDataAvailable,
      nullptr,          // getNextByte - unused, we hand over the whole buffer at once
      getNextBuffer,
      getNextBufferLen
  );

  streamFb = NULL;
  esp_camera_fb_return(fb);

  bool ok = bot.checkForOkResponse(response);
  Serial.println(ok ? "Photo Sent" : "Telegram Failed");
}

//----------------------------------------
void setup()
{
  Serial.begin(115200);

  pinMode(TRIGGER_PIN, INPUT_PULLDOWN);

  connectWiFi();
  startCamera();

  if (WiFi.status() == WL_CONNECTED)
  {
    bot.sendMessage(CHAT_ID, "ESP32-CAM Online", "");
  }
}

//----------------------------------------
void loop()
{
  unsigned long now = millis();

  // Keep WiFi alive without blocking the rest of loop()
  if (WiFi.status() != WL_CONNECTED)
  {
    if (now - lastWifiAttempt >= WIFI_RETRY_MS)
    {
      lastWifiAttempt = now;
      Serial.println("WiFi lost - reconnecting...");
      WiFi.disconnect();
      WiFi.begin(ssid, password);
    }
    return; // skip trigger handling while offline
  }

  // Poll the trigger pin at a fixed interval instead of every loop iteration
  if (now - lastPollTime < LOOP_POLL_MS)
    return;
  lastPollTime = now;

  bool state = digitalRead(TRIGGER_PIN);

  if (state && !previousState && (now - lastTriggerTime >= TRIGGER_COOLDOWN_MS))
  {
    lastTriggerTime = now;
    Serial.println("Trigger Received");

    bot.sendMessage(CHAT_ID, "🚨 Security Alert!\nCapturing Image...", "");
    sendPhotoTelegram();
  }

  previousState = state;
}