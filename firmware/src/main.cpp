#include <Arduino.h>
#include <ArduinoJson.h>
#include <HTTPClient.h>
#include <WiFi.h>
#include <WiFiClientSecure.h>
#include <mbedtls/base64.h>
#include <new>

#define MINIZ_NO_ZLIB_COMPATIBLE_NAMES
#include <rom/miniz.h>

#include "driver.h"
#include <TFT_eSPI.h>

#if __has_include("secrets.h")
#include "secrets.h"
#else
#include "secrets.example.h"
#endif

// -------------------- Hardware Constants --------------------
static constexpr uint8_t PIN_KEY1 = 2;    // Rotate / Force Sync
static constexpr uint8_t PIN_KEY2 = 3;    // Clear White
static constexpr uint8_t PIN_KEY3 = 5;    // Built-in Test Showcase
static constexpr uint8_t PIN_BAT_ADC = 1; // Battery divider ADC
static constexpr uint8_t PIN_BAT_EN = 6;  // Battery divider enable
static constexpr size_t FRAMEBUFFER_BYTES =
    (1200 * 1600) / 2; // 960,000 bytes (4bpp)

// Zero-initialized static storage for EPaper (fixes upstream Seeed_GFX
// uninitialized _grayLevel bug)
alignas(EPaper) static uint8_t epdStorage[sizeof(EPaper)];
static EPaper *epd = nullptr;

  // -------------------- Runtime & Config State --------------------
  struct DeviceConfig {
    String mount = "landscape_left";
    String mode = "realtime"; // "realtime" (SSE) or "interval" (periodic poll)
    uint32_t pollIntervalSec = 900;
    bool ledEnabled = true;
  };

  static DeviceConfig cfg;
  static uint8_t localShowcaseRotation =
      3; // 3 = Landscape right-side-up when FPC ribbon is on the Left!
  static String displayedImageId = "";
  static uint64_t lastCommandNonce = 0;
  static bool credentialsConfigured = false;

  // Firebase Auth & SSE State
  static String fbIdToken = "";
  static String fbRefreshToken = "";
  static uint32_t tokenAcquiredMs = 0;
  static constexpr uint32_t TOKEN_REFRESH_INTERVAL_MS =
      50UL * 60UL * 1000UL; // 50 minutes

  static WiFiClientSecure sseClient;
  static String sseRedirectHost = "";
  static bool sseConnected = false;
  static uint32_t lastSseActivityMs = 0;
  static uint32_t lastReconnectAttemptMs = 0;
  static uint32_t lastIntervalPollMs = 0;
  static uint32_t lastTelemetryMs = 0;
  static String currentSseEvent = "";

  // -------------------- Forward Declarations --------------------
  void renderSpectra6Showcase();
  void clearPanelWhite();
  bool syncControlNodeOnce();
  void reportTelemetry(const char *statusText);

  // -------------------- Helpers --------------------
  void setStatusLed(bool on) {
    if (!cfg.ledEnabled && on)
      return;
    digitalWrite(LED_BUILTIN,
                 on ? LOW : HIGH); // XIAO ESP32-S3 user LED is active-low
  }

  float readBatteryVoltage() {
    digitalWrite(PIN_BAT_EN, HIGH);
    delay(5);
    uint32_t mv = analogReadMilliVolts(PIN_BAT_ADC);
    digitalWrite(PIN_BAT_EN, LOW);
    return (mv * 2.0f) / 1000.0f;
  }

  bool areCredentialsConfigured() {
    String ssid = WIFI_SSID;
    String apiKey = FIREBASE_API_KEY;
    String dbUrl = FIREBASE_DATABASE_URL;
    return ssid.length() > 0 && !ssid.startsWith("YOUR_") &&
           apiKey.length() > 0 && !apiKey.startsWith("YOUR_") &&
           dbUrl.startsWith("https://") && dbUrl.indexOf("YOUR_PROJECT_ID") < 0;
  }

  String cleanDbBaseUrl() {
    String u = FIREBASE_DATABASE_URL;
    while (u.endsWith("/"))
      u.remove(u.length() - 1);
    return u;
  }

  void parseUrlHostAndPath(const String &url, String &hostOut,
                           String &pathOut) {
    int schemeEnd = url.indexOf("://");
    int hostStart = (schemeEnd >= 0) ? schemeEnd + 3 : 0;
    int pathStart = url.indexOf('/', hostStart);
    if (pathStart < 0) {
      hostOut = url.substring(hostStart);
      pathOut = "/";
    } else {
      hostOut = url.substring(hostStart, pathStart);
      pathOut = url.substring(pathStart);
    }
  }

  void printDiagnostics() {
    Serial.println("\n====================================================");
    Serial.println("  XIAO EE02 - 13.3\" Spectra 6 Firebase Frame");
    Serial.println("====================================================");
    Serial.printf("Chip / Flash   : %s (%lu KB Flash)\n",
                  ESP.getChipModel(), (unsigned long)(ESP.getFlashChipSize() / 1024));
    Serial.printf("Internal Heap  : %lu / %lu bytes free\n",
                  (unsigned long)ESP.getFreeHeap(), (unsigned long)ESP.getHeapSize());
    Serial.printf("OPI PSRAM      : %lu / %lu bytes free\n",
                  (unsigned long)ESP.getFreePsram(), (unsigned long)ESP.getPsramSize());
    Serial.printf("Battery / Rail : %.2f V\n", readBatteryVoltage());
      Serial.printf("Wi-Fi Status   : %s", WiFi.status() == WL_CONNECTED
                                               ? "CONNECTED ("
                                               : "DISCONNECTED");
      if (WiFi.status() == WL_CONNECTED) {
        Serial.printf("%s, %d dBm)\n", WiFi.localIP().toString().c_str(),
                      WiFi.RSSI());
      } else {
        Serial.println();
      }
      Serial.printf("Firebase Sync  : mode=%s | sse=%s | activeImage=%s\n",
                    cfg.mode.c_str(), sseConnected ? "OPEN" : "CLOSED",
                    displayedImageId.length() ? displayedImageId.c_str()
                                              : "(none)");
      Serial.println("Buttons        : KEY1=Force Sync/Rotate | KEY2=Clear "
                     "White | KEY3=Test Pattern");
      Serial.println("Serial Cmds    : [f]=Force Sync [t]=Test Pattern "
                     "[w]=Clear White [i]=Info");
      Serial.println("====================================================\n");
}

