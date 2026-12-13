/**
 * GELIR-GIDER — DEDICATED PUSH SERVICE WORKER (Phase F9).
 *
 * Scope: /push/
 * Purpose: Web Push event handling and notification click navigation only.
 *
 * IMPORTANT F10 BOUNDARY NOTE:
 * Phase F10 owns full PWA capabilities (manifest, offline shell, asset caching,
 * install prompts, vite-plugin-pwa).
 * Phase F10 must preserve this F9 push registration or deliberately migrate it.
 * This worker MUST NOT intercept fetch, API requests, or static assets, and
 * MUST NOT implement offline caching.
 */

function sanitizeDeepLink(raw) {
	if (typeof raw !== "string") return "/";
	const trimmed = raw.trim();
	if (
		!trimmed.startsWith("/") ||
		trimmed.startsWith("//") ||
		trimmed.includes("\\")
	) {
		return "/";
	}
	try {
		const origin = self.location.origin;
		const resolved = new URL(trimmed, origin);
		if (resolved.origin !== origin) {
			return "/";
		}
		return `${resolved.pathname}${resolved.search}${resolved.hash}`;
	} catch {
		return "/";
	}
}

const UUID =
	/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Turns a payload into an SPA screen. The stored links name API paths (the
 * database enforces the card-due one), so they are resolved here.
 */
function appPath(data) {
	if (
		data?.type === "CREDIT_CARD_DUE" ||
		data?.type === "CREDIT_CARD_DUE_SOON"
	) {
		return UUID.test(data.creditCardId) && UUID.test(data.statementId)
			? `/cards/${data.creditCardId}/statements/${data.statementId}`
			: "/cards";
	}
	// The budget is shown on the dashboard.
	if (data?.type === "BUDGET_THRESHOLD") return "/";
	return sanitizeDeepLink(data?.deepLink);
}

self.addEventListener("push", (event) => {
	let payload = {};
	if (event.data) {
		try {
			payload = event.data.json();
		} catch {
			try {
				payload = { body: event.data.text() };
			} catch {
				payload = {};
			}
		}
	}

	const title =
		typeof payload.title === "string" && payload.title.trim()
			? payload.title.trim()
			: "Gelir-Gider Bildirimi";

	const body =
		typeof payload.body === "string" && payload.body.trim()
			? payload.body.trim()
			: "Yeni bir bildiriminiz var.";

	// Only relative same-origin paths are ever stored on the notification
	const deepLink = appPath(payload.data);

	const notificationOptions = {
		body,
		icon: "/favicon.ico",
		badge: "/favicon.ico",
		data: {
			deepLink,
		},
		// Privacy invariant: Never enrich notifications with financial numbers
	};

	event.waitUntil(self.registration.showNotification(title, notificationOptions));
});

self.addEventListener("notificationclick", (event) => {
	event.notification.close();

	const deepLink = sanitizeDeepLink(event.notification.data?.deepLink);

	event.waitUntil(
		self.clients
			.matchAll({ type: "window", includeUncontrolled: true })
			.then((clientList) => {
				const open = () => self.clients.openWindow?.(deepLink);
				const client = clientList.find((c) => "focus" in c);
				if (!client?.navigate) return open();
				// This worker's scope is /push/, so it usually controls no app
				// window and navigate() rejects: open a window instead.
				return client.navigate(deepLink).then(() => client.focus(), open);
			}),
	);
});
