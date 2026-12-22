package ro.campermaps.app;

import android.os.Bundle;
import android.os.SystemClock;
import android.view.Display;
import android.view.WindowManager;
import android.webkit.RenderProcessGoneDetail;
import android.webkit.WebView;
import androidx.activity.EdgeToEdge;
import com.getcapacitor.BridgeActivity;
import com.getcapacitor.WebViewListener;

public class MainActivity extends BridgeActivity {

    // Survives recreate(): stops a page that keeps crashing from restarting forever.
    private static long lastRestart = -60_000;

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        EdgeToEdge.enable(this);
        useHighestRefreshRate();
        getBridge().addWebViewListener(
            new WebViewListener() {
                @Override
                public boolean onRenderProcessGone(WebView webView, RenderProcessGoneDetail detail) {
                    // Android may end the page to free memory. Reload it instead of closing the app.
                    long now = SystemClock.elapsedRealtime();
                    if (now - lastRestart < 30_000) return false;
                    lastRestart = now;
                    runOnUiThread(MainActivity.this::recreate);
                    return true;
                }
            }
        );
    }

    /** Smooth map movement on 120/144 Hz screens; the system still lowers the rate when nothing moves. */
    private void useHighestRefreshRate() {
        Display display = getWindowManager().getDefaultDisplay();
        Display.Mode best = display.getMode();
        for (Display.Mode mode : display.getSupportedModes()) {
            boolean sameSize = mode.getPhysicalWidth() == best.getPhysicalWidth() && mode.getPhysicalHeight() == best.getPhysicalHeight();
            if (sameSize && mode.getRefreshRate() > best.getRefreshRate()) best = mode;
        }
        WindowManager.LayoutParams attributes = getWindow().getAttributes();
        attributes.preferredDisplayModeId = best.getModeId();
        getWindow().setAttributes(attributes);
    }
}
