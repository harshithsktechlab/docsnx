import type { CapacitorConfig } from "@capacitor/cli";

const config: CapacitorConfig = {
  appId: "com.hsktechlab.docsnx",
  appName: "DocsNX",
  webDir: "www",
  server: {
    // Local WebView origin, preserving same-site HttpOnly API sessions.
    hostname: "www.docsnx.com",
    androidScheme: "https",
    cleartext: false,
  },
  plugins: {
    SystemBars: {
      insetsHandling: "css",
      style: "DARK",
    },
  },
};

export default config;