// -------------------- Wi-Fi & Firebase Auth --------------------
bool ensureWiFiConnected(uint32_t timeoutMs = 15000) {
      if (WiFi.status() == WL_CONNECTED)
        return true;

      Serial.printf("[WIFI] Connecting to '%s'...", WIFI_SSID);
      WiFi.mode(WIFI_STA);
      WiFi.setSleep(
          false); // Faster SSE response & cleaner large HTTPS transfers
      WiFi.begin(WIFI_SSID, WIFI_PASSWORD);

      uint32_t t0 = millis();
      while (WiFi.status() != WL_CONNECTED && (millis() - t0 < timeoutMs)) {
        delay(250);
        Serial.print(".");
      }
      Serial.println();

      if (WiFi.status() == WL_CONNECTED) {
        Serial.printf("[WIFI] Connected! IP=%s RSSI=%d dBm\n",
                      WiFi.localIP().toString().c_str(), WiFi.RSSI());
        return true;
      }
      Serial.println("[WIFI] Connection timed out (check 2.4GHz SSID/password "
                     "& U.FL antenna).");
      return false;
}

bool firebaseSignIn() {
      if (!ensureWiFiConnected())
        return false;

      WiFiClientSecure client;
      client.setInsecure();
      HTTPClient http;

      String url = String("https://identitytoolkit.googleapis.com/v1/"
                          "accounts:signInWithPassword?key=") +
                   FIREBASE_API_KEY;
      if (!http.begin(client, url))
        return false;
      http.addHeader("Content-Type", "application/json");

      JsonDocument reqDoc;
      reqDoc["email"] = FIREBASE_DEVICE_EMAIL;
      reqDoc["password"] = FIREBASE_DEVICE_PASSWORD;
      reqDoc["returnSecureToken"] = true;
      String reqBody;
      serializeJson(reqDoc, reqBody);

      Serial.printf("[AUTH] Signing in to Firebase as %s...\n",
                    FIREBASE_DEVICE_EMAIL);
      int code = http.POST(reqBody);
      String resp = http.getString();
      http.end();

      if (code != 200) {
        Serial.printf("[AUTH] Sign-in failed (HTTP %d): %s\n", code,
                      resp.c_str());
        return false;
      }

      JsonDocument respDoc;
      if (deserializeJson(respDoc, resp))
        return false;

      fbIdToken = respDoc["idToken"].as<String>();
      fbRefreshToken = respDoc["refreshToken"].as<String>();
      tokenAcquiredMs = millis();
      Serial.println("[AUTH] Firebase ID token acquired!");
      return fbIdToken.length() > 0;
}

bool firebaseRefreshIdToken() {
      if (fbRefreshToken.length() == 0)
        return firebaseSignIn();
      if (!ensureWiFiConnected())
        return false;

      WiFiClientSecure client;
      client.setInsecure();
      HTTPClient http;

      String url = String("https://securetoken.googleapis.com/v1/token?key=") +
                   FIREBASE_API_KEY;
      if (!http.begin(client, url))
        return false;
      http.addHeader("Content-Type", "application/x-www-form-urlencoded");

      String body = "grant_type=refresh_token&refresh_token=" + fbRefreshToken;
      int code = http.POST(body);
      String resp = http.getString();
      http.end();

      if (code != 200) {
        Serial.printf(
            "[AUTH] Token refresh HTTP %d, falling back to full sign-in...\n",
            code);
        return firebaseSignIn();
      }

      JsonDocument doc;
      if (deserializeJson(doc, resp))
        return false;
      fbIdToken = doc["id_token"].as<String>();
      fbRefreshToken = doc["refresh_token"].as<String>();
      tokenAcquiredMs = millis();
      Serial.println("[AUTH] Refreshed Firebase ID token.");
      return fbIdToken.length() > 0;
}

bool ensureValidToken() {
      if (fbIdToken.length() == 0)
        return firebaseSignIn();
      if (millis() - tokenAcquiredMs >= TOKEN_REFRESH_INTERVAL_MS) {
        return firebaseRefreshIdToken();
      }
      return true;
}

