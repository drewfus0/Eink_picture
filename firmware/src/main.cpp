#include <Arduino.h>
#include <ArduinoJson.h>
#include <HTTPClient.h>
#include <Preferences.h>
#include <Update.h>
#include <WiFi.h>
#include <WiFiClientSecure.h>
#include <driver/rtc_io.h>
#include <esp_sleep.h>
#include <mbedtls/base64.h>
#include <new>

#define MINIZ_NO_ZLIB_COMPATIBLE_NAMES
#include <rom/miniz.h>

#include "driver.h"
#include "version.h"
#include <TFT_eSPI.h>

#if __has_include("secrets.h")
#include "secrets.h"
#else
#include "secrets.example.h"
#endif

// Give loopTask 24KB stack (default 8KB is too tight for nested mbedTLS + HTTPClient + ArduinoJson)
SET_LOOP_TASK_STACK_SIZE(24576);

// -------------------- Hardware Constants --------------------
static constexpr uint8_t PIN_KEY1 = 2;    // Force Sync / Rotate
static constexpr uint8_t PIN_KEY2 = 3;    // Clear White
static constexpr uint8_t PIN_KEY3 = 5;    // Built-in Test Showcase
static constexpr uint8_t PIN_BAT_ADC = 1; // Battery voltage divider ADC
static constexpr uint8_t PIN_BAT_EN = 6;  // Battery divider enable
static constexpr size_t FRAMEBUFFER_BYTES = (1200 * 1600) / 2; // 960,000 bytes (4bpp)

// Zero-initialized static storage for EPaper (fixes upstream Seeed_GFX uninitialized _grayLevel bug)
alignas(EPaper) static uint8_t epdStorage[sizeof(EPaper)];
static EPaper *epd = nullptr;

// -------------------- RTC Fast-Reconnect Cache (Survives Deep Sleep) --------------------
static constexpr uint32_t RTC_SESSION_MAGIC = 0x53504536UL; // "SPE6"
static constexpr uint32_t TOKEN_MAX_AGE_SEC = 50UL * 60UL;  // 50 minutes (Firebase JWT expires at 60m)

struct RtcFastSession {
    uint32_t magic;
    bool wifiValid;
    uint8_t channel;
    uint8_t bssid[6];
    uint32_t localIp;
    uint32_t gateway;
    uint32_t subnet;
    uint32_t dns1;
    uint32_t dns2;
    uint16_t fastWakeCount; // Renews DHCP lease every 6 wakes so router leases never expire
    uint32_t tokenAgeSec;   // Cumulative age of cached idToken across sleep cycles
    char idToken[1536];
    char refreshToken[512];
};

RTC_DATA_ATTR static RtcFastSession rtcSession;

// -------------------- Runtime & Persisted NVS State --------------------
struct DeviceConfig {
    String mount = "landscape_left";
    String mode = "realtime"; // "realtime" (SSE), "interval" (awake poll), or "deep_sleep" (LiPo battery)
    uint32_t pollIntervalSec = 900;
    bool ledEnabled = true;
};

static Preferences prefs;
static DeviceConfig cfg;
static uint8_t localShowcaseRotation = 3; // 3 = Landscape right-side-up when FPC ribbon is on the Left
static String displayedImageId = "";
static uint64_t lastCommandNonce = 0;
static bool credentialsConfigured = false;
static uint32_t lastWifiConnectMs = 0;

// Firebase Auth & SSE State
static String fbIdToken = "";
static String fbRefreshToken = "";
static uint32_t tokenAcquiredMs = 0;
static constexpr uint32_t TOKEN_REFRESH_INTERVAL_MS = TOKEN_MAX_AGE_SEC * 1000UL;

static WiFiClientSecure sseClient;
static String sseRedirectHost = "";
static bool sseConnected = false;
static uint32_t lastSseActivityMs = 0;
static uint32_t lastReconnectAttemptMs = 0;
static uint32_t lastIntervalPollMs = 0;
static uint32_t lastTelemetryMs = 0;
static char currentSseEvent[32] = {0};
static char sseLineBuf[2048];
static size_t sseLineLen = 0;

// -------------------- Forward Declarations --------------------
void renderSpectra6Showcase();
void clearPanelWhite();
bool syncControlNodeOnce();
void reportTelemetry(const char *statusText);
void enterBatteryDeepSleep();

// -------------------- Persistence Helpers (NVS + RTC) --------------------
void loadPersistedState() {
    if (prefs.begin("eink_state", false)) {
        displayedImageId = prefs.isKey("imgId") ? prefs.getString("imgId", "") : String("");
        lastCommandNonce = prefs.isKey("nonce") ? prefs.getULong64("nonce", 0ULL) : 0ULL;
        cfg.mount = prefs.isKey("mount") ? prefs.getString("mount", "landscape_left") : String("landscape_left");
        cfg.mode = prefs.isKey("mode") ? prefs.getString("mode", "realtime") : String("realtime");
        cfg.pollIntervalSec = max<uint32_t>(30, prefs.isKey("pollSec") ? prefs.getUInt("pollSec", 900) : 900);
        cfg.ledEnabled = prefs.isKey("led") ? prefs.getBool("led", true) : true;
    }

    if (rtcSession.magic == RTC_SESSION_MAGIC) {
        if (rtcSession.refreshToken[0] != '\0') {
            fbRefreshToken = rtcSession.refreshToken;
        }
        if (rtcSession.idToken[0] != '\0' && rtcSession.tokenAgeSec < TOKEN_MAX_AGE_SEC) {
            fbIdToken = rtcSession.idToken;
            // Offset tokenAcquiredMs so runtime expiry check knows its remaining lifetime
            uint32_t ageMs = rtcSession.tokenAgeSec * 1000UL;
            tokenAcquiredMs = millis() - ageMs;
            Serial.printf("[RTC] Reusing cached Firebase ID token (age=%lus)\n",
                          (unsigned long)rtcSession.tokenAgeSec);
        }
    } else {
        memset(&rtcSession, 0, sizeof(rtcSession));
        rtcSession.magic = RTC_SESSION_MAGIC;
    }
}

void saveTokensToRtc(bool resetTokenAge) {
    rtcSession.magic = RTC_SESSION_MAGIC;
    if (fbIdToken.length() > 0 && fbIdToken.length() < sizeof(rtcSession.idToken)) {
        strncpy(rtcSession.idToken, fbIdToken.c_str(), sizeof(rtcSession.idToken) - 1);
        rtcSession.idToken[sizeof(rtcSession.idToken) - 1] = '\0';
    } else {
        rtcSession.idToken[0] = '\0';
    }
    if (fbRefreshToken.length() > 0 && fbRefreshToken.length() < sizeof(rtcSession.refreshToken)) {
        strncpy(rtcSession.refreshToken, fbRefreshToken.c_str(), sizeof(rtcSession.refreshToken) - 1);
        rtcSession.refreshToken[sizeof(rtcSession.refreshToken) - 1] = '\0';
    }
    if (resetTokenAge) {
        rtcSession.tokenAgeSec = 0;
    }
}

void savePersistedImageId(const String &id) {
    displayedImageId = id;
    prefs.putString("imgId", id);
}

void savePersistedNonce(uint64_t nonce) {
    lastCommandNonce = nonce;
    prefs.putULong64("nonce", nonce);
}

