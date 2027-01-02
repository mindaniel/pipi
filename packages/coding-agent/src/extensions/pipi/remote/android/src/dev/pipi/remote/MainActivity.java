// pipi for Android: shows the phone page (remote/web on GitHub Pages) in a WebView.
//
// Why an app: browsers may not download Telegram files (api.telegram.org/file/... sends no CORS header), and
// the board and every sent file are such files. Here those downloads are done by the app and handed to the page
// with the header, so the page works unchanged. The app also gives the page a file picker for its + button and
// saves files the agent sends to Downloads.
package dev.pipi.remote;

import android.app.Activity;
import android.content.ContentValues;
import android.content.Intent;
import android.net.Uri;
import android.os.Bundle;
import android.provider.MediaStore;
import android.util.Base64;
import android.webkit.JavascriptInterface;
import android.webkit.ValueCallback;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.Toast;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.util.HashMap;
import java.util.Map;

public class MainActivity extends Activity {
	static final String SITE = "https://mindaniel.github.io/minh-mobile/pipi/";
	static final String SITE_HOST = "mindaniel.github.io";
	static final String TELEGRAM_FILES = "https://api.telegram.org/file/";
	static final int PICK_FILES = 1;

	private WebView web;
	private ValueCallback<Uri[]> picking;

	@Override
	protected void onCreate(Bundle state) {
		super.onCreate(state);
		web = new WebView(this);
		setContentView(web);
		WebSettings settings = web.getSettings();
		settings.setJavaScriptEnabled(true);
		settings.setDomStorageEnabled(true);
		// The page checks for this to use the app's file saving.
		settings.setUserAgentString(settings.getUserAgentString() + " pipi-app/1");
		web.setWebViewClient(new Client());
		web.setWebChromeClient(new Chrome());
		web.addJavascriptInterface(new Bridge(), "PipiApp");
		if (state != null) web.restoreState(state);
		else open(getIntent());
	}

	@Override
	protected void onSaveInstanceState(Bundle state) {
		super.onSaveInstanceState(state);
		web.saveState(state);
	}

	@Override
	protected void onNewIntent(Intent intent) {
		super.onNewIntent(intent);
		open(intent);
	}

	/** The page, with the token from a pipi://open#t=... link when there is one. */
	private void open(Intent intent) {
		Uri link = intent.getData();
		String fragment = link != null && "pipi".equals(link.getScheme()) ? link.getEncodedFragment() : null;
		web.loadUrl(fragment != null ? SITE + "#" + fragment : SITE);
	}

	@Override
	public void onBackPressed() {
		if (web.canGoBack()) web.goBack();
		else super.onBackPressed();
	}

	@Override
	protected void onActivityResult(int request, int result, Intent data) {
		if (request != PICK_FILES || picking == null) {
			super.onActivityResult(request, result, data);
			return;
		}
		Uri[] files = null;
		if (result == RESULT_OK && data != null) {
			if (data.getClipData() != null) {
				files = new Uri[data.getClipData().getItemCount()];
				for (int i = 0; i < files.length; i++) files[i] = data.getClipData().getItemAt(i).getUri();
			} else if (data.getData() != null) files = new Uri[] { data.getData() };
		}
		picking.onReceiveValue(files);
		picking = null;
	}

	private class Client extends WebViewClient {
		@Override
		public WebResourceResponse shouldInterceptRequest(WebView view, WebResourceRequest request) {
			String url = request.getUrl().toString();
			if (!"GET".equals(request.getMethod()) || !url.startsWith(TELEGRAM_FILES)) return null;
			try {
				HttpURLConnection connection = (HttpURLConnection) new URL(url).openConnection();
				connection.setConnectTimeout(30000);
				connection.setReadTimeout(120000);
				int status = connection.getResponseCode();
				InputStream body = status < 400 ? connection.getInputStream() : connection.getErrorStream();
				Map<String, String> headers = new HashMap<>();
				headers.put("Access-Control-Allow-Origin", "*");
				String type = connection.getContentType();
				return new WebResourceResponse(
					type != null ? type : "application/octet-stream",
					null,
					status,
					status < 400 ? "OK" : "Error",
					headers,
					body
				);
			} catch (Exception error) {
				return null;
			}
		}