// -------------------- Telemetry Reporting --------------------
void reportTelemetry(const char *statusText) {
      if (!credentialsConfigured || WiFi.status() != WL_CONNECTED ||
          fbIdToken.length() == 0)
        return;

      WiFiClientSecure client;
      client.setInsecure();
      HTTPClient http;
      http.setFollowRedirects(HTTPC_FORCE_FOLLOW_REDIRECTS);

      String url = cleanDbBaseUrl() + "/devices/" + FIREBASE_DEVICE_ID +
                   "/telemetry.json?auth=" + fbIdToken;
      if (!http.begin(client, url))
        return;
      http.addHeader("Content-Type", "application/json");

      JsonDocument doc;
      doc["status"] = statusText;
      doc["batteryV"] = serialized(String(readBatteryVoltage(), 2));
      doc["rssi"] = WiFi.RSSI();
      doc["freePsramKb"] = ESP.getFreePsram() / 1024;
      doc["activeImageId"] = displayedImageId;
      doc["uptimeSec"] = millis() / 1000;

      String payload;
      serializeJson(doc, payload);
      http.PATCH(payload);
      http.end();
      lastTelemetryMs = millis();
}

// -------------------- Fast PSRAM Image Download + ROM Zlib Decompress --------------------
bool downloadAndDisplayCurrentImage(const String &targetImageId) {
      if (!ensureValidToken())
        return false;

      Serial.printf("[IMG] Downloading compressed 4bpp frame '%s'...\n",
                    targetImageId.c_str());
      reportTelemetry("Downloading image...");
      setStatusLed(true);

      WiFiClientSecure client;
      client.setInsecure();
      HTTPClient http;
      http.setFollowRedirects(HTTPC_FORCE_FOLLOW_REDIRECTS);
      http.setTimeout(25000);

      // Fetch ONLY the raw quoted Base64 string node
      // (/images/current/zlibB64.json)
      String url =
          cleanDbBaseUrl() + "/images/current/zlibB64.json?auth=" + fbIdToken;
      if (!http.begin(client, url)) {
        setStatusLed(false);
        return false;
      }

      uint32_t tNet = millis();
      int code = http.GET();
      if (code != 200) {
        Serial.printf("[IMG] HTTP GET failed (%d)\n", code);
        http.end();
        setStatusLed(false);
        reportTelemetry("Download error");
        return false;
      }

      int contentLen = http.getSize();
      size_t cap = (contentLen > 0) ? (size_t)(contentLen + 16) : (640 * 1024);
      uint8_t *b64Buf = (uint8_t *)ps_malloc(cap);
      if (!b64Buf) {
        Serial.println("[IMG] PSRAM alloc failed for Base64 download buffer!");
        http.end();
        setStatusLed(false);
        return false;
      }

      WiFiClient *stream = http.getStreamPtr();
      size_t totalRead = 0;
      uint32_t lastByteMs = millis();

      while (http.connected() &&
             (contentLen < 0 || (int)totalRead < contentLen)) {
        size_t avail = stream->available();
        if (avail > 0) {
          if (totalRead + avail >= cap) {
            size_t newCap = cap + 256 * 1024;
            uint8_t *grown = (uint8_t *)ps_realloc(b64Buf, newCap);
            if (!grown)
              break;
            b64Buf = grown;
            cap = newCap;
          }
          int r = stream->readBytes(b64Buf + totalRead, avail);
          if (r > 0) {
            totalRead += (size_t)r;
            lastByteMs = millis();
          }
        } else {
          if (millis() - lastByteMs > 10000)
            break;
          delay(2);
        }
      }
      http.end();

      Serial.printf("[IMG] Downloaded %u bytes in %lu ms\n",
                    (unsigned)totalRead, (unsigned long)(millis() - tNet));

      if (totalRead < 16 || strncmp((const char *)b64Buf, "null", 4) == 0) {
        Serial.println("[IMG] Empty or null image payload in /images/current.");
        free(b64Buf);
        setStatusLed(false);
        return false;
      }

      // Strip surrounding JSON quotes "..." and trailing whitespace
      size_t startIdx = 0;
      size_t endIdx = totalRead;
      while (startIdx < endIdx &&
             (b64Buf[startIdx] == '"' || b64Buf[startIdx] == ' ' ||
              b64Buf[startIdx] == '\n')) {
        startIdx++;
      }
      while (endIdx > startIdx &&
             (b64Buf[endIdx - 1] == '"' || b64Buf[endIdx - 1] == ' ' ||
              b64Buf[endIdx - 1] == '\r' || b64Buf[endIdx - 1] == '\n')) {
        endIdx--;
      }
      size_t b64Len = endIdx - startIdx;

      // 1. Base64 decode into PSRAM
      uint32_t tDecode = millis();
      size_t maxDecoded = (b64Len * 3) / 4 + 16;
      uint8_t *zlibBuf = (uint8_t *)ps_malloc(maxDecoded);
      if (!zlibBuf) {
        free(b64Buf);
        setStatusLed(false);
        return false;
      }

      size_t zlibLen = 0;
      int b64Err = mbedtls_base64_decode(zlibBuf, maxDecoded, &zlibLen,
                                         b64Buf + startIdx, b64Len);
      free(b64Buf);

      if (b64Err != 0 || zlibLen == 0) {
        Serial.printf("[IMG] Base64 decode error (%d)\n", b64Err);
        free(zlibBuf);
        setStatusLed(false);
        reportTelemetry("Decode error");
        return false;
      }

      // 2. Hardware ROM miniz inflate directly into EPaper's 960,000-byte PSRAM
      // framebuffer!
      tinfl_decompressor *decomp =
          (tinfl_decompressor *)ps_calloc(1, sizeof(tinfl_decompressor));
      if (!decomp) {
        free(zlibBuf);
        setStatusLed(false);
        return false;
      }
      tinfl_init(decomp);

      epd->setRotation(0); // Native 1200x1600 buffer mode (orientation
                           // pre-packed by Web Studio)
      uint8_t *fbPtr = (uint8_t *)epd->getPointer();
      size_t inBytes = zlibLen;
      size_t outBytes = FRAMEBUFFER_BYTES;

      tinfl_status st =
          tinfl_decompress(decomp, zlibBuf, &inBytes, fbPtr, fbPtr, &outBytes,
                           TINFL_FLAG_PARSE_ZLIB_HEADER |
                               TINFL_FLAG_USING_NON_WRAPPING_OUTPUT_BUF |
                               TINFL_FLAG_COMPUTE_ADLER32);

      free(decomp);
      free(zlibBuf);

      if (st != TINFL_STATUS_DONE || outBytes != FRAMEBUFFER_BYTES) {
        Serial.printf(
            "[IMG] Zlib inflate failed (status=%d, outBytes=%u, expected=%u)\n",
            (int)st, (unsigned)outBytes, (unsigned)FRAMEBUFFER_BYTES);
        setStatusLed(false);
        reportTelemetry("Inflate error");
        return false;
      }

      Serial.printf("[IMG] Decoded + inflated %u -> %u bytes in %lu ms! "
                    "Refreshing panel (~30s)...\n",
                    (unsigned)zlibLen, (unsigned)outBytes,
                    (unsigned long)(millis() - tDecode));

      reportTelemetry("Refreshing e-ink (~30s)...");
      uint32_t tRefresh = millis();
      epd->update();
      Serial.printf("[IMG] Panel refresh complete in %.1f s!\n",
                    (millis() - tRefresh) / 1000.0f);

      displayedImageId = targetImageId;
      setStatusLed(false);
      reportTelemetry("Idle (Up to date)");
      return true;
}