void savePersistedConfig() {
    prefs.putString("mount", cfg.mount);
    prefs.putString("mode", cfg.mode);
    prefs.putUInt("pollSec", cfg.pollIntervalSec);
    prefs.putBool("led", cfg.ledEnabled);
}

// -------------------- Hardware & URL Helpers --------------------
void setStatusLed(bool on) {
    if (!cfg.ledEnabled && on) return;
    digitalWrite(LED_BUILTIN, on ? LOW : HIGH); // XIAO ESP32-S3 user LED is active-low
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
    while (u.endsWith("/")) u.remove(u.length() - 1);
    return u;
}

void parseUrlHostAndPath(const String &url, String &hostOut, String &pathOut) {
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
    Serial.printf("Firmware Ver   : v%s\n", FIRMWARE_VERSION);
    Serial.printf("Chip / Flash   : %s (%lu KB Flash)\n",
                  ESP.getChipModel(), (unsigned long)(ESP.getFlashChipSize() / 1024));
    Serial.printf("Internal Heap  : %lu / %lu bytes free\n",
                  (unsigned long)ESP.getFreeHeap(), (unsigned long)ESP.getHeapSize());
    Serial.printf("OPI PSRAM      : %lu / %lu bytes free\n",
                  (unsigned long)ESP.getFreePsram(), (unsigned long)ESP.getPsramSize());
    Serial.printf("Battery / Rail : %.2f V\n", readBatteryVoltage());
    Serial.printf("Wi-Fi Status   : %s", WiFi.status() == WL_CONNECTED ? "CONNECTED (" : "DISCONNECTED");
    if (WiFi.status() == WL_CONNECTED) {
        Serial.printf("%s, ch %d, %d dBm, %lu ms)\n",
                      WiFi.localIP().toString().c_str(), WiFi.channel(),
                      WiFi.RSSI(), (unsigned long)lastWifiConnectMs);
    } else {
        Serial.println();
    }
    Serial.printf("Firebase Sync  : mode=%s (%lus) | sse=%s | activeImage=%s\n",
                  cfg.mode.c_str(), (unsigned long)cfg.pollIntervalSec,
                  sseConnected ? "OPEN" : "CLOSED",
                  displayedImageId.length() ? displayedImageId.c_str() : "(none)");
    Serial.println("Buttons        : KEY1=Force Sync/Rotate | KEY2=Clear White | KEY3=Test Pattern");
    Serial.println("Serial Cmds    : [f]=Force Sync [t]=Test Pattern [w]=Clear White [i]=Info");
    Serial.println("====================================================\n");
}

// -------------------- Fast RTC-Cached Wi-Fi & Firebase Auth --------------------
void cacheCurrentWifiToRtc() {
    rtcSession.magic = RTC_SESSION_MAGIC;
    rtcSession.channel = (uint8_t)WiFi.channel();
    const uint8_t *bssidPtr = WiFi.BSSID();
    if (bssidPtr) {
        memcpy(rtcSession.bssid, bssidPtr, 6);
        rtcSession.wifiValid = true;
    }
    rtcSession.localIp = (uint32_t)WiFi.localIP();
    rtcSession.gateway = (uint32_t)WiFi.gatewayIP();
    rtcSession.subnet = (uint32_t)WiFi.subnetMask();
    rtcSession.dns1 = (uint32_t)WiFi.dnsIP(0);
    rtcSession.dns2 = (uint32_t)WiFi.dnsIP(1);
}

bool ensureWiFiConnected(uint32_t timeoutMs = 15000) {
    if (WiFi.status() == WL_CONNECTED) return true;

    WiFi.mode(WIFI_STA);
    WiFi.setSleep(false);
    WiFi.persistent(false);

    uint32_t tStart = millis();

    // 1. Try ultra-fast RTC-cached BSSID + Channel (+ cached IP 5 out of 6 wakes to keep DHCP lease fresh!)
    if (rtcSession.magic == RTC_SESSION_MAGIC && rtcSession.wifiValid && rtcSession.channel > 0) {
        rtcSession.fastWakeCount++;
        bool renewDhcpThisWake = (rtcSession.fastWakeCount % 6) == 0;

        if (!renewDhcpThisWake && rtcSession.localIp != 0) {
            WiFi.config(
                IPAddress(rtcSession.localIp),
                IPAddress(rtcSession.gateway),
                IPAddress(rtcSession.subnet),
                IPAddress(rtcSession.dns1),
                IPAddress(rtcSession.dns2)
            );
        } else {
            WiFi.config(INADDR_NONE, INADDR_NONE, INADDR_NONE);
        }

        Serial.printf("[WIFI] Fast-connecting to '%s' (ch %u, %s)...\n",
                      WIFI_SSID, rtcSession.channel,
                      renewDhcpThisWake ? "DHCP renew" : "cached IP");
        WiFi.begin(WIFI_SSID, WIFI_PASSWORD, rtcSession.channel, rtcSession.bssid, true);

        uint32_t tFast = millis();
        while (WiFi.status() != WL_CONNECTED && (millis() - tFast < 3800)) {
            delay(25);
        }

        if (WiFi.status() == WL_CONNECTED) {
            lastWifiConnectMs = millis() - tStart;
            cacheCurrentWifiToRtc();
            Serial.printf("[WIFI] Fast-connected in %lu ms! IP=%s RSSI=%d dBm\n",
                          (unsigned long)lastWifiConnectMs,
                          WiFi.localIP().toString().c_str(), WiFi.RSSI());
            return true;
        }

        Serial.println("[WIFI] Fast-connect missed (AP channel/IP changed); falling back to full scan + DHCP...");
        rtcSession.wifiValid = false;
        WiFi.disconnect(false, true);
        WiFi.config(INADDR_NONE, INADDR_NONE, INADDR_NONE);
        delay(50);
    }

    // 2. Full channel scan + DHCP fallback
    Serial.printf("[WIFI] Connecting to '%s'...", WIFI_SSID);
    WiFi.begin(WIFI_SSID, WIFI_PASSWORD);

    uint32_t t0 = millis();
    while (WiFi.status() != WL_CONNECTED && (millis() - t0 < timeoutMs)) {
        delay(200);
        Serial.print(".");
    }
    Serial.println();

    if (WiFi.status() == WL_CONNECTED) {
        lastWifiConnectMs = millis() - tStart;
        rtcSession.fastWakeCount = 0;
        cacheCurrentWifiToRtc();
        Serial.printf("[WIFI] Connected in %lu ms! IP=%s (ch %d) RSSI=%d dBm\n",
                      (unsigned long)lastWifiConnectMs,
                      WiFi.localIP().toString().c_str(), WiFi.channel(), WiFi.RSSI());
        return true;
    }

    Serial.println("[WIFI] Connection timed out (check 2.4GHz SSID/password & U.FL antenna).");
    return false;
}

