/*
 * Password-Based Door Lock System with RFID Integration
 * ESP32-S3 UNO main controller.
 *
 * This is the bench prototype from resources/esp32_code.md with the backend
 * integration added. The access-control logic (ultrasonic wake, PIN, RFID,
 * three-strike lockout) is unchanged; what is new is:
 *
 *   - WiFi, and a heartbeat that tells the server the lock is alive
 *   - a POST to the server on every failed attempt, which returns an event id
 *   - a trigger to the ESP32-CAM carrying that event id, so the camera can
 *     upload the photo straight to the server (the image never passes through
 *     this board - see ../../docs/CAMERA-INTEGRATION.md)
 *   - the alarm is no longer an infinite loop: it polls the server and stops
 *     when the phone clears the alert, then confirms it has done so
 *
 * Every network call is best-effort. If the WiFi or the server is down the
 * lock still locks, still alarms, and still needs a power cycle to clear -
 * the door does not depend on the network being up.
 *
 * Board: ESP32S3 Dev Module / ESP32-S3 UNO
 * Libraries: MFRC522, LiquidCrystal_I2C, Keypad, ESP32Servo
 */

#include <SPI.h>
#include <MFRC522.h>
#include <Wire.h>
#include <LiquidCrystal_I2C.h>
#include <Keypad.h>
#include <string.h>
#include <ESP32Servo.h>

#include <WiFi.h>
#include <HTTPClient.h>

#include "config.h"

//================ RFID =================

constexpr uint8_t SS_PIN  = 10;
constexpr uint8_t RST_PIN = 14;

MFRC522 rfid(SS_PIN, RST_PIN);

// Authorized RFID UID
const byte authorizedUID[4] = {0x9C, 0x15, 0x2E, 0x06};

//================ LCD ==================

LiquidCrystal_I2C lcd(0x27, 16, 2);

//================ SERVO ================

constexpr uint8_t SERVO_PIN = 21;

constexpr int SERVO_LOCKED_ANGLE   = 0;
constexpr int SERVO_UNLOCKED_ANGLE = 90;

#if USE_SERVO_ACTUATOR
Servo doorServo;
#else
// Relay driving the 12 V solenoid. Most relay boards are active LOW.
constexpr uint8_t RELAY_PIN = 21;
constexpr int RELAY_LOCKED_LEVEL   = HIGH;
constexpr int RELAY_UNLOCKED_LEVEL = LOW;
#endif

//================ REED SWITCH ==========

constexpr uint8_t REED_PIN = 47;

// Change this to HIGH if your module gives HIGH
// when the magnet is detected.
constexpr int REED_CLOSED_STATE = LOW;

//================ BUZZER ===============

constexpr uint8_t BUZZER_PIN = 40;

//============== Ultrasonic =============

constexpr uint8_t TRIG_PIN = 1;
constexpr uint8_t ECHO_PIN = 2;

constexpr float DETECT_DISTANCE_CM = 50.0f;
constexpr unsigned long ECHO_TIMEOUT_US = 30000UL;

//================ Keypad ===============

constexpr byte ROWS = 4;
constexpr byte COLS = 4;

char keys[ROWS][COLS] = {
  {'1', '4', '7', '*'},
  {'2', '5', '8', '0'},
  {'3', '6', '9', '#'},
  {'A', 'B', 'C', 'D'}
};

byte rowPins[ROWS] = {4, 5, 6, 7};
byte colPins[COLS] = {15, 16, 17, 18};

Keypad keypad = Keypad(
  makeKeymap(keys),
  rowPins,
  colPins,
  ROWS,
  COLS
);

//================ Security =============

const char CORRECT_PIN[5] = "1234";
constexpr uint8_t PIN_LENGTH = 4;

constexpr uint8_t MAX_ATTEMPTS = 3;

int failedAttempts = 0;

constexpr unsigned long PIN_ENTRY_TIMEOUT_MS = 15000UL;
constexpr unsigned long RFID_SCAN_TIMEOUT_MS = 15000UL;

//================ Network state ========