// -------------------- Apply Control State (Config + Commands + Image Trigger) --------------------
void applyControlJson(JsonVariantConst ctrl) {
      if (ctrl.isNull() || !ctrl.is<JsonObjectConst>())
        return;

      JsonVariantConst c = ctrl["config"];
      if (c.is<JsonObjectConst>()) {
        if (c["mount"].is<const char *>())
          cfg.mount = c["mount"].as<String>();
        if (c["mode"].is<const char *>()) {
          String newMode = c["mode"].as<String>();
          if (newMode != cfg.mode) {
            Serial.printf("[CFG] Sync mode changed: %s -> %s\n",
                          cfg.mode.c_str(), newMode.c_str());
            cfg.mode = newMode;
            if (cfg.mode != "realtime" && sseConnected) {
              sseClient.stop();
              sseConnected = false;
            }
          }
        }
        if (c["pollIntervalSec"].is<uint32_t>()) {
          cfg.pollIntervalSec =
              max<uint32_t>(30, c["pollIntervalSec"].as<uint32_t>());
        }
        if (c["ledEnabled"].is<bool>()) {
          cfg.ledEnabled = c["ledEnabled"].as<bool>();
          if (!cfg.ledEnabled)
            digitalWrite(LED_BUILTIN, HIGH);
        }
      }

      // Check one-shot remote commands (guarded by commandNonce)
      uint64_t nonce = ctrl["commandNonce"] | 0ULL;
      String cmd = ctrl["command"] | "none";
      if (nonce != 0 && nonce != lastCommandNonce && cmd != "none") {
        lastCommandNonce = nonce;
        Serial.printf("[CMD] Executing remote command '%s' (nonce=%llu)\n",
                      cmd.c_str(), nonce);
        if (cmd == "clear_white") {
          reportTelemetry("Clearing white (~30s)...");
          clearPanelWhite();
          reportTelemetry("Idle (Cleared white)");
          return;
        } else if (cmd == "test_pattern") {
          reportTelemetry("Drawing test pattern (~30s)...");
          renderSpectra6Showcase();
          reportTelemetry("Idle (Test pattern)");
          return;
        }
      } else if (nonce != 0) {
        lastCommandNonce = nonce;
      }

      // Check if active imageId changed
      String incomingId = ctrl["imageId"] | "";
      if (incomingId.length() > 0 && incomingId != displayedImageId) {
        downloadAndDisplayCurrentImage(incomingId);
      }
}

bool syncControlNodeOnce() {
      if (!ensureValidToken())
        return false;

      WiFiClientSecure client;
      client.setInsecure();
      HTTPClient http;
      http.setFollowRedirects(HTTPC_FORCE_FOLLOW_REDIRECTS);

      String url = cleanDbBaseUrl() + "/devices/" + FIREBASE_DEVICE_ID +
                   "/control.json?auth=" + fbIdToken;
      if (!http.begin(client, url))
        return false;

      int code = http.GET();
      String body = http.getString();
      http.end();

      if (code == 401) {
        fbIdToken = "";
        return false;
      }
      if (code != 200 || body == "null")
        return true;

      JsonDocument doc;
      if (!deserializeJson(doc, body)) {
        applyControlJson(doc.as<JsonVariantConst>());
      }
      return true;
}