bool firebaseSignIn() {
    if (!ensureWiFiConnected()) return false;

    WiFiClientSecure client;
    client.setInsecure();
    HTTPClient http;

    String url = String("https://identitytoolkit.googleapis.com/v1/accounts:signInWithPassword?key=") + FIREBASE_API_KEY;
    if (!http.begin(client, url)) return false;
    http.addHeader("Content-Type", "application/json");

    JsonDocument reqDoc;
    reqDoc["email"] = FIREBASE_DEVICE_EMAIL;
    reqDoc["password"] = FIREBASE_DEVICE_PASSWORD;
    reqDoc["returnSecureToken"] = true;
    String reqBody;
    serializeJson(reqDoc, reqBody);

    Serial.printf("[AUTH] Signing in to Firebase as %s...\n", FIREBASE_DEVICE_EMAIL);
    int code = http.POST(reqBody);
    String resp = http.getString();
    http.end();

    if (code < 0) {
        // Network / routing error (e.g. stale static IP after router change) -> invalidate Wi-Fi cache
        rtcSession.wifiValid = false;
    }
    if (code != 200) {
        Serial.printf("[AUTH] Sign-in failed (HTTP %d): %s\n", code, resp.c_str());
        return false;
    }

    JsonDocument respDoc;
    if (deserializeJson(respDoc, resp)) return false;

    fbIdToken = respDoc["idToken"].as<String>();
    fbRefreshToken = respDoc["refreshToken"].as<String>();
    tokenAcquiredMs = millis();
    saveTokensToRtc(true);
    Serial.println("[AUTH] Firebase ID token acquired & cached!");
    return fbIdToken.length() > 0;
}

bool firebaseRefreshIdToken() {
    if (fbRefreshToken.length() == 0) return firebaseSignIn();
    if (!ensureWiFiConnected()) return false;

    WiFiClientSecure client;
    client.setInsecure();
    HTTPClient http;

    String url = String("https://securetoken.googleapis.com/v1/token?key=") + FIREBASE_API_KEY;
    if (!http.begin(client, url)) return false;
    http.addHeader("Content-Type", "application/x-www-form-urlencoded");

    String body = "grant_type=refresh_token&refresh_token=" + fbRefreshToken;
    int code = http.POST(body);
    String resp = http.getString();
    http.end();

    if (code < 0) {
        rtcSession.wifiValid = false;
    }
    if (code != 200) {
        Serial.printf("[AUTH] Token refresh HTTP %d, falling back to full sign-in...\n", code);
        return firebaseSignIn();
    }

    JsonDocument doc;
    if (deserializeJson(doc, resp)) return false;
    fbIdToken = doc["id_token"].as<String>();
    fbRefreshToken = doc["refresh_token"].as<String>();
    tokenAcquiredMs = millis();
    saveTokensToRtc(true);
    Serial.println("[AUTH] Refreshed Firebase ID token via cached refreshToken.");
    return fbIdToken.length() > 0;
}

bool ensureValidToken() {
    if (!ensureWiFiConnected()) return false;
    if (fbIdToken.length() == 0) {
        return fbRefreshToken.length() > 0 ? firebaseRefreshIdToken() : firebaseSignIn();
    }
    if (millis() - tokenAcquiredMs >= TOKEN_REFRESH_INTERVAL_MS) {
        return firebaseRefreshIdToken();
    }
    return true;
}

