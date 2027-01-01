import type { CapacitorConfig } from "@capacitor/cli";

const config: CapacitorConfig = {
  appId: "com.hsktechlab.docsnx",
  appName: "DocsNX",
  server: {
    url: "https://www.docsnx.com",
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