// -------------------- Firebase Realtime SSE Stream Engine --------------------
bool openSseStream() {
      if (!ensureValidToken())
        return false;

      sseClient.stop();
      sseConnected = false;

      String baseHost, basePath;
      parseUrlHostAndPath(cleanDbBaseUrl(), baseHost, basePath);
      String targetHost = sseRedirectHost.length() ? sseRedirectHost : baseHost;
      String path = "/devices/" + String(FIREBASE_DEVICE_ID) +
                    "/control.json?auth=" + fbIdToken;

      for (int hop = 0; hop < 3; hop++) {
        sseClient.setInsecure();
        sseClient.setTimeout(15);
        Serial.printf("[SSE] Connecting to %s...\n", targetHost.c_str());

        if (!sseClient.connect(targetHost.c_str(), 443)) {
          Serial.println("[SSE] TLS socket connection failed.");
          sseRedirectHost = "";
          return false;
        }

        sseClient.printf("GET %s HTTP/1.1\r\n"
                         "Host: %s\r\n"
                         "Accept: text/event-stream\r\n"
                         "Cache-Control: no-cache\r\n"
                         "Connection: keep-alive\r\n\r\n",
                         path.c_str(), targetHost.c_str());

        uint32_t tWait = millis();
        while (!sseClient.available() && sseClient.connected() &&
               (millis() - tWait < 8000)) {
          delay(10);
        }
        if (!sseClient.available()) {
          sseClient.stop();
          return false;
        }

        String statusLine = sseClient.readStringUntil('\n');
        statusLine.trim();

        int httpCode = 0;
        if (statusLine.startsWith("HTTP/1.")) {
          httpCode = statusLine.substring(9, 12).toInt();
        }

        String redirectLocation = "";
        while (sseClient.connected()) {
          String hdr = sseClient.readStringUntil('\n');
          hdr.trim();
          if (hdr.length() == 0)
            break;
          if (hdr.startsWith("Location:") || hdr.startsWith("location:")) {
            redirectLocation = hdr.substring(9);
            redirectLocation.trim();
          }
        }

        if (httpCode == 200) {
          sseConnected = true;
          lastSseActivityMs = millis();
          currentSseEvent = "";
          Serial.println("[SSE] Realtime Firebase listener ACTIVE! Waiting for "
                         "instant updates...");
          reportTelemetry("Listening (Realtime)");
          return true;
        } else if ((httpCode == 307 || httpCode == 302 || httpCode == 301) &&
                   redirectLocation.length() > 0) {
          String newHost, newPath;
          parseUrlHostAndPath(redirectLocation, newHost, newPath);
          sseRedirectHost = newHost;
          targetHost = newHost;
          path = newPath;
          sseClient.stop();
          continue;
        } else if (httpCode == 401) {
          Serial.println("[SSE] HTTP 401 Unauthorized -> refreshing token...");
          sseClient.stop();
          fbIdToken = "";
          return false;
        } else {
          Serial.printf("[SSE] Unexpected HTTP status: %s\n",
                        statusLine.c_str());
          sseClient.stop();
          return false;
        }
      }
      return false;
}

void pollSseStream() {
      if (!sseConnected)
        return;

      if (!sseClient.connected() || (millis() - lastSseActivityMs > 75000)) {
        Serial.println("[SSE] Stream disconnected or keep-alive timed out; "
                       "reconnecting...");
        sseClient.stop();
        sseConnected = false;
        return;
      }

      // Proactively refresh token before 60-minute expiry
      if (millis() - tokenAcquiredMs >= TOKEN_REFRESH_INTERVAL_MS) {
        Serial.println("[SSE] Refreshing Firebase token cleanly...");
        sseClient.stop();
        sseConnected = false;
        firebaseRefreshIdToken();
        return;
      }

      while (sseClient.available()) {
        String line = sseClient.readStringUntil('\n');
        line.trim();
        lastSseActivityMs = millis();

        if (line.length() == 0)
          continue;

        if (line.startsWith("event:")) {
          currentSseEvent = line.substring(6);
          currentSseEvent.trim();
        } else if (line.startsWith("data:")) {
          String jsonStr = line.substring(5);
          jsonStr.trim();

          if (currentSseEvent == "keep-alive") {
            continue;
          } else if (currentSseEvent == "auth_revoked" ||
                     currentSseEvent == "cancel") {
            Serial.printf("[SSE] Event '%s' -> re-authenticating\n",
                          currentSseEvent.c_str());
            sseClient.stop();
            sseConnected = false;
            fbIdToken = "";
            return;
          } else if (currentSseEvent == "put" || currentSseEvent == "patch") {
            JsonDocument evDoc;
            if (!deserializeJson(evDoc, jsonStr)) {
              String evPath = evDoc["path"] | "/";
              if (currentSseEvent == "put" && evPath == "/") {
                applyControlJson(evDoc["data"]);
              } else {
                // Sub-path update or patch: fetch full ~300B control node for
                // guaranteed consistency
                syncControlNodeOnce();
              }
            }
          }
        }
      }
}

// -------------------- Built-in Offline Hardware Test Pattern (Font 2 = 100% Rotation-Safe!) --------------------
struct PaletteEntry {
      uint8_t tftColor;
      const char *name;
      int16_t r, g, b;
};

static const PaletteEntry SPECTRA6_PALETTE[6] = {
    {TFT_BLACK,  "BLACK",   25,  30,  33},
    {TFT_WHITE,  "WHITE",  232, 232, 226},
    {TFT_RED,    "RED",    178,  19,  24},
    {TFT_YELLOW, "YELLOW", 239, 222,  68},
    {TFT_GREEN,  "GREEN",   18,  95,  32},
    {TFT_BLUE,   "BLUE",    33,  87, 186},
};