// -------------------- Server-Timestamped Telemetry Reporting --------------------
void reportTelemetry(const char *statusText) {
    if (!credentialsConfigured || WiFi.status() != WL_CONNECTED || fbIdToken.length() == 0) return;

    WiFiClientSecure client;
    client.setInsecure();
    HTTPClient http;
    http.setFollowRedirects(HTTPC_FORCE_FOLLOW_REDIRECTS);

    String url = cleanDbBaseUrl() + "/devices/" + FIREBASE_DEVICE_ID + "/telemetry.json?auth=" + fbIdToken;
    if (!http.begin(client, url)) return;
    http.addHeader("Content-Type", "application/json");

    JsonDocument doc;
    doc["status"] = statusText;
    doc["fwVersion"] = FIRMWARE_VERSION;
    doc["lastSeenAt"][".sv"] = "timestamp"; // Authoritative Firebase server epoch ms (no NTP overhead!)
    doc["mode"] = cfg.mode;
    doc["pollIntervalSec"] = cfg.pollIntervalSec;
    doc["wifiConnectMs"] = lastWifiConnectMs;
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
String extractBaseImageId(const String &triggerId) {
    int sep = triggerId.indexOf("__r");
    return (sep > 0) ? triggerId.substring(0, sep) : triggerId;
}

void mapLogicalToNative(int32_t x, int32_t y, const String &mount, int32_t &bx, int32_t &by) {
    if (mount == "landscape_left") {
        bx = y;
        by = 1599 - x;
    } else if (mount == "landscape_right") {
        bx = 1199 - y;
        by = x;
    } else if (mount == "portrait_bottom") {
        bx = 1199 - x;
        by = 1599 - y;
    } else {
        bx = x;
        by = y;
    }
}

void reorientFramebufferInPsram(uint8_t *fb, const String &fromMount, const String &toMount) {
    if (fromMount.length() == 0 || toMount.length() == 0 || fromMount == toMount) return;

    uint8_t *tmp = (uint8_t *)ps_calloc(1, FRAMEBUFFER_BYTES); // 0x00 = TFT_WHITE
    if (!tmp) return;

    const bool fromLand = (fromMount == "landscape_left" || fromMount == "landscape_right");
    const int32_t srcW = fromLand ? 1600 : 1200;
    const int32_t srcH = fromLand ? 1200 : 1600;

    const bool toLand = (toMount == "landscape_left" || toMount == "landscape_right");
    const int32_t dstW = toLand ? 1600 : 1200;
    const int32_t dstH = toLand ? 1200 : 1600;

    const int32_t offX = (dstW - srcW) / 2;
    const int32_t offY = (dstH - srcH) / 2;

    for (int32_t sy = 0; sy < srcH; sy++) {
        const int32_t dy = sy + offY;
        if (dy < 0 || dy >= dstH) continue;

        for (int32_t sx = 0; sx < srcW; sx++) {
            const int32_t dx = sx + offX;
            if (dx < 0 || dx >= dstW) continue;

            int32_t sbx, sby, dbx, dby;
            mapLogicalToNative(sx, sy, fromMount, sbx, sby);
            mapLogicalToNative(dx, dy, toMount, dbx, dby);

            const uint8_t sByte = fb[(sby * 1200 + sbx) >> 1];
            const uint8_t nibble = ((sbx & 1) == 0) ? ((sByte >> 4) & 0x0F) : (sByte & 0x0F);

            const size_t dIdx = (size_t)((dby * 1200 + dbx) >> 1);
            if ((dbx & 1) == 0) {
                tmp[dIdx] = (uint8_t)((nibble << 4) | (tmp[dIdx] & 0x0F));
            } else {
                tmp[dIdx] = (uint8_t)((tmp[dIdx] & 0xF0) | nibble);
            }
        }
    }

    memcpy(fb, tmp, FRAMEBUFFER_BYTES);
    free(tmp);
    Serial.printf("[IMG] Re-oriented 4bpp buffer in PSRAM (%s -> %s)\n",
                  fromMount.c_str(), toMount.c_str());
}

bool downloadAndDisplayCurrentImage(const String &targetImageId) {
    if (!ensureValidToken()) return false;

    const String baseId = extractBaseImageId(targetImageId);
    Serial.printf("[IMG] Fetching '/image_blobs/%s' (trigger='%s')...\n",
                  baseId.c_str(), targetImageId.c_str());
    reportTelemetry("Downloading image...");
    setStatusLed(true);

    WiFiClientSecure client;
    client.setInsecure();
    HTTPClient http;
    http.setFollowRedirects(HTTPC_FORCE_FOLLOW_REDIRECTS);
    http.setTimeout(25000);

    // 1. Fetch tiny ~20B mount metadata from /image_blobs/{baseId}/meta/mount.json
    String blobMount = cfg.mount;
    String mountUrl = cleanDbBaseUrl() + "/image_blobs/" + baseId + "/meta/mount.json?auth=" + fbIdToken;
    if (http.begin(client, mountUrl)) {
        int mCode = http.GET();
        if (mCode == 401) {
            http.end();
            fbIdToken = "";
            rtcSession.idToken[0] = '\0';
            if (ensureValidToken() && http.begin(client, cleanDbBaseUrl() + "/image_blobs/" + baseId + "/meta/mount.json?auth=" + fbIdToken)) {
                mCode = http.GET();
            }
        }
        if (mCode == 200) {
            String mVal = http.getString();
            mVal.trim();
            if (mVal.startsWith("\"") && mVal.endsWith("\"") && mVal.length() > 2) {
                blobMount = mVal.substring(1, mVal.length() - 1);
            }
        }
        http.end();
    }

    // 2. Stream compressed 4bpp payload from /image_blobs/{baseId}/zlibB64.json
    String url = cleanDbBaseUrl() + "/image_blobs/" + baseId + "/zlibB64.json?auth=" + fbIdToken;
    if (!http.begin(client, url)) {
        setStatusLed(false);
        return false;
    }

    uint32_t tNet = millis();
    int code = http.GET();
    if (code == 401) {
        http.end();
        fbIdToken = "";
        rtcSession.idToken[0] = '\0';
        if (!ensureValidToken() || !http.begin(client, cleanDbBaseUrl() + "/image_blobs/" + baseId + "/zlibB64.json?auth=" + fbIdToken)) {
            setStatusLed(false);
            return false;
        }
        code = http.GET();
    }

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

    while (http.connected() && (contentLen < 0 || (int)totalRead < contentLen)) {
        size_t avail = stream->available();
        if (avail > 0) {
            if (totalRead + avail >= cap) {
                size_t newCap = cap + 256 * 1024;
                uint8_t *grown = (uint8_t *)ps_realloc(b64Buf, newCap);
                if (!grown) break;
                b64Buf = grown;
                cap = newCap;
            }
            int r = stream->readBytes(b64Buf + totalRead, avail);
            if (r > 0) {
                totalRead += (size_t)r;
                lastByteMs = millis();
            }
        } else {
            if (millis() - lastByteMs > 10000) break;
            delay(2);
        }
    }
    http.end();

    Serial.printf("[IMG] Downloaded %u bytes in %lu ms\n",
                  (unsigned)totalRead, (unsigned long)(millis() - tNet));

    if (totalRead < 16 || strncmp((const char *)b64Buf, "null", 4) == 0) {
        Serial.printf("[IMG] Empty or null payload in /image_blobs/%s/zlibB64.\n", baseId.c_str());
        free(b64Buf);
        setStatusLed(false);
        return false;
    }

    size_t startIdx = 0;
    size_t endIdx = totalRead;
    while (startIdx < endIdx && (b64Buf[startIdx] == '"' || b64Buf[startIdx] == ' ' || b64Buf[startIdx] == '\n')) {
        startIdx++;
    }
    while (endIdx > startIdx && (b64Buf[endIdx - 1] == '"' || b64Buf[endIdx - 1] == ' ' ||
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
    int b64Err = mbedtls_base64_decode(zlibBuf, maxDecoded, &zlibLen, b64Buf + startIdx, b64Len);
    free(b64Buf);

    if (b64Err != 0 || zlibLen == 0) {
        Serial.printf("[IMG] Base64 decode error (%d)\n", b64Err);
        free(zlibBuf);
        setStatusLed(false);
        reportTelemetry("Decode error");
        return false;
    }

    // 2. Hardware ROM miniz inflate directly into EPaper's 960,000-byte PSRAM framebuffer!
    tinfl_decompressor *decomp = (tinfl_decompressor *)ps_calloc(1, sizeof(tinfl_decompressor));
    if (!decomp) {
        free(zlibBuf);
        setStatusLed(false);
        return false;
    }
    tinfl_init(decomp);

    epd->setRotation(0);
    uint8_t *fbPtr = (uint8_t *)epd->getPointer();
    size_t inBytes = zlibLen;
    size_t outBytes = FRAMEBUFFER_BYTES;

    tinfl_status st = tinfl_decompress(
        decomp,
        zlibBuf,
        &inBytes,
        fbPtr,
        fbPtr,
        &outBytes,
        TINFL_FLAG_PARSE_ZLIB_HEADER | TINFL_FLAG_USING_NON_WRAPPING_OUTPUT_BUF | TINFL_FLAG_COMPUTE_ADLER32
    );

    free(decomp);
    free(zlibBuf);

    if (st != TINFL_STATUS_DONE || outBytes != FRAMEBUFFER_BYTES) {
        Serial.printf("[IMG] Zlib inflate failed (status=%d, outBytes=%u, expected=%u)\n",
                      (int)st, (unsigned)outBytes, (unsigned)FRAMEBUFFER_BYTES);
        setStatusLed(false);
        reportTelemetry("Inflate error");
        return false;
    }

    // Re-orient inside PSRAM if the saved blob's mount differs from current frame mount config
    if (blobMount != cfg.mount) {
        reorientFramebufferInPsram(fbPtr, blobMount, cfg.mount);
    }

    Serial.printf("[IMG] Decoded + inflated %u -> %u bytes in %lu ms! Refreshing panel (~30s)...\n",
                  (unsigned)zlibLen, (unsigned)outBytes, (unsigned long)(millis() - tDecode));

    reportTelemetry("Refreshing e-ink (~30s)...");
    uint32_t tRefresh = millis();
    epd->update();
    Serial.printf("[IMG] Panel refresh complete in %.1f s!\n", (millis() - tRefresh) / 1000.0f);

    savePersistedImageId(targetImageId);
    setStatusLed(false);
    reportTelemetry("Idle (Up to date)");
    return true;
}

// -------------------- Wireless HTTPS Pull OTA Updater --------------------
bool performHttpsOtaUpdate(const String &targetVer, const String &otaUrl, const String &expectedMd5, uint64_t otaNonce) {
    if (!otaUrl.startsWith("https://")) {
        Serial.printf("[OTA] Rejected non-HTTPS OTA URL: %s\n", otaUrl.c_str());
        return false;
    }

    float batV = readBatteryVoltage();
    if (batV > 1.0f && batV < 3.45f) {
        Serial.printf("[OTA] Battery voltage too low for safe flash (%.2fV < 3.45V); deferring OTA.\n", batV);
        reportTelemetry("OTA deferred (low battery)");
        return false;
    }

    // Free SSE TLS socket (~40KB internal SRAM) before opening OTA HTTPS download stream
    if (sseConnected) {
        sseClient.stop();
        sseConnected = false;
    }

    String msg = "OTA downloading v" + targetVer + "...";
    Serial.printf("[OTA] Starting HTTPS OTA update: v%s -> v%s (%s)\n",
                  FIRMWARE_VERSION, targetVer.c_str(), otaUrl.c_str());
    reportTelemetry(msg.c_str());
    setStatusLed(true);

    String attemptKey = targetVer + ":" + String((unsigned long)(otaNonce & 0xFFFFFFFFULL));

    // Allocate 4KB stream buffer in PSRAM/heap (never on loopTask stack!)
    static constexpr size_t OTA_CHUNK_SIZE = 4096;
    uint8_t *buf = (uint8_t *)ps_malloc(OTA_CHUNK_SIZE);
    if (!buf) buf = (uint8_t *)malloc(OTA_CHUNK_SIZE);
    if (!buf) {
        setStatusLed(false);
        reportTelemetry("OTA buffer alloc error");
        return false;
    }

    WiFiClientSecure client;
    client.setInsecure();
    HTTPClient http;
    http.setFollowRedirects(HTTPC_FORCE_FOLLOW_REDIRECTS);
    http.setTimeout(30000);

    // Cache-bust query string to guarantee CDN serves the freshest binary
    String bustUrl = otaUrl + (otaUrl.indexOf('?') >= 0 ? "&t=" : "?t=") + String(millis());
    if (!http.begin(client, bustUrl)) {
        free(buf);
        setStatusLed(false);
        reportTelemetry("OTA connect failed");
        return false;
    }

    int code = http.GET();
    if (code != 200) {
        Serial.printf("[OTA] HTTP GET failed (%d)\n", code);
        http.end();
        free(buf);
        setStatusLed(false);
        reportTelemetry("OTA HTTP error");
        return false;
    }

    int contentLen = http.getSize();
    size_t updateSize = (contentLen > 0) ? (size_t)contentLen : UPDATE_SIZE_UNKNOWN;

    if (!Update.begin(updateSize, U_FLASH)) {
        Serial.printf("[OTA] Update.begin failed: %s\n", Update.errorString());
        http.end();
        free(buf);
        setStatusLed(false);
        reportTelemetry("OTA partition error");
        return false;
    }

    if (expectedMd5.length() == 32) {
        Update.setMD5(expectedMd5.c_str());
    }

    WiFiClient *stream = http.getStreamPtr();
    size_t written = 0;
    uint32_t lastByteMs = millis();

    while (http.connected() && (contentLen < 0 || (int)written < contentLen)) {
        size_t avail = stream->available();
        if (avail > 0) {
            size_t toRead = min(avail, OTA_CHUNK_SIZE);
            int r = stream->readBytes(buf, toRead);
            if (r > 0) {
                if (Update.write(buf, (size_t)r) != (size_t)r) {
                    Serial.printf("[OTA] Flash write error: %s\n", Update.errorString());
                    Update.abort();
                    http.end();
                    free(buf);
                    setStatusLed(false);
                    reportTelemetry("OTA flash write error");
                    return false;
                }
                written += (size_t)r;
                lastByteMs = millis();
            }
        } else {
            if (millis() - lastByteMs > 15000) {
                Serial.println("[OTA] Stream stalled/timed out!");
                Update.abort();
                http.end();
                free(buf);
                setStatusLed(false);
                reportTelemetry("OTA download timeout");
                return false;
            }
            delay(2);
        }
    }
    http.end();
    free(buf);

    if (!Update.end(true) || !Update.isFinished()) {
        Serial.printf("[OTA] Verification failed (MD5/size mismatch): %s\n", Update.errorString());
        setStatusLed(false);
        reportTelemetry("OTA MD5 verify failed");
        return false;
    }

    // Record completed flash attempt right before reboot to prevent boot-loops if binary version mismatched
    prefs.putString("otaAttempt", attemptKey);

    Serial.printf("[OTA] Successfully flashed %u bytes (v%s)! Rebooting now...\n",
                  (unsigned)written, targetVer.c_str());
    String doneMsg = "OTA v" + targetVer + " installed! Rebooting...";
    reportTelemetry(doneMsg.c_str());
    setStatusLed(false);
    Serial.flush();
    delay(300);
    ESP.restart();
    return true;
}

// -------------------- Apply Control State (Config + OTA + Commands + Image Trigger) --------------------
void applyControlJson(JsonVariantConst ctrl) {
    if (ctrl.isNull() || !ctrl.is<JsonObjectConst>()) return;

    JsonVariantConst c = ctrl["config"];
    if (c.is<JsonObjectConst>()) {
        if (c["mount"].is<const char *>()) cfg.mount = c["mount"].as<String>();
        if (c["mode"].is<const char *>()) {
            String newMode = c["mode"].as<String>();
            if (newMode != cfg.mode) {
                Serial.printf("[CFG] Sync mode changed: %s -> %s\n", cfg.mode.c_str(), newMode.c_str());
                cfg.mode = newMode;
                if (cfg.mode != "realtime" && sseConnected) {
                    sseClient.stop();
                    sseConnected = false;
                }
            }
        }
        if (c["pollIntervalSec"].is<uint32_t>()) {
            cfg.pollIntervalSec = max<uint32_t>(30, c["pollIntervalSec"].as<uint32_t>());
        }
        if (c["ledEnabled"].is<bool>()) {
            cfg.ledEnabled = c["ledEnabled"].as<bool>();
            if (!cfg.ledEnabled) digitalWrite(LED_BUILTIN, HIGH);
        }
        savePersistedConfig();
    }

    // Check Wireless OTA Firmware Update request (runs BEFORE 30s e-ink refreshes!)
    JsonVariantConst ota = ctrl["ota"];
    if (ota.is<JsonObjectConst>()) {
        String targetVer = ota["version"] | "";
        String otaUrl = ota["url"] | "";
        String otaMd5 = ota["md5"] | "";
        uint64_t otaNonce = ota["nonce"] | 0ULL;
        bool forceReflash = ota["force"] | false;

        if (targetVer.length() > 0 && otaUrl.length() > 0) {
            String attemptKey = targetVer + ":" + String((unsigned long)(otaNonce & 0xFFFFFFFFULL));
            String prevAttempt = prefs.isKey("otaAttempt") ? prefs.getString("otaAttempt", "") : String("");

            if ((targetVer != FIRMWARE_VERSION || forceReflash) && attemptKey != prevAttempt) {
                performHttpsOtaUpdate(targetVer, otaUrl, otaMd5, otaNonce);
                return;
            }
        }
    }

    // One-shot remote commands (guarded by NVS-persisted commandNonce)
    uint64_t nonce = ctrl["commandNonce"] | 0ULL;
    String cmd = ctrl["command"] | "none";
    if (nonce != 0 && nonce != lastCommandNonce && cmd != "none") {
        savePersistedNonce(nonce);
        Serial.printf("[CMD] Executing remote command '%s' (nonce=%llu)\n", cmd.c_str(), nonce);
        if (cmd == "clear_white") {
            reportTelemetry("Clearing white (~30s)...");
            clearPanelWhite();
            savePersistedImageId("");
            reportTelemetry("Idle (Cleared white)");
            return;
        } else if (cmd == "test_pattern") {
            reportTelemetry("Drawing test pattern (~30s)...");
            renderSpectra6Showcase();
            savePersistedImageId("");
            reportTelemetry("Idle (Test pattern)");
            return;
        }
    } else if (nonce != 0 && nonce != lastCommandNonce) {
        savePersistedNonce(nonce);
    }

    // Active imageId check (NVS prevents redundant 30s refreshes across reboots & deep-sleep wakes)
    String incomingId = ctrl["imageId"] | "";
    if (incomingId.length() > 0) {
        if (incomingId != displayedImageId) {
            downloadAndDisplayCurrentImage(incomingId);
        } else {
            Serial.printf("[SYNC] Screen already shows '%s' — skipping panel refresh.\n",
                          displayedImageId.c_str());
        }
    }
}

bool syncControlNodeOnce() {
    if (!ensureValidToken()) return false;

    int code = 0;
    String body;
    {
        // Scope WiFiClientSecure & HTTPClient so their stack/TLS memory is freed BEFORE applyControlJson() runs!
        WiFiClientSecure client;
        client.setInsecure();
        HTTPClient http;
        http.setFollowRedirects(HTTPC_FORCE_FOLLOW_REDIRECTS);

        String url = cleanDbBaseUrl() + "/devices/" + FIREBASE_DEVICE_ID + "/control.json?auth=" + fbIdToken;
        if (!http.begin(client, url)) return false;

        code = http.GET();
        body = http.getString();
        http.end();

        if (code < 0) {
            rtcSession.wifiValid = false;
            return false;
        }

        if (code == 401) {
            Serial.println("[SYNC] Cached token rejected (401); refreshing token & retrying...");
            fbIdToken = "";
            rtcSession.idToken[0] = '\0';
            if (!ensureValidToken()) return false;

            if (!http.begin(client, cleanDbBaseUrl() + "/devices/" + FIREBASE_DEVICE_ID + "/control.json?auth=" + fbIdToken)) {
                return false;
            }
            code = http.GET();
            body = http.getString();
            http.end();
        }
    }

    if (code != 200 || body == "null") return (code == 200);

    JsonDocument doc;
    if (!deserializeJson(doc, body)) {
        applyControlJson(doc.as<JsonVariantConst>());
    }
    return true;
}

// -------------------- Firebase Realtime SSE Stream Engine --------------------
bool openSseStream() {
    if (!ensureValidToken()) return false;

    sseClient.stop();
    sseConnected = false;

    String baseHost, basePath;
    parseUrlHostAndPath(cleanDbBaseUrl(), baseHost, basePath);
    String targetHost = sseRedirectHost.length() ? sseRedirectHost : baseHost;
    String path = "/devices/" + String(FIREBASE_DEVICE_ID) + "/control.json?auth=" + fbIdToken;

    for (int hop = 0; hop < 3; hop++) {
        sseClient.setInsecure();
        sseClient.setTimeout(15);
        Serial.printf("[SSE] Connecting to %s...\n", targetHost.c_str());

        if (!sseClient.connect(targetHost.c_str(), 443)) {
            Serial.println("[SSE] TLS socket connection failed.");
            sseRedirectHost = "";
            rtcSession.wifiValid = false;
            return false;
        }

        sseClient.printf(
            "GET %s HTTP/1.1\r\n"
            "Host: %s\r\n"
            "Accept: text/event-stream\r\n"
            "Cache-Control: no-cache\r\n"
            "Connection: keep-alive\r\n\r\n",
            path.c_str(), targetHost.c_str()
        );

        uint32_t tWait = millis();
        while (!sseClient.available() && sseClient.connected() && (millis() - tWait < 8000)) {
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
            if (hdr.length() == 0) break;
            if (hdr.startsWith("Location:") || hdr.startsWith("location:")) {
                redirectLocation = hdr.substring(9);
                redirectLocation.trim();
            }
        }

        if (httpCode == 200) {
            sseConnected = true;
            lastSseActivityMs = millis();
            currentSseEvent[0] = '\0';
            sseLineLen = 0;
            Serial.println("[SSE] Realtime Firebase listener ACTIVE! Waiting for instant updates...");
            reportTelemetry("Listening (Realtime)");
            return true;
        } else if ((httpCode == 307 || httpCode == 302 || httpCode == 301) && redirectLocation.length() > 0) {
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
            rtcSession.idToken[0] = '\0';
            return false;
        } else {
            Serial.printf("[SSE] Unexpected HTTP status: %s\n", statusLine.c_str());
            sseClient.stop();
            return false;
        }
    }
    return false;
}

void processSseLine(char *line) {
    while (*line == ' ' || *line == '\t' || *line == '\r') line++;
    size_t len = strlen(line);
    while (len > 0 && (line[len - 1] == ' ' || line[len - 1] == '\t' || line[len - 1] == '\r')) {
        line[--len] = '\0';
    }
    if (len == 0) return;

    if (strncmp(line, "event:", 6) == 0) {
        const char *ev = line + 6;
        while (*ev == ' ') ev++;
        strncpy(currentSseEvent, ev, sizeof(currentSseEvent) - 1);
        currentSseEvent[sizeof(currentSseEvent) - 1] = '\0';
    } else if (strncmp(line, "data:", 5) == 0) {
        const char *jsonStr = line + 5;
        while (*jsonStr == ' ') jsonStr++;

        if (strcmp(currentSseEvent, "keep-alive") == 0) {
            return;
        } else if (strcmp(currentSseEvent, "auth_revoked") == 0 || strcmp(currentSseEvent, "cancel") == 0) {
            Serial.printf("[SSE] Event '%s' -> re-authenticating\n", currentSseEvent);
            sseClient.stop();
            sseConnected = false;
            fbIdToken = "";
            rtcSession.idToken[0] = '\0';
            return;
        } else if (strcmp(currentSseEvent, "put") == 0 || strcmp(currentSseEvent, "patch") == 0) {
            JsonDocument evDoc;
            if (!deserializeJson(evDoc, jsonStr)) {
                const char *evPath = evDoc["path"] | "/";
                if (strcmp(currentSseEvent, "put") == 0 && strcmp(evPath, "/") == 0) {
                    applyControlJson(evDoc["data"]);
                } else {
                    syncControlNodeOnce();
                }
            }
        }
    }
}

void pollSseStream() {
    if (!sseConnected) return;

    if (!sseClient.connected() || (millis() - lastSseActivityMs > 75000)) {
        Serial.println("[SSE] Stream disconnected or keep-alive timed out; reconnecting...");
        sseClient.stop();
        sseConnected = false;
        return;
    }

    if (millis() - tokenAcquiredMs >= TOKEN_REFRESH_INTERVAL_MS) {
        Serial.println("[SSE] Refreshing Firebase token cleanly...");
        sseClient.stop();
        sseConnected = false;
        firebaseRefreshIdToken();
        return;
    }

    while (sseClient.available()) {
        int ch = sseClient.read();
        if (ch < 0) break;
        lastSseActivityMs = millis();

        if (ch == '\n') {
            sseLineBuf[sseLineLen] = '\0';
            processSseLine(sseLineBuf);
            sseLineLen = 0;
            if (!sseConnected) return;
        } else if (sseLineLen < sizeof(sseLineBuf) - 1) {
            sseLineBuf[sseLineLen++] = (char)ch;
        }
    }
}

// -------------------- Built-in Offline Hardware Test Pattern (Font 2 = Rotation-Safe) --------------------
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
        case 0: r = v; g = t; b = p; break;
        case 1: r = q; g = v; b = p; break;
        case 2: r = p; g = v; b = t; break;
        case 3: r = p; g = q; b = v; break;
        case 4: r = t; g = p; b = v; break;
        default: r = v; g = p; b = q; break;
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
        if (dist < bestDist) { bestDist = dist; bestIdx = i; }
    }
    return bestIdx;
}

void drawFloydSteinbergSpectrum(int32_t x0, int32_t y0, int32_t w, int32_t h) {
    size_t rowBytes = (size_t)(w + 2) * 3 * sizeof(int16_t);
    int16_t *errCur = (int16_t *)ps_calloc(1, rowBytes);
    int16_t *errNxt = (int16_t *)ps_calloc(1, rowBytes);
    if (!errCur || !errNxt) { free(errCur); free(errNxt); return; }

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
            errCur[idx + 3] += er * 7; errCur[idx + 4] += eg * 7; errCur[idx + 5] += eb * 7;
            errNxt[idx - 3] += er * 3; errNxt[idx - 2] += eg * 3; errNxt[idx - 1] += eb * 3;
            errNxt[idx + 0] += er * 5; errNxt[idx + 1] += eg * 5; errNxt[idx + 2] += eb * 5;
            errNxt[idx + 3] += er * 1; errNxt[idx + 4] += eg * 1; errNxt[idx + 5] += eb * 1;
        }
        int16_t *tmp = errCur; errCur = errNxt; errNxt = tmp;
    }
    free(errCur);
    free(errNxt);
}

