// Keeps the app opening offline. App files: network first so updates show up at once, the cache when offline.
// Telegram calls are not touched.
const CACHE = "pipi-v3";
const SHELL = ["./", "index.html", "app.js", "style.css", "manifest.webmanifest", "icon.svg", "icon-180.png", "icon-192.png", "icon-512.png"];

self.addEventListener("install", (event) => {
	event.waitUntil(
		caches
			.open(CACHE)
			.then((cache) => cache.addAll(SHELL.map((p) => new Request(p, { cache: "no-cache" }))))
			.then(() => self.skipWaiting()),
	);
});

self.addEventListener("activate", (event) => {
	event.waitUntil(
		caches
			.keys()
			.then((keys) => Promise.all(keys.filter((k) => k.startsWith("pipi-") && k !== CACHE).map((k) => caches.delete(k))))
			.then(() => self.clients.claim()),
	);
});

self.addEventListener("fetch", (event) => {
	const url = new URL(event.request.url);
	if (event.request.method !== "GET" || url.origin !== self.location.origin) return;
	event.respondWith(
		fetch(event.request, { cache: "no-cache" })
			.then((res) => {
				const copy = res.clone();
				caches.open(CACHE).then((cache) => cache.put(event.request, copy));
				return res;
			})
			.catch(() => caches.match(event.request).then((hit) => hit ?? Response.error())),
	);
});
