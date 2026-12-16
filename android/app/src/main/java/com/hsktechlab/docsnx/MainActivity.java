package com.hsktechlab.docsnx;

import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;

import androidx.activity.EdgeToEdge;

import com.getcapacitor.BridgeActivity;

public class MainActivity extends BridgeActivity {

    private final Handler handler = new Handler(Looper.getMainLooper());

    private final Runnable fixSafeArea = new Runnable() {
        @Override
        public void run() {
            if (bridge != null && bridge.getWebView() != null) {
                bridge.getWebView().evaluateJavascript(
                        "(function() {"
                                + "  const header = [...document.querySelectorAll('header, [role=banner]')]"
                                + "    .find(h => {"
                                + "      const r = h.getBoundingClientRect();"
                                + "      const s = getComputedStyle(h);"
                                + "      return s.display !== 'none' && s.visibility !== 'hidden' &&"
                                + "        r.height > 0 && r.top >= 0 && r.top < 120 &&"
                                + "        h.innerText.includes('DocsNX');"
                                + "    });"
                                + "  if (!header) return false;"
                                + "  if (!header.dataset.docsNxOriginalHeight) {"
                                + "    header.dataset.docsNxOriginalHeight ="
                                + "      getComputedStyle(header).height;"
                                + "  }"
                                + "  header.style.setProperty("
                                + "    'padding-top', 'env(safe-area-inset-top, 0px)', 'important');"
                                + "  header.style.setProperty("
                                + "    'height', 'calc(' + header.dataset.docsNxOriginalHeight +"
                                + "      ' + env(safe-area-inset-top, 0px))', 'important');"
                                + "  header.style.setProperty('box-sizing', 'border-box', 'important');"
                                + "  const nav = [...document.querySelectorAll('nav')].find(el => "
                                + "    el.innerText.includes('Billing') && el.innerText.includes('Settings'));"
                                + "  if (nav) {"
                                + "    nav.style.setProperty("
                                + "      'padding-bottom',"
                                + "      'calc(30px + env(safe-area-inset-bottom, 0px))',"
                                + "      'important');"
                                + "    nav.style.setProperty('box-sizing', 'border-box', 'important');"
                                + "  }"
                                + "  return true;"
                                + "})()",
                        null);
            }

            handler.postDelayed(this, 1000);
        }
    };

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        EdgeToEdge.enable(this);
        handler.postDelayed(fixSafeArea, 500);
    }

    @Override
    public void onDestroy() {
        handler.removeCallbacks(fixSafeArea);
        super.onDestroy();
    }
}