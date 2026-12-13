# Spectra 6 E-Ink Cloud Picture Frame & Dithering Studio

A cloud-connected **13.3" E Ink Spectra™ 6 (`1600×1200` 6-color)** picture frame powered by the **Seeed Studio XIAO ePaper Display Board EE02 (`XIAO ESP32-S3 Plus`)**, paired with a browser-based **Spectra 6 Dithering Workbench & Frame Manager**.

Designed from the ground up to run **100% within Firebase's free Spark tier** (Authentication + Realtime Database + Static Hosting — no Cloud Storage bucket or billing card required) while doing all heavy image math in the browser so the ESP32 stays fast, simple, and rock-solid.

![Seeed Studio XIAO EE02 & 13.3" Spectra 6 Kit](./image.png)

---

## Key Features

### 1. Spectra 6 Web Dithering Studio (`web/`)
* **Zero-Build ES Modules + Web Worker:** Runs entirely client-side using a `64×64×64` (262,144-entry) 3D color lookup table (LUT) inside a dedicated Web Worker—renders all **6 full-resolution (`1600×1200`) algorithm previews in ~150–300 ms**.
* **6 Side-by-Side Dithering Algorithms:**
  1. **Floyd–Steinberg** — Classic serpentine photo error diffusion.
  2. **Atkinson** — High-contrast 6/8 error diffusion with crisp highlights and clean paper whites.
  3. **Stucki** — Wide 3-row (42-divisor) kernel for smooth gradients with minimal worm artifacts.
  4. **Bayer 8×8 Ordered** — Deterministic crosshatch threshold matrix; ideal for UI, text, and poster art.
  5. **Checkerboard Optical Pair Mix** — Inspired by [My Embedded Stuff](https://myembeddedstuff.com/e-ink-spectra-6-color); mixes the 6 native pigments into 51 optical single/two-color tones using 50% checkerboards and 4×4 Bayer sub-patterns without error bleed.
  6. **Blue-Noise Pair Mix** — Inspired by `epd-dither`; uses Interleaved Gradient Noise over linear-light two-pigment mixes for organic stippling with sharp edge preservation.
* **Reflective Ink Calibration & Perceptual Matching:**
  * Matches against **measured physical Spectra 6 reflectance swatches** rather than naive glowing sRGB primaries (`#FF0000`, `#00FF00`, etc.).
  * Supports **Oklab perceptual**, **Redmean weighted**, and **Linear RGB** color distance metrics.
  * Instant toggle between **Realistic Matte E-Ink Paper Simulation** and **Vivid Digital Pixels**, plus a **1:1 Actual Pixel Inspector**.
* **Pre-Dither Image Prep:**
  * Landscape (`1600×1200`) & Portrait (`1200×1600`) framing, Cover/Fit modes, Zoom, Pan, 90° rotation, and selectable Mat/Background fill colors.
  * **Auto Fake-Checkerboard / Outer BG Stripper:** Detects JPEGs with baked-in grey/white "fake transparent PNG" checkerboards and flood-fills outer backgrounds into real transparency.
  * Sliders for **Saturation** (default `128%` sweet spot for Spectra 6), **Contrast**, **Brightness**, **Gamma**, **Warmth**, **Edge Sharpen** (3×3 unsharp mask), and **Dither Bleed Strength**.

### 2. In-Page Saved Frame Library (`Recent 10` & `★ Favorites`)
* **Compact Payload-Only Storage:** Does **not** store original photos or duplicate PNG/JPEG thumbnails. Only the compressed 4-bit device payload (`~150–250 KB` zlib) is saved in Firebase, unpacked losslessly back to a `1600×1200` canvas in-browser via `DecompressionStream('deflate')`, and cached locally in `IndexedDB`.
* **Deduplicated Reference Counting:**
  * **Recent History** automatically retains the last **10** frames sent to the display and garbage-collects older blobs.
  * **★ Permanent Favorites** keeps starred frames indefinitely (sharing a single `/image_blobs/{id}` record with Recent until removed from both).
  * One-click **Display on Frame** (automatically re-orients saved frames on the fly if you've changed the physical frame's mounting rotation since uploading!), **Rename (`✎`)**, and **1:1 Pixel Inspection**.

### 3. User Onboarding & Role-Based Access
* **Google Sign-In + Access Request Workflow:** Visitors can sign in with Google and click **Request Access** (with an optional note).
* **1-Click Admin Approval:** The Admin sees a live pending counter on the **Users** button in the top bar to **Approve**, **Dismiss**, or **Revoke** guest accounts in real time.
* **Enforced Permissions & Payload Validation:** Approved Guests can push images and trigger saved library frames; **Device Settings** and hardware commands remain strictly locked to the Admin, and server-side `.validate` rules enforce schema and payload size caps inside [`database.rules.json`](./database.rules.json).

### 4. Lightweight ESP32-S3 Firmware (`firmware/`)
* **Three Power & Sync Modes:**
  * **Realtime SSE (`realtime`):** Persistent zero-heap-churn HTTPS Server-Sent Events connection on `/devices/ee02/control` (`<350 bytes`) for sub-second push updates over USB power.
  * **Interval Poll (`interval`):** Periodic HTTPS polling while keeping USB Serial awake.
  * **Battery Deep Sleep (`deep_sleep`):** Powers down Wi-Fi and enters `<100 µA` ESP32-S3 deep sleep between `pollIntervalSec` checks, waking instantaneously on RTC timer or physical button press (`KEY1` / `KEY2` / `KEY3` via `ext1` RTC wakeup).
* **NVS State Persistence:** Stores the currently displayed `imageId` and `commandNonce` in ESP32 NVS flash so power cycles and deep-sleep wakeups **never** trigger redundant 30-second e-ink refreshes when the artwork hasn't changed.
* **Hardware ROM Decompression:** Downloads the Base64 zlib payload straight into **8 MB OPI PSRAM** and inflates `960,000` bytes directly into the `Seeed_GFX` 4bpp framebuffer in **`<50 ms`** using the ESP32-S3's built-in ROM `miniz` (`tinfl_decompress`) with RFC 1950 Adler-32 checksum verification.
* **Offline Hardware Showcase & Physical Controls:** Works offline out of the box via the EE02's onboard buttons and USB Serial commands.

---

## Architecture

```mermaid
flowchart LR
  subgraph Browser["Web Dithering Studio (Firebase Hosting)"]
    UI["Crop + Pre-Dither Tuning"] --> WW["Web Worker (3D Oklab LUT + 6 Dither Algos)"]
    WW --> Pack["4bpp Nibble Packer + Deflate (960 KB -> ~180 KB)"]
  end

  subgraph Firebase["Firebase Spark (Free Tier)"]
    Auth["Firebase Auth (Google + Device User)"]
    Ctrl["RTDB /devices/ee02/control (~300 B)"]
    Blobs["RTDB /images/current & /image_blobs/{id}"]
    Tel["RTDB /devices/ee02/telemetry"]
  end

  subgraph Device["XIAO EE02 (ESP32-S3 Plus + 13.3'' Spectra 6)"]
    SSE["HTTPS SSE Stream Listener"]
    PSRAM["8 MB OPI PSRAM + ROM miniz Inflate"]
    EPD["Seeed_GFX Dual-CS SPI -> EL133UF1 Panel"]
  end

  Pack -->|"1. Upload zlibB64"| Blobs
  Pack -->|"2. Bump imageId"| Ctrl
  Ctrl ==>|"3. Instant SSE event (<200ms)"| SSE
  SSE -->|"4. HTTPS GET zlibB64"| PSRAM
  Blobs --> PSRAM
  PSRAM -->|"5. Full 6-color refresh (~30s)"| EPD
  Device -.->|"Battery V, RSSI, Status"| Tel
  Tel -.->|"Live status pill"| Browser
```

---

## Hardware Requirements & Setup Notes

* **Kit:** Seeed Studio **XIAO ePaper DIY Kit EE02 for 13.3" Spectra™ 6 E-Ink** (`SKU: E26010501` / `100067144`)
  * Driver Board: **XIAO ePaper Display Board EE02** (powered by **XIAO ESP32-S3 Plus** — 16 MB Flash, 8 MB OPI PSRAM)
  * Display Panel: **13.3" E Ink Spectra™ 6** (`EL133UF1` / `T133A01`, `1200×1600` native portrait / `1600×1200` landscape, 60-pin 0.5mm FPC)

### Important Hardware Gotchas
1. **Snap on the External 2.4 GHz U.FL Antenna:** Always attach the included stick-on antenna before testing Wi-Fi/TLS downloads.
2. **Cold-Plug the 60-Pin FPC Ribbon:** Seat and latch the display ribbon cable **while USB and battery power are disconnected**.
3. **OPI PSRAM (`qio_opi`) is Mandatory:** A single 4-bit `1200×1600` frame buffer is `960,000 bytes` (~937 KB), exceeding internal SRAM. `board_build.arduino.memory_type = qio_opi` and `-DBOARD_HAS_PSRAM` must stay enabled in [`firmware/platformio.ini`](./firmware/platformio.ini).
4. **First-Time USB Wakeup (`BOOT` + `RESET`):** Factory firmware enters deep sleep, shutting down native USB enumeration. For your very first flash, hold **`BOOT`** on the XIAO, tap **`RESET`**, and release **`BOOT`**.
5. **`Seeed_GFX` `_grayLevel` Workaround:** Upstream `Seeed_GFX` leaves `EPaper::_grayLevel` uninitialized if heap-allocated; [`firmware/src/main.cpp`](./firmware/src/main.cpp) uses zero-initialized aligned static storage + placement `new` so `epd->update()` never skips SPI refresh.

### Physical Buttons & USB Serial Commands (`115200` baud)

| EE02 Button / GPIO | Serial Key | Action |
| :--- | :---: | :--- |
| **`KEY1`** (`GPIO 2`) | `f` | Force immediate Firebase sync & re-pull current image *(or toggle rotation when offline)* |
| **`KEY2`** (`GPIO 3`) | `w` | Clear the 13.3" panel to pure Paper White (~30s refresh) |
| **`KEY3`** (`GPIO 5`) | `t` | Render the built-in offline Spectra 6 Hardware Showcase (6 solids + 15 pairs + gradient) |
| — | `i` | Print chip, heap, OPI PSRAM, battery/rail voltage, and Wi-Fi/SSE diagnostics |

---

## Repository Structure

```text
Eink_picture/
├── firmware/
│   ├── include/
│   │   ├── driver.h               # Seeed_GFX combo macro (BOARD_SCREEN_COMBO 510 + EE02)
│   │   ├── secrets.example.h      # Template for Wi-Fi & Firebase device credentials
│   │   └── secrets.h              # Gitignored local Wi-Fi & Firebase credentials
│   ├── src/
│   │   └── main.cpp               # ESP32-S3 Wi-Fi, Firebase Auth/SSE, ROM miniz inflate & EPD driver
│   └── platformio.ini             # PlatformIO config (XIAO ESP32-S3, OPI PSRAM, Seeed_GFX, ArduinoJson)
├── web/
│   ├── index.html                 # Dithering Studio, Saved Library & Admin User Manager UI
│   ├── styles.css                 # Dark-mode workbench styling
│   ├── app.js                     # Main UI logic, fake-BG stripper, Firebase sync, 4bpp zlib unpacker
│   ├── dither-worker.js           # Web Worker: Oklab 3D LUT, 6 dithering engines & Seeed_GFX 4bpp packer
│   ├── firebase-config.js         # Firebase Web App config, DEVICE_ID & ADMIN_EMAIL
│   └── firebase-config.example.js # Template Firebase Web App config
├── database.rules.json            # Role-based Firebase RTDB security rules (Admin, Guests, EE02 Device)
├── firebase.json                  # Firebase CLI deployment config (Hosting + RTDB Rules)
└── FIREBASE_SETUP.md              # Step-by-step Firebase Spark project setup checklist
```

---

## Getting Started

### 1. Set Up Firebase (Free Spark Plan)
Follow [**`FIREBASE_SETUP.md`**](./FIREBASE_SETUP.md) to:
1. Create a Firebase project on the **Spark ($0/month)** plan.
2. Enable **Authentication** → **Google** (for Web Studio users) and **Email/Password** (add one device user, e.g. `ee02@eink.local`, for the ESP32).
3. Create a **Realtime Database** and set your admin Gmail address inside [`database.rules.json`](./database.rules.json) and [`web/firebase-config.js`](./web/firebase-config.js) (`ADMIN_EMAIL`).
4. Paste your Web App `firebaseConfig` object into [`web/firebase-config.js`](./web/firebase-config.js) *(keep the leading `export const firebaseConfig = ...`)*.

> **Custom Domain Tip:** If hosting on a custom domain, add that hostname under **Firebase Console → Authentication → Settings → Authorized domains** so Google OAuth popups are permitted.

### 2. Configure & Flash the EE02 Firmware
1. Copy [`firmware/include/secrets.example.h`](./firmware/include/secrets.example.h) to `firmware/include/secrets.h` and fill in your 2.4 GHz Wi-Fi credentials, `FIREBASE_API_KEY`, `FIREBASE_DATABASE_URL`, and `ee02@eink.local` password.
2. Build, flash, and open the Serial Monitor with PlatformIO:
   ```powershell
   pio run -d firmware -t upload -t monitor
   ```

### 3. Run or Deploy the Web Studio
* **Run locally (no build step required):**
  ```powershell
  python -m http.server 8080 --directory web
  ```
  Then open `http://localhost:8080` *(works offline in Local Studio Mode even before Firebase keys are configured)*.

* **Deploy Web Studio & Security Rules to Firebase:**
  ```powershell
  firebase deploy --only database,hosting
  ```

### 4. Wireless OTA Firmware Updates (After First USB Flash)
Once the OTA-capable firmware (`v1.1.0+`) is flashed via USB once, future firmware updates can be pushed wirelessly over HTTPS (even across **Battery Deep Sleep**—queued updates install automatically on the next check-in or `KEY1` button press):

1. Build, MD5-sign, and publish the new binary to Firebase Static Hosting (`/ota/firmware.bin` + `/ota/manifest.json`):
   ```powershell
   .\deploy-ota.ps1 -Version "1.1.1"
   ```
2. Open the Web Studio as Admin → **4. EE02 Device Settings** → click **`Push OTA Update -> v1.1.1`**.
   *(Uses ESP32 dual-partition `Update.h` with MD5 integrity verification, low-battery voltage guard `>= 3.45V`, and NVS anti-boot-loop protection.)*

---

## Firebase Realtime Database Schema

```text
/users/{uid}                  # Approved Guest accounts ({ email, displayName, role: "guest", approvedAt })
/access_requests/{uid}        # Pending Guest access requests ({ email, displayName, note, requestedAt })
/image_blobs/{imageId}        # Single source of truth for each image:
                              #   ├── meta: { imageId, label, algo, mount, rawBytes, compressedBytes, createdAt, createdBy }
                              #   └── zlibB64: "<deflate-compressed 4bpp Spectra 6 payload>"
/images/current               # Lightweight active link ({ imageId, setAt, setBy })
/gallery/recent/{imageId}     # Rolling last-10 link list ({ imageId, sentAt, sentBy })
/gallery/favorites/{imageId}  # Permanent favorites link list ({ imageId, favoritedAt, favoritedBy })
/devices/ee02/control         # ~300B SSE trigger node ({ imageId, command, commandNonce, config })
/devices/ee02/telemetry       # Live EE02 status ({ status, lastSeenAt, mode, pollIntervalSec, batteryV, rssi, activeImageId })
```
