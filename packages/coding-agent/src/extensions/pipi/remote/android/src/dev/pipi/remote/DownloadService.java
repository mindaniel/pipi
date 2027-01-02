// Downloads a file the agent sent, in the background: a foreground service with a progress notification, so
// the download goes on with the screen off or the app closed (a WebView page stops when the screen goes off).
// Each piece is fetched from Telegram, opened (AES-256-GCM with the board key, authenticated data "f", as in
// remote/files.ts) and written to Downloads; a large file never sits in memory whole.
package dev.pipi.remote;

import android.app.DownloadManager;
import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.ContentValues;
import android.content.Intent;
import android.content.pm.ServiceInfo;
import android.net.Uri;
import android.os.IBinder;
import android.os.PowerManager;
import android.provider.MediaStore;
import java.io.ByteArrayOutputStream;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.net.URLEncoder;
import java.nio.charset.StandardCharsets;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.atomic.AtomicInteger;
import javax.crypto.Cipher;
import javax.crypto.Mac;
import javax.crypto.spec.GCMParameterSpec;
import javax.crypto.spec.SecretKeySpec;
import org.json.JSONArray;
import org.json.JSONObject;

public class DownloadService extends Service {
	static final String CHANNEL = "downloads";
	static final int TRIES = 3;

	/** One file at a time, in order; each gets its own notification. */
	private final ExecutorService worker = Executors.newSingleThreadExecutor();
	private final AtomicInteger waiting = new AtomicInteger();
	private int nextId = 100;

	@Override
	public IBinder onBind(Intent intent) {
		return null;
	}

	@Override
	public int onStartCommand(Intent intent, int flags, int startId) {
		if (intent == null) return START_NOT_STICKY;
		NotificationManager notes = getSystemService(NotificationManager.class);
		notes.createNotificationChannel(new NotificationChannel(CHANNEL, "Downloads", NotificationManager.IMPORTANCE_LOW));
		String token = intent.getStringExtra("token");
		String ref = intent.getStringExtra("ref");
		int id = nextId++;
		String name = "file";
		try {
			name = new JSONObject(ref).optString("name", "file");
		} catch (Exception ignored) {
			// Reported when the download starts.
		}
		startForeground(
			id,
			progress(name, 0, 0, "Waiting…").build(),
			ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC
		);
		waiting.incrementAndGet();
		worker.execute(() -> {
			run(id, token, ref);
			if (waiting.decrementAndGet() == 0) {
				stopForeground(STOP_FOREGROUND_DETACH);
				stopSelf();
			}
		});
		return START_NOT_STICKY;
	}

	@Override
	public void onDestroy() {
		worker.shutdownNow();
		super.onDestroy();
	}

	private Notification.Builder progress(String name, long done, long size, String text) {
		Notification.Builder note = new Notification.Builder(this, CHANNEL)
			.setSmallIcon(android.R.drawable.stat_sys_download)
			.setContentTitle(name)
			.setContentText(text)
			.setOngoing(true)
			.setOnlyAlertOnce(true);
		if (size > 0) note.setProgress(1000, (int) (done * 1000 / size), false);
		else note.setProgress(0, 0, true);
		return note;
	}

	private void show(int id, Notification note) {
		getSystemService(NotificationManager.class).notify(id, note);
	}