void fillCheckerboard(int32_t x, int32_t y, int32_t w, int32_t h, uint8_t c1, uint8_t c2) {
      for (int32_t py = y; py < y + h; py++) {
        for (int32_t px = x; px < x + w; px++) {
          epd->drawPixel(px, py, ((px + py) & 1) ? c1 : c2);
        }
      }
}

void hsvToRgb(int h, int s, int v, int16_t &r, int16_t &g, int16_t &b) {
      int region = h / 60;
      int rem = (h - (region * 60)) * 255 / 60;
      int p = (v * (255 - s)) >> 8;
      int q = (v * (255 - ((s * rem) >> 8))) >> 8;
      int t = (v * (255 - ((s * (255 - rem)) >> 8))) >> 8;
      switch (region % 6) {
      case 0:
        r = v;
        g = t;
        b = p;
        break;
      case 1:
        r = q;
        g = v;
        b = p;
        break;
      case 2:
        r = p;
        g = v;
        b = t;
        break;
      case 3:
        r = p;
        g = q;
        b = v;
        break;
      case 4:
        r = t;
        g = p;
        b = v;
        break;
      default:
        r = v;
        g = p;
        b = q;
        break;
      }
}

uint8_t findClosestSpectraColor(int16_t r, int16_t g, int16_t b) {
      uint8_t bestIdx = 1;
      int32_t bestDist = INT32_MAX;
      for (uint8_t i = 0; i < 6; i++) {
        int32_t dr = r - SPECTRA6_PALETTE[i].r;
        int32_t dg = g - SPECTRA6_PALETTE[i].g;
        int32_t db = b - SPECTRA6_PALETTE[i].b;
        int32_t dist = 3 * dr * dr + 4 * dg * dg + 2 * db * db;
        if (dist < bestDist) {
          bestDist = dist;
          bestIdx = i;
        }
      }
      return bestIdx;
}

void drawFloydSteinbergSpectrum(int32_t x0, int32_t y0, int32_t w, int32_t h) {
      size_t rowBytes = (size_t)(w + 2) * 3 * sizeof(int16_t);
      int16_t *errCur = (int16_t *)ps_calloc(1, rowBytes);
      int16_t *errNxt = (int16_t *)ps_calloc(1, rowBytes);
      if (!errCur || !errNxt) {
        free(errCur);
        free(errNxt);
        return;
      }

      for (int32_t y = 0; y < h; y++) {
        memset(errNxt, 0, rowBytes);
        int sat = (y < h / 2) ? (120 + (y * 135) / (h / 2)) : 255;
        int val = (y < h / 2) ? 245 : (245 - ((y - h / 2) * 180) / (h / 2));

        for (int32_t x = 0; x < w; x++) {
          int16_t r, g, b;
          hsvToRgb((x * 360) / w, sat, val, r, g, b);
          int idx = (x + 1) * 3;
          r = constrain(r + (errCur[idx + 0] >> 4), 0, 255);
          g = constrain(g + (errCur[idx + 1] >> 4), 0, 255);
          b = constrain(b + (errCur[idx + 2] >> 4), 0, 255);

          uint8_t pIdx = findClosestSpectraColor(r, g, b);
          epd->drawPixel(x0 + x, y0 + y, SPECTRA6_PALETTE[pIdx].tftColor);

          int16_t er = r - SPECTRA6_PALETTE[pIdx].r;
          int16_t eg = g - SPECTRA6_PALETTE[pIdx].g;
          int16_t eb = b - SPECTRA6_PALETTE[pIdx].b;
          errCur[idx + 3] += er * 7;
          errCur[idx + 4] += eg * 7;
          errCur[idx + 5] += eb * 7;
          errNxt[idx - 3] += er * 3;
          errNxt[idx - 2] += eg * 3;
          errNxt[idx - 1] += eb * 3;
          errNxt[idx + 0] += er * 5;
          errNxt[idx + 1] += eg * 5;
          errNxt[idx + 2] += eb * 5;
          errNxt[idx + 3] += er * 1;
          errNxt[idx + 4] += eg * 1;
          errNxt[idx + 5] += eb * 1;
        }
        int16_t *tmp = errCur;
        errCur = errNxt;
        errNxt = tmp;
      }
      free(errCur);
      free(errNxt);
}

