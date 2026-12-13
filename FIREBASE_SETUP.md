# Firebase Setup Guide — Spectra 6 E-Ink Picture Frame

1. Create a new **Spark (Free $0/mo)** project in [Firebase Console](https://console.firebase.google.com/).
2. **Build → Authentication → Sign-in method**:
   - Enable **Google** (for you in the Web Studio).
   - Enable **Email/Password** (for the ESP32 device).
   - Under **Authentication → Users**, click **Add user** and create:
     - Email: `ee02@eink.local`
     - Password: `<generate strong password>`
3. **Build → Realtime Database → Create Database**:
   - Start in locked mode, note your `databaseURL`, then under **Rules** publish `database.rules.json` after replacing `YOUR_EMAIL@gmail.com` with your Gmail address.
4. **Project Settings → Your apps → Web (`</>`)**:
   - Register `eink-web-studio` and copy `firebaseConfig` into `web/firebase-config.js`.
5. Copy Wi-Fi + Firebase keys + `ee02@eink.local` password into `firmware/include/secrets.h`.
6. Run locally anytime with:
   ```powershell
   python -m http.server 8080 --directory "c:\Users\drewf\vscode\Eink_picture\web"
   ```
   Or deploy to Firebase Hosting with `firebase deploy --only hosting,database`.
