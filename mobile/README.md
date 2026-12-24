# Android frontend

Run `npm ci` with Node 22.23 or later. Set JAVA_HOME to JDK 21 and ANDROID_HOME to the Android SDK.
Use `npm run android:run` to bundle the screens, sync Capacitor and launch Android.
Run `npm run android:build` before building a signed APK in Android Studio.
The generated www folder and Android assets are ignored. A plain Capacitor sync cannot compile the screens.

The WebView origin is https://www.docsnx.com for same-origin HttpOnly cookies.
Capacitor serves the HTML, scripts, styles and navigation from the APK.
MainActivity passes /api/ and /uploads/ to HTTPS. Never set server.url for this build.
The mobile entry opens the dashboard for a valid session and otherwise uses login.
The server-rendered marketing homepage and preview pages are excluded.
The Next.js server and its API authorization remain required. Do not add server imports to client pages.
The build reads NEXT_PUBLIC_ variables from the process environment. Never include secrets there.

After building, run `node --experimental-strip-types mobile/smoke.mts` with Playwright Chromium installed
or set MOBILE_BROWSER to msedge. Tests mock all network requests.
Before release, check signed-in navigation, workspace switching, file transfers,
OAuth, billing and notifications on a test account. The browser service worker is removed during upgrades.
Offline startup does not grant access to records or queue changes.