		@Override
		public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
			Uri url = request.getUrl();
			if (SITE_HOST.equals(url.getHost())) return false;
			// Links in replies open in the browser.
			startActivity(new Intent(Intent.ACTION_VIEW, url));
			return true;
		}
	}

	private class Chrome extends WebChromeClient {
		@Override
		public boolean onShowFileChooser(WebView view, ValueCallback<Uri[]> callback, FileChooserParams params) {
			if (picking != null) picking.onReceiveValue(null);
			picking = callback;
			Intent pick = new Intent(Intent.ACTION_GET_CONTENT);
			pick.addCategory(Intent.CATEGORY_OPENABLE);
			pick.setType("*/*");
			pick.putExtra(Intent.EXTRA_ALLOW_MULTIPLE, params.getMode() == FileChooserParams.MODE_OPEN_MULTIPLE);
			try {
				startActivityForResult(Intent.createChooser(pick, "Send files"), PICK_FILES);
			} catch (Exception error) {
				picking = null;
				return false;
			}
			return true;
		}
	}

	/** A file being saved to Downloads, piece by piece: a large file never sits in memory whole. */
	private static class Saving {
		final String name;
		final Uri target;
		final OutputStream out;

		Saving(String name, Uri target, OutputStream out) {
			this.name = name;
			this.target = target;
			this.out = out;
		}
	}

	private final Map<String, Saving> saving = new HashMap<>();
	private int nextSave = 1;

	/** window.PipiApp in the page. */
	private class Bridge {
		/** Starts saving a file the agent sent to Downloads; hidden there until finish. Returns its id, or "" on failure. */
		@JavascriptInterface
		public synchronized String begin(String name, String mime) {
			try {
				ContentValues values = new ContentValues();
				values.put(MediaStore.Downloads.DISPLAY_NAME, name);
				values.put(MediaStore.Downloads.MIME_TYPE, mime);
				values.put(MediaStore.Downloads.IS_PENDING, 1);
				Uri target = getContentResolver().insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, values);
				String id = String.valueOf(nextSave++);
				saving.put(id, new Saving(name, target, getContentResolver().openOutputStream(target)));
				return id;
			} catch (Exception error) {
				toast("Could not save " + name + ": " + error.getMessage());
				return "";
			}
		}

		/** Writes the next piece (base64) of a file begun with begin. */
		@JavascriptInterface
		public synchronized boolean append(String id, String base64) {
			Saving file = saving.get(id);
			if (file == null) return false;
			try {
				file.out.write(Base64.decode(base64, Base64.DEFAULT));
				return true;
			} catch (Exception error) {
				abort(id, error.getMessage());
				return false;
			}
		}

		/** Finishes a file: it shows in Downloads. An empty error instead drops it. */
		@JavascriptInterface
		public synchronized void finish(String id, String error) {
			Saving file = saving.get(id);
			if (file == null) return;
			if (error != null && !error.isEmpty()) {
				abort(id, error);
				return;
			}
			saving.remove(id);
			try {
				file.out.close();
				ContentValues values = new ContentValues();
				values.put(MediaStore.Downloads.IS_PENDING, 0);
				getContentResolver().update(file.target, values, null, null);
				toast("Saved " + file.name + " to Downloads");
			} catch (Exception failure) {
				toast("Could not save " + file.name + ": " + failure.getMessage());
			}
		}

		/**
		 * Downloads a file the agent sent (its FileRef as JSON) in the background, with a progress notification;
		 * it goes on with the screen off. Returns at once.
		 */
		@JavascriptInterface
		public void fetch(String token, String ref) {
			if (checkSelfPermission(android.Manifest.permission.POST_NOTIFICATIONS) != android.content.pm.PackageManager.PERMISSION_GRANTED)
				runOnUiThread(() -> requestPermissions(new String[] { android.Manifest.permission.POST_NOTIFICATIONS }, 2));
			Intent start = new Intent(MainActivity.this, DownloadService.class);
			start.putExtra("token", token);
			start.putExtra("ref", ref);
			startForegroundService(start);
		}

		/** Saves a small file in one call (pages from before begin/append/finish). */
		@JavascriptInterface
		public void save(String name, String base64, String mime) {
			String id = begin(name, mime);
			if (!id.isEmpty() && append(id, base64)) finish(id, "");
		}

		private void abort(String id, String why) {
			Saving file = saving.remove(id);
			if (file == null) return;
			try {
				file.out.close();
			} catch (Exception ignored) {
				// Dropped below anyway.
			}
			getContentResolver().delete(file.target, null, null);
			toast("Could not save " + file.name + ": " + why);
		}
	}

	private void toast(String text) {
		runOnUiThread(() -> Toast.makeText(this, text, Toast.LENGTH_LONG).show());
	}
}