void renderSpectra6Showcase() {
      if (!epd || !epd->created())
        return;
      setStatusLed(true);

      epd->setRotation(localShowcaseRotation);
      const int32_t W = epd->width();
      const int32_t H = epd->height();

      Serial.printf(
          "[EPD] Rendering Spectra 6 Showcase (%ld x %ld, rot=%u)...\n", W, H,
          localShowcaseRotation);
      epd->fillScreen(TFT_WHITE);

      epd->drawRect(0, 0, W, H, TFT_BLACK);
      epd->drawRect(4, 4, W - 8, H - 8, TFT_BLACK);
      epd->drawRect(8, 8, W - 16, H - 16, TFT_RED);

      const int32_t margin = 36;
      const int32_t contentW = W - margin * 2;
      int32_t curY = 28;

      // Header banner (uses Font 2 + setTextSize instead of Font 4 to avoid
      // Seeed_GFX RLE rotation bug!)
      epd->fillRect(margin, curY, contentW, 78, TFT_BLACK);
      epd->setTextColor(TFT_WHITE, TFT_BLACK);
      epd->setTextDatum(ML_DATUM);
      epd->setTextSize(2);
      epd->drawString("XIAO EE02  |  13.3\" Spectra 6 Picture Frame",
                      margin + 20, curY + 26, 2);

      epd->setTextSize(1);
      char subBuf[140];
      snprintf(subBuf, sizeof(subBuf),
               "Wi-Fi: %s  |  Mode: %s  |  Battery: %.2fV  |  KEY1: Sync  "
               "KEY2: Clear  KEY3: Test",
               WiFi.status() == WL_CONNECTED ? WiFi.localIP().toString().c_str()
                                             : "Setup secrets.h",
               cfg.mode.c_str(), readBatteryVoltage());
      epd->setTextColor(TFT_YELLOW, TFT_BLACK);
      epd->drawString(subBuf, margin + 20, curY + 58, 2);
      curY += 96;

      // Section 1: 6 Solid Pigments
      epd->setTextColor(TFT_BLACK, TFT_WHITE);
      epd->setTextDatum(TL_DATUM);
      epd->setTextSize(2);
      epd->drawString("1. Native Spectra 6 Pigments", margin, curY, 2);
      curY += 36;

      const int32_t gap = 14;
      const int32_t swatchW = (contentW - gap * 5) / 6;
      const int32_t swatchH = (H >= 1400) ? 200 : 145;

      for (int i = 0; i < 6; i++) {
        int32_t sx = margin + i * (swatchW + gap);
        epd->fillRect(sx, curY, swatchW, swatchH, SPECTRA6_PALETTE[i].tftColor);
        epd->drawRect(sx, curY, swatchW, swatchH, TFT_BLACK);
        uint8_t fg = (i == 1 || i == 3) ? TFT_BLACK : TFT_WHITE;
        epd->setTextColor(fg, SPECTRA6_PALETTE[i].tftColor);
        epd->setTextDatum(MC_DATUM);
        epd->setTextSize(2);
        epd->drawString(SPECTRA6_PALETTE[i].name, sx + swatchW / 2,
                        curY + swatchH / 2, 2);
      }
      curY += swatchH + 24;

      epd->setTextColor(TFT_BLACK, TFT_WHITE);
      epd->setTextDatum(TL_DATUM);
      epd->setTextSize(2);
      epd->drawString("2. 50% Checkerboard Mixed Tones (15 Pairs)", margin,
                      curY, 2);
      curY += 36;

      struct PairLabel {
        uint8_t a;
        uint8_t b;
        const char *title;
      };
      static const PairLabel PAIRS[15] = {
          {2, 3, "Orange (R+Y)"}, {2, 5, "Purple (R+B)"},
          {4, 5, "Teal (G+B)"},   {3, 4, "Lime (Y+G)"},
          {2, 4, "Brown (R+G)"},  {2, 1, "Pink (R+W)"},
          {3, 1, "Cream (Y+W)"},  {4, 1, "Mint (G+W)"},
          {5, 1, "Sky (B+W)"},    {3, 5, "Sage (Y+B)"},
          {0, 1, "Gray (K+W)"},   {0, 2, "Maroon (K+R)"},
          {0, 3, "Olive (K+Y)"},  {0, 4, "Forest (K+G)"},
          {0, 5, "Navy (K+B)"},
      };

      const int32_t cols = 5, rows = 3;
      const int32_t pairW = (contentW - gap * (cols - 1)) / cols;
      const int32_t pairH = (H >= 1400) ? 135 : 90;
      epd->setTextSize(1);

      for (int idx = 0; idx < 15; idx++) {
        int32_t px = margin + (idx % cols) * (pairW + gap);
        int32_t py = curY + (idx / cols) * (pairH + 10);
        fillCheckerboard(px, py, pairW, pairH,
                         SPECTRA6_PALETTE[PAIRS[idx].a].tftColor,
                         SPECTRA6_PALETTE[PAIRS[idx].b].tftColor);
        epd->drawRect(px, py, pairW, pairH, TFT_BLACK);

        int32_t pillH = 24;
        epd->fillRect(px + 6, py + pairH - pillH - 6, pairW - 12, pillH,
                      TFT_WHITE);
        epd->drawRect(px + 6, py + pairH - pillH - 6, pairW - 12, pillH,
                      TFT_BLACK);
        epd->setTextColor(TFT_BLACK, TFT_WHITE);
        epd->setTextDatum(MC_DATUM);
        epd->drawString(PAIRS[idx].title, px + pairW / 2,
                        py + pairH - pillH / 2 - 6, 2);
      }
      curY += rows * (pairH + 10) + 16;

      epd->setTextColor(TFT_BLACK, TFT_WHITE);
      epd->setTextDatum(TL_DATUM);
      epd->setTextSize(2);
      epd->drawString("3. Calibrated Floyd-Steinberg Spectrum", margin, curY,
                      2);
      epd->setTextSize(1);
      curY += 36;

      int32_t gradH = H - curY - margin;
      if (gradH > 60) {
        drawFloydSteinbergSpectrum(margin, curY, contentW, gradH);
        epd->drawRect(margin, curY, contentW, gradH, TFT_BLACK);
      }

      uint32_t t0 = millis();
      epd->update();
      Serial.printf("[EPD] Showcase refresh complete in %.1f s!\n",
                    (millis() - t0) / 1000.0f);
      setStatusLed(false);
}