unsigned long lastHeartbeat   = 0;
unsigned long lastWifiAttempt = 0;

// Set when the door was opened by us, so the reed switch going open does not
// get reported as a forced entry.
bool authorizedOpening = false;

//=======================================
// LCD helper
//=======================================

void lcdMessage(const char* line0, const char* line1 = "") {

  lcd.clear();

  lcd.setCursor(0, 0);
  lcd.print(line0);

  if (line1[0] != '\0') {
    lcd.setCursor(0, 1);
    lcd.print(line1);
  }
}

//=======================================
// Buzzer Functions
//=======================================

void beepSuccess() {

  ledcWriteTone(BUZZER_PIN, 2000);
  delay(300);
  ledcWriteTone(BUZZER_PIN, 0);
}

void beepError() {

  for (int i = 0; i < 2; i++) {

    ledcWriteTone(BUZZER_PIN, 1000);
    delay(150);

    ledcWriteTone(BUZZER_PIN, 0);
    delay(150);
  }
}

void beepDetected() {

  ledcWriteTone(BUZZER_PIN, 1500);
  delay(100);
  ledcWriteTone(BUZZER_PIN, 0);
}

//=======================================
// WiFi
//=======================================

bool wifiConnected() {

  return WiFi.status() == WL_CONNECTED;
}

void wifiConnect(unsigned long timeoutMs) {

  WiFi.mode(WIFI_STA);

  // The lock has no reason to ever sleep its radio, and modem sleep adds
  // latency to every request we make.
  WiFi.setSleep(false);

  WiFi.begin(WIFI_SSID, WIFI_PASSWORD);

  Serial.print("WiFi connecting");

  unsigned long start = millis();

  while (
    WiFi.status() != WL_CONNECTED &&
    millis() - start < timeoutMs
  ) {

    delay(300);
    Serial.print(".");
  }

  Serial.println();

  if (wifiConnected()) {

    Serial.print("WiFi connected, IP: ");
    Serial.println(WiFi.localIP());

  } else {

    Serial.println("WiFi failed - running offline");
  }
}

// Called from the idle path so a dropped link comes back on its own.
void wifiMaintain() {

  if (wifiConnected()) return;

  unsigned long now = millis();

  if (now - lastWifiAttempt < WIFI_RETRY_INTERVAL_MS) return;

  lastWifiAttempt = now;

  Serial.println("WiFi lost - reconnecting");

  WiFi.disconnect();
  WiFi.begin(WIFI_SSID, WIFI_PASSWORD);
}

//=======================================
// Tiny JSON readers
//
// The server's replies are small and their shape is fixed, so scanning for
// the key beats pulling in a parser. If the API grows, swap these for
// ArduinoJson rather than making them cleverer.
//=======================================

bool jsonFieldIsTrue(const String& body, const char* key) {

  int at = body.indexOf(String("\"") + key + "\"");

  if (at < 0) return false;

  int colon = body.indexOf(':', at);

  if (colon < 0) return false;

  // Look at the handful of characters after the colon only, so a later
  // "true" somewhere else in the body cannot be mistaken for this one.
  String tail = body.substring(colon + 1, colon + 7);
  tail.trim();

  return tail.startsWith("true");
}

