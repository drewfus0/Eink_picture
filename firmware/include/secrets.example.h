#pragma once

// 2.4 GHz Wi-Fi credentials (make sure the external U.FL antenna is snapped onto the XIAO!)
#define WIFI_SSID               "YOUR_WIFI_SSID"
#define WIFI_PASSWORD           "YOUR_WIFI_PASSWORD"

// Firebase Spark Project credentials (see FIREBASE_SETUP.md)
#define FIREBASE_API_KEY        "YOUR_FIREBASE_WEB_API_KEY"
#define FIREBASE_DATABASE_URL   "https://YOUR_PROJECT_ID-default-rtdb.firebaseio.com"

// Dedicated ESP32 device user created in Firebase Console -> Authentication -> Users
#define FIREBASE_DEVICE_EMAIL    "ee02@eink.local"
#define FIREBASE_DEVICE_PASSWORD "YOUR_STRONG_DEVICE_PASSWORD"

// Device ID path under /devices/<DEVICE_ID>
#define FIREBASE_DEVICE_ID       "ee02"