void clearPanelWhite() {
      if (!epd || !epd->created())
        return;
      setStatusLed(true);
      Serial.println("[EPD] Clearing panel to pure WHITE (~30s)...");
      uint32_t t0 = millis();
      epd->setRotation(0);
      epd->fillScreen(TFT_WHITE);
      epd->update();
      Serial.printf("[EPD] White clear complete in %.1f s!\n",
                    (millis() - t0) / 1000.0f);
      setStatusLed(false);
}

// -------------------- Arduino Setup & Main Loop --------------------
void setup() {
      pinMode(LED_BUILTIN, OUTPUT);
      digitalWrite(LED_BUILTIN, HIGH); // Off initially

      pinMode(PIN_KEY1, INPUT_PULLUP);
      pinMode(PIN_KEY2, INPUT_PULLUP);
      pinMode(PIN_KEY3, INPUT_PULLUP);
      pinMode(PIN_BAT_EN, OUTPUT);
      digitalWrite(PIN_BAT_EN, LOW);

      Serial.begin(115200);
      uint32_t tWait = millis();
        while (!Serial && (millis() - tWait < 2500)) {
          delay(50);
        }
        delay(150);

        Serial.println(
            "\n[BOOT] XIAO EE02 13.3\" Spectra 6 Firebase Picture Frame");

        if (!psramFound()) {
          Serial.println("[FATAL] OPI PSRAM NOT FOUND!");
          while (true) {
            digitalWrite(LED_BUILTIN, !digitalRead(LED_BUILTIN));
            delay(200);
          }
        }

        memset(epdStorage, 0, sizeof(epdStorage));
        epd = new (epdStorage) EPaper();
        if (!epd || !epd->created()) {
            Serial.println(
                "[FATAL] Failed to allocate 960KB framebuffer in PSRAM!");
            while (true) {
              digitalWrite(LED_BUILTIN, !digitalRead(LED_BUILTIN));
              delay(500);
            }
          }
          epd->begin();

          credentialsConfigured = areCredentialsConfigured();
          if (!credentialsConfigured) {
            Serial.println("[SETUP] firmware/include/secrets.h still has "
                           "placeholder values.");
            Serial.println("[SETUP] Running in offline button-controlled mode "
                           "until Wi-Fi + Firebase keys are added.");
            printDiagnostics();
            return;
          }

          if (ensureWiFiConnected() && firebaseSignIn()) {
            syncControlNodeOnce();
            if (cfg.mode == "realtime") {
              openSseStream();
            }
          }
          printDiagnostics();
        }

        void loop() {
          // 1. Physical EE02 Button Polling
          if (digitalRead(PIN_KEY1) == LOW) {
            delay(40);
            if (digitalRead(PIN_KEY1) == LOW) {
              if (credentialsConfigured) {
                Serial.println(
                    "[BTN] KEY1 -> Forcing immediate Firebase sync...");
                displayedImageId = ""; // Force re-pull of current image
                syncControlNodeOnce();
              } else {
                localShowcaseRotation = (localShowcaseRotation == 3) ? 0 : 3;
                Serial.printf(
                    "[BTN] KEY1 -> Rotating offline showcase (rot=%u)\n",
                    localShowcaseRotation);
                renderSpectra6Showcase();
              }
              while (digitalRead(PIN_KEY1) == LOW)
                delay(20);
            }
          }

          if (digitalRead(PIN_KEY2) == LOW) {
            delay(40);
            if (digitalRead(PIN_KEY2) == LOW) {
              Serial.println("[BTN] KEY2 -> Clearing panel to pure white");
              clearPanelWhite();
              while (digitalRead(PIN_KEY2) == LOW)
                delay(20);
            }
          }

          if (digitalRead(PIN_KEY3) == LOW) {
            delay(40);
            if (digitalRead(PIN_KEY3) == LOW) {
              Serial.println(
                  "[BTN] KEY3 -> Rendering built-in Spectra 6 Test Showcase");
              renderSpectra6Showcase();
              while (digitalRead(PIN_KEY3) == LOW)
                delay(20);
            }
          }

          // 2. USB Serial Commands
          if (Serial.available()) {
            char cmd = (char)Serial.read();
              if (cmd == 'f' || cmd == 'F') {
                displayedImageId = "";
                syncControlNodeOnce();
              } else if (cmd == 't' || cmd == 'T') {
                renderSpectra6Showcase();
              } else if (cmd == 'w' || cmd == 'W') {
                clearPanelWhite();
              } else if (cmd == 'i' || cmd == 'I') {
                printDiagnostics();
              }
            }

            // 3. Cloud Sync Engine (Realtime SSE or Periodic Interval)
            if (credentialsConfigured) {
              if (cfg.mode == "realtime") {
                if (sseConnected) {
                  pollSseStream();
                } else if (millis() - lastReconnectAttemptMs > 5000) {
                  lastReconnectAttemptMs = millis();
                  openSseStream();
                }
              } else {
                // Interval polling mode
                if (millis() - lastIntervalPollMs >=
                    cfg.pollIntervalSec * 1000UL) {
                  lastIntervalPollMs = millis();
                  syncControlNodeOnce();
                }
              }

              // Periodic telemetry heartbeat every 2 minutes while awake
              if (millis() - lastTelemetryMs > 120000UL &&
                  WiFi.status() == WL_CONNECTED) {
                reportTelemetry(cfg.mode == "realtime" ? "Listening (Realtime)"
                                                       : "Idle (Interval)");
              }
            }

            delay(20);
          }
