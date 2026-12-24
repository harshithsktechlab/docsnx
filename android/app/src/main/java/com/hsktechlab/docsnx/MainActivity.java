package com.hsktechlab.docsnx;

import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;

import androidx.activity.EdgeToEdge;

import com.getcapacitor.BridgeActivity;
import com.getcapacitor.BridgeWebViewClient;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebView;

public class MainActivity extends BridgeActivity {

    private final Handler handler = new Handler(Looper.getMainLooper());

    private final Runnable fixSafeArea = new Runnable() {
        @Override
        public void run() {
            if (bridge != null && bridge.getWebView() != null) {
                bridge.getWebView().evaluateJavascript(
                        "(function() {"
                                + "  const landingNav = [...document.querySelectorAll('nav')].find(el =>"
                                + "    el.classList.contains('fixed') && el.querySelector('img[alt=\"DocsNX\"]'));"
                                + "  if (landingNav) {"
                                + "    const mark = landingNav.querySelector('img[alt=\"DocsNX\"]');"
                                + "    ['width', 'height', 'min-width', 'min-height', 'max-width', 'max-height']"
                                + "      .forEach(property => mark.style.setProperty(property, '40px', 'important'));"
                                + "    mark.style.setProperty('object-fit', 'contain', 'important');"
                                + "    mark.style.setProperty('flex-shrink', '0', 'important');"
                                + "    landingNav.style.setProperty('padding-top',"
                                + "      'env(safe-area-inset-top, 0px)', 'important');"
                                + "    const menu = [...landingNav.querySelectorAll('div')].find(el =>"
                                + "      getComputedStyle(el).position === 'absolute' &&"
                                + "      el.innerText.includes('Features') && el.innerText.includes('Pricing'));"
                                + "    if (menu) menu.style.setProperty('top',"
                                + "      'calc(5rem + env(safe-area-inset-top, 0px))', 'important');"
                                + "  }"
                                + "  const header = [...document.querySelectorAll('header, [role=banner]')]"
                                + "    .find(h => {"
                                + "      const r = h.getBoundingClientRect();"
                                + "      const s = getComputedStyle(h);"
                                + "      return s.display !== 'none' && s.visibility !== 'hidden' &&"
                                + "        r.height > 0 && r.top >= 0 && r.top < 120 &&"
                                + "        h.innerText.includes('DocsNX');"
                                + "    });"
                                + "  if (!header) return !!landingNav;"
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
        bridge.setWebViewClient(new BridgeWebViewClient(bridge) {
            @Override
            public WebResourceResponse shouldInterceptRequest(WebView view, WebResourceRequest request) {
                android.net.Uri uri = request.getUrl();
                String path = uri.getEncodedPath();
                // Let WebView perform real HTTPS requests, including POST bodies and cookies.
                // Never fall through to the network for local page or bundle requests.
                if ("https".equals(uri.getScheme()) && bridge.getHost().equals(uri.getHost())
                        && path != null && (path.startsWith("/api/") || path.startsWith("/uploads/"))) {
                    return null;
                }
                return super.shouldInterceptRequest(view, request);
            }
        });
        EdgeToEdge.enable(this);
        handler.postDelayed(fixSafeArea, 500);
    }

    @Override
    public void onDestroy() {
        handler.removeCallbacks(fixSafeArea);
        super.onDestroy();
    }
}