	private void run(int id, String token, String refJson) {
		PowerManager.WakeLock wake = getSystemService(PowerManager.class)
			.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "pipi:download");
		wake.acquire(60 * 60 * 1000L);
		String name = "file";
		Uri target = null;
		long began = System.currentTimeMillis();
		try {
			JSONObject ref = new JSONObject(refJson);
			name = ref.optString("name", "file");
			String mime = ref.optString("mime", "application/octet-stream");
			long size = ref.optLong("size", 0);
			JSONArray parts = ref.getJSONArray("parts");
			SecretKeySpec key = new SecretKeySpec(boardKey(token), "AES");
			ContentValues values = new ContentValues();
			values.put(MediaStore.Downloads.DISPLAY_NAME, name);
			values.put(MediaStore.Downloads.MIME_TYPE, mime);
			values.put(MediaStore.Downloads.IS_PENDING, 1);
			target = getContentResolver().insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, values);
			long done = 0;
			try (OutputStream out = getContentResolver().openOutputStream(target)) {
				for (int i = 0; i < parts.length(); i++) {
					String label = "Piece " + (i + 1) + " of " + parts.length() + " · " + mb(done) + " of " + mb(size);
					show(id, progress(name, done, size, label).build());
					byte[] plain = open(key, fetchPiece(token, parts.getJSONObject(i).getString("id")));
					out.write(plain);
					done += plain.length;
				}
			}
			if (done != size) throw new Exception("got " + done + " bytes of " + size);
			ContentValues ready = new ContentValues();
			ready.put(MediaStore.Downloads.IS_PENDING, 0);
			getContentResolver().update(target, ready, null, null);
			long seconds = (System.currentTimeMillis() - began) / 1000;
			Intent downloads = new Intent(DownloadManager.ACTION_VIEW_DOWNLOADS).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
			show(id, finished(name, "Saved to Downloads · " + mb(size) + " in " + seconds + " s", downloads));
		} catch (Exception error) {
			if (target != null) getContentResolver().delete(target, null, null);
			show(id, finished(name, "Failed: " + error.getMessage(), null));
		} finally {
			if (wake.isHeld()) wake.release();
		}
	}

	private Notification finished(String name, String text, Intent tap) {
		Notification.Builder note = new Notification.Builder(this, CHANNEL)
			.setSmallIcon(tap != null ? android.R.drawable.stat_sys_download_done : android.R.drawable.stat_notify_error)
			.setContentTitle(name)
			.setContentText(text)
			.setAutoCancel(true);
		if (tap != null) note.setContentIntent(PendingIntent.getActivity(this, 0, tap, PendingIntent.FLAG_IMMUTABLE));
		return note.build();
	}

	/** A piece from Telegram, tried a few times: the network may drop for a moment. */
	private static byte[] fetchPiece(String token, String fileId) throws Exception {
		Exception last = null;
		for (int attempt = 1; attempt <= TRIES; attempt++) {
			try {
				String api = "https://api.telegram.org/bot" + token + "/getFile?file_id=" + URLEncoder.encode(fileId, "UTF-8");
				JSONObject answer = new JSONObject(new String(get(api), StandardCharsets.UTF_8));
				if (!answer.optBoolean("ok")) throw new Exception(answer.optString("description", "getFile failed"));
				String path = answer.getJSONObject("result").getString("file_path");
				return get("https://api.telegram.org/file/bot" + token + "/" + path);
			} catch (Exception error) {
				last = error;
				Thread.sleep(3000L * attempt);
			}
		}
		throw last;
	}

	private static byte[] get(String url) throws Exception {
		HttpURLConnection connection = (HttpURLConnection) new URL(url).openConnection();
		connection.setConnectTimeout(30000);
		connection.setReadTimeout(120000);
		int status = connection.getResponseCode();
		try (InputStream in = status < 400 ? connection.getInputStream() : connection.getErrorStream()) {
			ByteArrayOutputStream body = new ByteArrayOutputStream();
			byte[] buffer = new byte[64 * 1024];
			if (in != null) for (int n; (n = in.read(buffer)) > 0; ) body.write(buffer, 0, n);
			if (status >= 400) throw new Exception("HTTP " + status + " " + body.toString("UTF-8").replaceAll("\\s+", " "));
			return body.toByteArray();
		}
	}

	private static byte[] open(SecretKeySpec key, byte[] sealed) throws Exception {
		Cipher cipher = Cipher.getInstance("AES/GCM/NoPadding");
		cipher.init(Cipher.DECRYPT_MODE, key, new GCMParameterSpec(128, sealed, 0, 12));
		cipher.updateAAD("f".getBytes(StandardCharsets.UTF_8));
		return cipher.doFinal(sealed, 12, sealed.length - 12);
	}

	/** HKDF-SHA256(token, salt "pipi-remote-v1", info "board"), 32 bytes: remote/frame.ts boardKey. */
	static byte[] boardKey(String token) throws Exception {
		Mac mac = Mac.getInstance("HmacSHA256");
		mac.init(new SecretKeySpec("pipi-remote-v1".getBytes(StandardCharsets.UTF_8), "HmacSHA256"));
		byte[] prk = mac.doFinal(token.getBytes(StandardCharsets.UTF_8));
		mac.init(new SecretKeySpec(prk, "HmacSHA256"));
		mac.update("board".getBytes(StandardCharsets.UTF_8));
		mac.update((byte) 1);
		return mac.doFinal();
	}

	private static String mb(long bytes) {
		return String.format(java.util.Locale.ROOT, "%.1f MB", bytes / 1048576.0);
	}
}