void renderSpectra6Showcase() {
    if (!epd || !epd->created()) return;
    setStatusLed(true);

    epd->setRotation(localShowcaseRotation);
    const int32_t W = epd->width();
    const int32_t H = epd->height();

    Serial.printf("[EPD] Rendering Spectra 6 Showcase (%ld x %ld, rot=%u)...\n", W, H, localShowcaseRotation);
    epd->fillScreen(TFT_WHITE);

    epd->drawRect(0, 0, W, H, TFT_BLACK);
    epd->drawRect(4, 4, W - 8, H - 8, TFT_BLACK);
    epd->drawRect(8, 8, W - 16, H - 16, TFT_RED);

    const int32_t margin = 36;
    const int32_t contentW = W - margin * 2;
    int32_t curY = 28;

    epd->fillRect(margin, curY, contentW, 78, TFT_BLACK);
    epd->setTextColor(TFT_WHITE, TFT_BLACK);
    epd->setTextDatum(ML_DATUM);
    epd->setTextSize(2);
    epd->drawString("XIAO EE02  |  13.3\" Spectra 6 Picture Frame", margin + 20, curY + 26, 2);

    epd->setTextSize(1);
    char subBuf[140];
    snprintf(subBuf, sizeof(subBuf), "Wi-Fi: %s  |  Mode: %s  |  Battery: %.2fV  |  KEY1: Sync  KEY2: Clear  KEY3: Test",
             WiFi.status() == WL_CONNECTED ? WiFi.localIP().toString().c_str() : "Setup secrets.h",
             cfg.mode.c_str(), readBatteryVoltage());
    epd->setTextColor(TFT_YELLOW, TFT_BLACK);
    epd->drawString(subBuf, margin + 20, curY + 58, 2);
    curY += 96;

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
        epd->drawString(SPECTRA6_PALETTE[i].name, sx + swatchW / 2, curY + swatchH / 2, 2);
    }
    curY += swatchH + 24;

    epd->setTextColor(TFT_BLACK, TFT_WHITE);
    epd->setTextDatum(TL_DATUM);
    epd->setTextSize(2);
    epd->drawString("2. 50% Checkerboard Mixed Tones (15 Pairs)", margin, curY, 2);
    curY += 36;

    struct PairLabel { uint8_t a; uint8_t b; const char *title; };
    static const PairLabel PAIRS[15] = {
        {2, 3, "Orange (R+Y)"},  {2, 5, "Purple (R+B)"},  {4, 5, "Teal (G+B)"},    {3, 4, "Lime (Y+G)"},    {2, 4, "Brown (R+G)"},
        {2, 1, "Pink (R+W)"},    {3, 1, "Cream (Y+W)"},   {4, 1, "Mint (G+W)"},    {5, 1, "Sky (B+W)"},     {3, 5, "Sage (Y+B)"},
        {0, 1, "Gray (K+W)"},    {0, 2, "Maroon (K+R)"},  {0, 3, "Olive (K+Y)"},   {0, 4, "Forest (K+G)"},  {0, 5, "Navy (K+B)"},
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
        epd->fillRect(px + 6, py + pairH - pillH - 6, pairW - 12, pillH, TFT_WHITE);
        epd->drawRect(px + 6, py + pairH - pillH - 6, pairW - 12, pillH, TFT_BLACK);
        epd->setTextColor(TFT_BLACK, TFT_WHITE);
        epd->setTextDatum(MC_DATUM);
        epd->drawString(PAIRS[idx].title, px + pairW / 2, py + pairH - pillH / 2 - 6, 2);
    }
    curY += rows * (pairH + 10) + 16;

    epd->setTextColor(TFT_BLACK, TFT_WHITE);
    epd->setTextDatum(TL_DATUM);
    epd->setTextSize(2);
    epd->drawString("3. Calibrated Floyd-Steinberg Spectrum", margin, curY, 2);
    epd->setTextSize(1);
    curY += 36;

    int32_t gradH = H - curY - margin;
    if (gradH > 60) {
        drawFloydSteinbergSpectrum(margin, curY, contentW, gradH);
        epd->drawRect(margin, curY, contentW, gradH, TFT_BLACK);
    }

    uint32_t t0 = millis();
    epd->update();
    Serial.printf("[EPD] Showcase refresh complete in %.1f s!\n", (millis() - t0) / 1000.0f);
    setStatusLed(false);
}