String jsonFieldString(const String& body, const char* key) {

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

//=======================================
// Backend calls
//
// All of these return quickly and never block the door logic for more than
// the configured HTTP timeouts.
//=======================================

int backendRequest(
  const char* method,
  const String& path,
  const String& body,
  String& responseOut
) {

  if (!wifiConnected()) return -1;

  HTTPClient http;

  http.setConnectTimeout(HTTP_CONNECT_TIMEOUT_MS);
  http.setTimeout(HTTP_RESPONSE_TIMEOUT_MS);
  http.setReuse(false);

  String url = String(SERVER_BASE_URL) + path;

  if (!http.begin(url)) {

    Serial.println("HTTP begin failed");
    return -1;
  }

  http.addHeader("x-api-key", DEVICE_API_KEY);

  if (body.length() > 0) {
    http.addHeader("Content-Type", "application/json");
  }

  int status;

  if (strcmp(method, "POST") == 0) {
    status = http.POST(body);
  } else {
    status = http.GET();
  }

  if (status > 0) {
    responseOut = http.getString();
  } else {
    responseOut = "";
    Serial.printf(
      "HTTP %s %s failed: %s\n",
      method,
      path.c_str(),
      http.errorToString(status).c_str()
    );
  }

  http.end();

  return status;
}

/*
 * Heartbeat, and the only place a pending reset is discovered.
 *
 * The reply to a state report carries resetRequested, so one call does both
 * jobs. That matters during the alarm: the board has to keep telling the
 * server it is alive (or the phone shows it as offline) while it waits to be
 * cleared, and this way that is a single request every couple of seconds.
 *
 * Returns true when the phone has asked for a reset. The caller decides what
 * to do about it and is responsible for calling backendAckReset().
 */
bool backendSendState(const char* state, bool doorClosed) {

  String body = String("{\"state\":\"") + state +
                "\",\"doorClosed\":" + (doorClosed ? "true" : "false") +
                ",\"failedAttempts\":" + String(failedAttempts) + "}";

  String response;

  int status = backendRequest("POST", "/api/device/state", body, response);

  if (status != 200) return false;

  lastHeartbeat = millis();

  return jsonFieldIsTrue(response, "resetRequested");
}

/*
 * Report a failed attempt. Returns the server's event id, or "" if the
 * report did not get through - in which case there is nothing to hand the
 * camera and the capture is skipped.
 */
String backendReportEvent(
  const char* type,
  const char* reason,
  bool expectImage
) {

  String body = String("{\"type\":\"") + type +
                "\",\"reason\":\"" + reason +
                "\",\"failedAttempts\":" + String(failedAttempts) +
                ",\"expectImage\":" + (expectImage ? "true" : "false") +
                ",\"deviceId\":\"" + DEVICE_ID + "\"}";

  String response;

  int status = backendRequest("POST", "/api/device/events", body, response);

  if (status != 201) {

    Serial.printf("Event report failed (status %d)\n", status);
    return "";
  }

  String eventId = jsonFieldString(response, "eventId");

  Serial.print("Event reported: ");
  Serial.println(eventId);

  return eventId;
}

void backendAckReset() {

  String response;

  int status = backendRequest("POST", "/api/device/commands/ack", "{}", response);

  Serial.printf("Reset acknowledged (status %d)\n", status);
}

//=======================================
// Camera trigger
//
// Fire-and-forget: the camera answers 202 as soon as it has queued the
// capture, then uploads the JPEG to the server itself. We never see the
// image, which is the whole point - an ESP32-S3 has no business buffering a
// 60 KB frame it would only forward.
//=======================================

void triggerCamera(const String& eventId) {

  if (eventId.length() == 0) return;

  if (!wifiConnected()) {

    Serial.println("Camera trigger skipped - no WiFi");
    return;
  }

  HTTPClient http;

  http.setConnectTimeout(CAMERA_TRIGGER_TIMEOUT_MS);
  http.setTimeout(CAMERA_TRIGGER_TIMEOUT_MS);
  http.setReuse(false);

  String url = String(CAMERA_BASE_URL) +
               "/capture?eventId=" + eventId +
               "&key=" + CAMERA_TRIGGER_KEY;

  if (!http.begin(url)) {

    Serial.println("Camera trigger begin failed");
    return;
  }

  int status = http.GET();

  if (status == 200 || status == 202) {

    Serial.println("Camera triggered");

  } else {

    // Not fatal. The event is already flagged as awaiting an image on the
    // server, and a camera running in polling mode will still pick it up.
    Serial.printf("Camera trigger failed (status %d)\n", status);
  }

  http.end();
}

//=======================================
// Ultrasonic Distance
//=======================================

float getDistance() {

  digitalWrite(TRIG_PIN, LOW);
  delayMicroseconds(2);

  digitalWrite(TRIG_PIN, HIGH);
  delayMicroseconds(10);

  digitalWrite(TRIG_PIN, LOW);

  long duration = pulseIn(
    ECHO_PIN,
    HIGH,
    ECHO_TIMEOUT_US
  );

  if (duration == 0) {
    return 999;
  }

  return duration * 0.0343f / 2.0f;
}

//=======================================
// Check Door Status
//=======================================

bool isDoorClosed() {

  return digitalRead(REED_PIN) == REED_CLOSED_STATE;
}

//=======================================
// Move the lock
//=======================================

void lockDoor() {

#if USE_SERVO_ACTUATOR
  doorServo.write(SERVO_LOCKED_ANGLE);
#else
  digitalWrite(RELAY_PIN, RELAY_LOCKED_LEVEL);
#endif

  Serial.println("Lock: LOCKED");

  lcdMessage("Door Locked");

  authorizedOpening = false;

  backendSendState("locked", true);

  delay(1000);
}

void unlockDoor() {

#if USE_SERVO_ACTUATOR
  doorServo.write(SERVO_UNLOCKED_ANGLE);
#else
  digitalWrite(RELAY_PIN, RELAY_UNLOCKED_LEVEL);
#endif

  Serial.println("Lock: UNLOCKED");

  lcdMessage(
    "Access Granted",
    "Door Unlocked"
  );

  authorizedOpening = true;

  backendSendState("unlocked", isDoorClosed());

  beepSuccess();
}

//=======================================
// Wait for Door to Close
//=======================================

void waitForDoorClose() {

  lcdMessage(
    "Door Unlocked",
    "Waiting Close"
  );

  Serial.println("Waiting for door to close...");

  while (!isDoorClosed()) {

    delay(100);
  }

  Serial.println("Door Closed - Magnet Detected");

  beepDetected();

  delay(500);

  lockDoor();
}

//=======================================
// Alarm
//
// The original version of this never returned: three wrong attempts meant a
// power cycle. It now sounds until the phone clears the alert, which is the
// whole reason the mobile client exists. Losing WiFi falls back to the old
// behaviour - it keeps sounding.
//=======================================

void soundAlarmUntilReset() {

  Serial.println("ALARM - waiting for reset from mobile app");

  unsigned long lastPoll  = millis();
  unsigned long lastTone  = 0;
  bool toneOn = false;

  while (true) {

    unsigned long now = millis();

    // 500 ms on, 500 ms off, driven by millis() so the poll below is never
    // starved by a delay().
    if (now - lastTone >= 500) {

      lastTone = now;
      toneOn = !toneOn;

      ledcWriteTone(BUZZER_PIN, toneOn ? 2500 : 0);
    }

    if (now - lastPoll >= RESET_POLL_INTERVAL_MS) {

      lastPoll = now;

      wifiMaintain();

      // Doubles as the heartbeat: without it the server would mark the
      // controller offline after a minute of alarming and the phone would
      // show "door unit offline" next to a live alert.
      if (backendSendState("alarm", isDoorClosed())) {

        ledcWriteTone(BUZZER_PIN, 0);

        backendAckReset();

        failedAttempts = 0;

        Serial.println("Alarm cleared from mobile app");

        lcdMessage(
          "Alarm Cleared",
          "System Ready"
        );

        delay(1500);

        return;
      }
    }

    delay(10);
  }
}

//=======================================
// Lock System
//=======================================

void lockSystem() {

  lcdMessage(
    "SYSTEM LOCKED",
    "3 FAIL ATTEMPTS"
  );

  Serial.println("SYSTEM LOCKED");

  soundAlarmUntilReset();
}

//=======================================
// Access Denied
//
// This is the hinge of the whole feature: increment, report, photograph,
// and escalate to the alarm on the third strike.
//=======================================

void denyAccess(const char* reason) {

  failedAttempts++;

  lcdMessage(
    reason,
    "Access Denied"
  );

  Serial.println(reason);
  Serial.println("Access Denied");

  bool lockout = failedAttempts >= MAX_ATTEMPTS;

  // Report before the alarm starts, so the phone gets the notification at the
  // same moment the buzzer goes off rather than after it is silenced.
  String eventId = backendReportEvent(
    lockout ? "lockout" : "wrong-attempt",
    reason,
    true
  );

  triggerCamera(eventId);

  delay(2000);

  if (lockout) {

    lockSystem();
  }
}

//=======================================
// PIN Verification
//=======================================

int verifyPIN() {

  char enteredPIN[PIN_LENGTH + 1] = {0};

  uint8_t idx = 0;

  lcdMessage("Enter PIN");

  lcd.setCursor(0, 1);

  unsigned long startTime = millis();

  while (idx < PIN_LENGTH) {

    if (millis() - startTime > PIN_ENTRY_TIMEOUT_MS) {

      Serial.println("PIN entry timed out");

      return -1;
    }

    char key = keypad.getKey();

    if (key && key >= '0' && key <= '9') {

      enteredPIN[idx++] = key;

      lcd.print("*");

      Serial.print("*");

      beepDetected();
    }
  }

  enteredPIN[PIN_LENGTH] = '\0';

  Serial.println();

  if (
    strncmp(
      enteredPIN,
      CORRECT_PIN,
      PIN_LENGTH
    ) == 0
  ) {

    Serial.println("PIN Correct");

    beepSuccess();

    return 1;
  }

  Serial.println("Wrong PIN");

  beepError();

  return 0;
}

//=======================================
// RFID Verification
//=======================================

int verifyRFID() {

  lcdMessage("Scan RFID");

  Serial.println("Waiting RFID...");

  unsigned long startTime = millis();

  while (!rfid.PICC_IsNewCardPresent()) {

    if (
      millis() - startTime >
      RFID_SCAN_TIMEOUT_MS
    ) {

      Serial.println("RFID scan timed out");

      return -1;
    }

    delay(20);
  }

  while (!rfid.PICC_ReadCardSerial()) {

    if (
      millis() - startTime >
      RFID_SCAN_TIMEOUT_MS
    ) {

      Serial.println("RFID scan timed out");

      return -1;
    }

    delay(20);
  }

  Serial.print("UID: ");

  for (
    byte i = 0;
    i < rfid.uid.size;
    i++
  ) {

    Serial.print(
      rfid.uid.uidByte[i],
      HEX
    );

    Serial.print(" ");
  }

  Serial.println();

  bool authorized =
    (rfid.uid.size == 4) &&
    (
      memcmp(
        rfid.uid.uidByte,
        authorizedUID,
        4
      ) == 0
    );

  rfid.PICC_HaltA();
  rfid.PCD_StopCrypto1();

  if (authorized) {

    Serial.println("RFID Accepted");

    beepSuccess();

  } else {

    Serial.println("RFID Rejected");

    beepError();
  }

  return authorized ? 1 : 0;
}

//=======================================
// SETUP
//=======================================

void setup() {

  Serial.begin(115200);

  // LCD I2C
  Wire.begin(8, 9);

  // RFID SPI
  SPI.begin(
    12,  // SCK
    13,  // MISO
    11,  // MOSI
    10   // SS
  );

  rfid.PCD_Init();

  // LCD
  lcd.init();
  lcd.backlight();

  // Reed switch
  pinMode(
    REED_PIN,
    INPUT
  );

  // Ultrasonic
  pinMode(
    TRIG_PIN,
    OUTPUT
  );

  pinMode(
    ECHO_PIN,
    INPUT
  );

  // Buzzer
  ledcAttach(
    BUZZER_PIN,
    2000,
    8
  );

  ledcWriteTone(
    BUZZER_PIN,
    0
  );

  // Lock actuator
#if USE_SERVO_ACTUATOR
  doorServo.setPeriodHertz(50);

  doorServo.attach(
    SERVO_PIN,
    500,
    2400
  );

  doorServo.write(
    SERVO_LOCKED_ANGLE
  );
#else
  pinMode(RELAY_PIN, OUTPUT);
  digitalWrite(RELAY_PIN, RELAY_LOCKED_LEVEL);
#endif

  lcdMessage(
    "Door Security",
    "Connecting WiFi"
  );

  wifiConnect(WIFI_CONNECT_TIMEOUT_MS);

  // First heartbeat doubles as a check that the server is reachable, and
  // picks up a reset that was requested while this board was off.
  if (backendSendState("locked", isDoorClosed())) {

    Serial.println("A reset was pending at boot - acknowledging");

    failedAttempts = 0;
    backendAckReset();
  }

  lcdMessage(
    "Door Security",
    wifiConnected() ? "System Ready" : "Ready (offline)"
  );

  Serial.println(
    "System Ready"
  );

  delay(2000);
}

//=======================================
// LOOP
//=======================================

void loop() {

  //=====================================
  // Network housekeeping
  //=====================================

  wifiMaintain();

  if (millis() - lastHeartbeat >= HEARTBEAT_INTERVAL_MS) {

    // lastHeartbeat is updated inside on success; set it here too so a failed
    // request retries at the same interval instead of on every loop pass.
    lastHeartbeat = millis();

    // The actuator is always locked on this path - the unlock sequence never
    // returns to loop() until the door is shut and relocked - so report the
    // lock as locked and let doorClosed carry the physical door position.
    if (backendSendState("locked", isDoorClosed())) {

      Serial.println("Reset requested - clearing failed attempts");

      failedAttempts = 0;
      backendAckReset();
    }
  }

  //=====================================
  // If door is currently closed
  //=====================================

  if (isDoorClosed()) {

    // Door is shut again, so arm the forced-entry check for the next opening.
    // Without this the latch below would only ever fire once per boot.
    authorizedOpening = false;

    // Check for person
    float distance = getDistance();

    if (
      distance > DETECT_DISTANCE_CM
    ) {

      lcd.clear();

      lcd.setCursor(0, 0);
      lcd.print("Waiting Person");

      lcd.setCursor(0, 1);
      lcd.print("Dist:");

      lcd.print((int)distance);

      lcd.print(" cm");

      delay(500);

      return;
    }

    //===================================
    // Person detected
    //===================================

    Serial.println(
      "Person Detected"
    );

    beepDetected();

    lcdMessage(
      "Person Found",
      "Enter PIN"
    );

    delay(1000);

    //===================================
    // PIN
    //===================================

    int pinResult = verifyPIN();

    if (pinResult == -1) {

      lcdMessage(
        "No Input",
        "Returning..."
      );

      delay(1500);

      return;
    }

    if (pinResult == 0) {

      denyAccess(
        "Wrong PIN"
      );

      return;
    }

    lcdMessage(
      "PIN Correct"
    );

    delay(1000);

    //===================================
    // RFID
    //===================================

    int rfidResult =
      verifyRFID();

    if (rfidResult == -1) {

      lcdMessage(
        "No Card",
        "Returning..."
      );

      delay(1500);

      return;
    }

    if (rfidResult == 0) {

      denyAccess(
        "Invalid RFID"
      );

      return;
    }

    //===================================
    // ACCESS GRANTED
    //===================================

    failedAttempts = 0;

    unlockDoor();

    //===================================
    // Keep the lock open
    // until the door closes
    //===================================

    waitForDoorClose();

    lcdMessage(
      "Waiting Person",
      "System Ready"
    );

    delay(1000);

    return;
  }

  //=====================================
  // Door is open
  //=====================================

#if ENABLE_FORCED_DOOR_EVENT

  // Open, but we never unlocked it. Treat that as a forced entry: report it
  // and photograph whoever is standing there, once per opening.
  if (!authorizedOpening) {

    authorizedOpening = true;  // latch, so this fires once per opening

    Serial.println("Door opened without an unlock");

    String eventId = backendReportEvent(
      "door-forced",
      "Door opened while locked",
      true
    );

    triggerCamera(eventId);

    beepError();
  }

#endif

  lcdMessage(
    "Door Open",
    "Close Door"
  );

  delay(300);
}