void clearPanelWhite() {
    if (!epd || !epd->created()) return;
    setStatusLed(true);
    Serial.println("[EPD] Clearing panel to pure WHITE (~30s)...");
    uint32_t t0 = millis();
    epd->setRotation(0);
    epd->fillScreen(TFT_WHITE);
    epd->update();
    Serial.printf("[EPD] White clear complete in %.1f s!\n", (millis() - t0) / 1000.0f);
    setStatusLed(false);
}

// -------------------- Battery Deep Sleep --------------------
void enterBatteryDeepSleep() {
    Serial.printf("[SLEEP] Entering Battery Deep Sleep for %lu s (or press KEY1/KEY2/KEY3 to wake)...\n",
                  (unsigned long)cfg.pollIntervalSec);

    reportTelemetry("Deep Sleep (Battery)");
    if (sseConnected) {
        sseClient.stop();
        sseConnected = false;
    }

    // Account for awake runtime + upcoming sleep duration in cached token age
    uint32_t awakeSec = max<uint32_t>(1, (millis() - tokenAcquiredMs) / 1000UL);
    rtcSession.tokenAgeSec = awakeSec + cfg.pollIntervalSec;

    WiFi.disconnect(true);
    WiFi.mode(WIFI_OFF);
    digitalWrite(LED_BUILTIN, HIGH);
    digitalWrite(PIN_BAT_EN, LOW);

    rtc_gpio_pullup_en((gpio_num_t)PIN_KEY1);
    rtc_gpio_pulldown_dis((gpio_num_t)PIN_KEY1);
    rtc_gpio_pullup_en((gpio_num_t)PIN_KEY2);
    rtc_gpio_pulldown_dis((gpio_num_t)PIN_KEY2);
    rtc_gpio_pullup_en((gpio_num_t)PIN_KEY3);
    rtc_gpio_pulldown_dis((gpio_num_t)PIN_KEY3);

    const uint64_t btnMask = (1ULL << PIN_KEY1) | (1ULL << PIN_KEY2) | (1ULL << PIN_KEY3);
    esp_sleep_enable_ext1_wakeup(btnMask, ESP_EXT1_WAKEUP_ANY_LOW);
    esp_sleep_enable_timer_wakeup((uint64_t)cfg.pollIntervalSec * 1000000ULL);

    Serial.flush();
    delay(40);
    esp_deep_sleep_start();
}

// -------------------- Arduino Setup & Main Loop --------------------
void setup() {
    pinMode(LED_BUILTIN, OUTPUT);
    digitalWrite(LED_BUILTIN, HIGH);

    pinMode(PIN_KEY1, INPUT_PULLUP);
    pinMode(PIN_KEY2, INPUT_PULLUP);
    pinMode(PIN_KEY3, INPUT_PULLUP);
    pinMode(PIN_BAT_EN, OUTPUT);
    digitalWrite(PIN_BAT_EN, LOW);

    Serial.begin(115200);
    esp_sleep_wakeup_cause_t wakeCause = esp_sleep_get_wakeup_cause();
    // Skip USB Serial wait on timed deep-sleep wakes to shave 2 full seconds off battery awake time!
    if (wakeCause != ESP_SLEEP_WAKEUP_TIMER) {
        uint32_t tWait = millis();
        while (!Serial && (millis() - tWait < 1800)) {
            delay(40);
        }
        delay(80);
    }

    Serial.println("\n[BOOT] XIAO EE02 13.3\" Spectra 6 Firebase Picture Frame");

    loadPersistedState();

    if (!psramFound()) {
        Serial.println("[FATAL] OPI PSRAM NOT FOUND!");
        while (true) { digitalWrite(LED_BUILTIN, !digitalRead(LED_BUILTIN)); delay(200); }
    }

    memset(epdStorage, 0, sizeof(epdStorage));
    epd = new (epdStorage) EPaper();
    if (!epd || !epd->created()) {
        Serial.println("[FATAL] Failed to allocate 960KB framebuffer in PSRAM!");
        while (true) { digitalWrite(LED_BUILTIN, !digitalRead(LED_BUILTIN)); delay(500); }
    }
    epd->begin();

    if (wakeCause == ESP_SLEEP_WAKEUP_EXT1) {
        uint64_t wakePins = esp_sleep_get_ext1_wakeup_status();
        if (wakePins & (1ULL << PIN_KEY1)) {
            Serial.println("[WAKE] Woken by KEY1 -> Forcing image refresh!");
            savePersistedImageId("");
        } else if (wakePins & (1ULL << PIN_KEY2)) {
            Serial.println("[WAKE] Woken by KEY2 -> Clearing screen white!");
            clearPanelWhite();
            savePersistedImageId("");
        } else if (wakePins & (1ULL << PIN_KEY3)) {
            Serial.println("[WAKE] Woken by KEY3 -> Rendering built-in showcase!");
            renderSpectra6Showcase();
            savePersistedImageId("");
        }
    }

    credentialsConfigured = areCredentialsConfigured();
    if (!credentialsConfigured) {
        Serial.println("[SETUP] firmware/include/secrets.h still has placeholder values.");
        Serial.println("[SETUP] Running in offline button-controlled mode until Wi-Fi + Firebase keys are added.");
        printDiagnostics();
        return;
    }

    if (ensureWiFiConnected() && ensureValidToken()) {
        syncControlNodeOnce();
        if (cfg.mode == "realtime") {
            openSseStream();
        } else if (cfg.mode == "deep_sleep") {
            enterBatteryDeepSleep();
        } else {
            reportTelemetry("Idle (Interval)");
            lastIntervalPollMs = millis();
        }
    } else if (cfg.mode == "deep_sleep") {
        enterBatteryDeepSleep();
    }
    printDiagnostics();
}

void loop() {
    // 1. Physical EE02 Button Polling
    if (digitalRead(PIN_KEY1) == LOW) {
        delay(40);
        if (digitalRead(PIN_KEY1) == LOW) {
            if (credentialsConfigured) {
                Serial.println("[BTN] KEY1 -> Forcing immediate Firebase sync...");
                savePersistedImageId("");
                syncControlNodeOnce();
            } else {
                localShowcaseRotation = (localShowcaseRotation == 3) ? 0 : 3;
                Serial.printf("[BTN] KEY1 -> Rotating offline showcase (rot=%u)\n", localShowcaseRotation);
                renderSpectra6Showcase();
            }
            while (digitalRead(PIN_KEY1) == LOW) delay(20);
        }
    }

    if (digitalRead(PIN_KEY2) == LOW) {
        delay(40);
        if (digitalRead(PIN_KEY2) == LOW) {
            Serial.println("[BTN] KEY2 -> Clearing panel to pure white");
            clearPanelWhite();
            savePersistedImageId("");
            while (digitalRead(PIN_KEY2) == LOW) delay(20);
        }
    }

    if (digitalRead(PIN_KEY3) == LOW) {
        delay(40);
        if (digitalRead(PIN_KEY3) == LOW) {
            Serial.println("[BTN] KEY3 -> Rendering built-in Spectra 6 Test Showcase");
            renderSpectra6Showcase();
            savePersistedImageId("");
            while (digitalRead(PIN_KEY3) == LOW) delay(20);
        }
    }

    // 2. USB Serial Commands
    if (Serial.available()) {
        char cmd = (char)Serial.read();
        if (cmd == 'f' || cmd == 'F') {
            savePersistedImageId("");
            syncControlNodeOnce();
        } else if (cmd == 't' || cmd == 'T') {
            renderSpectra6Showcase();
            savePersistedImageId("");
        } else if (cmd == 'w' || cmd == 'W') {
            clearPanelWhite();
            savePersistedImageId("");
        } else if (cmd == 'i' || cmd == 'I') {
            printDiagnostics();
        }
    }

    // 3. Cloud Sync Engine (Realtime SSE, Awake Interval, or Battery Deep Sleep)
    if (credentialsConfigured) {
        if (cfg.mode == "deep_sleep") {
            enterBatteryDeepSleep();
        } else if (cfg.mode == "realtime") {
            if (sseConnected) {
                pollSseStream();
            } else if (millis() - lastReconnectAttemptMs > 5000) {
                lastReconnectAttemptMs = millis();
                openSseStream();
            }
        } else {
            if (millis() - lastIntervalPollMs >= cfg.pollIntervalSec * 1000UL) {
                lastIntervalPollMs = millis();
                syncControlNodeOnce();
                if (cfg.mode != "deep_sleep") {
                    reportTelemetry("Idle (Interval)");
                }
            }
        }

        // Periodic telemetry heartbeat every 2 minutes while awake
        if (millis() - lastTelemetryMs > 120000UL && WiFi.status() == WL_CONNECTED) {
            reportTelemetry(cfg.mode == "realtime" ? "Listening (Realtime)" : "Idle (Interval)");
        }
    }

    delay(20);
}
