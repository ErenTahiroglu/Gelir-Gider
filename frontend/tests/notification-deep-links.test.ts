// Every notification must open a screen that exists. The stored payload links
// are fixed by database triggers (0046, 0059), so the push worker resolves them.
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { runInNewContext } from "node:vm";
import { describe, expect, it } from "vitest";
import { isSpaRoutePath } from "../../src/http/spa-router";

// The real server builders, loaded by a computed path so that the UI type
// check does not follow them into Worker-only code.
const eventsModule = "../../src/notifications/events";
const {
	buildBudgetThresholdPayload,
	buildCreditCardDuePayload,
	buildCreditCardDueSoonPayload,
	buildNoSpendCheckPayload,
} = (await import(/* @vite-ignore */ eventsModule)) as {
	[name in
		| "buildBudgetThresholdPayload"
		| "buildCreditCardDuePayload"
		| "buildCreditCardDueSoonPayload"
		| "buildNoSpendCheckPayload"]: (params: Record<string, string>) => {
		data: object;
	};
};

const ORIGIN = "https://app.example";
const CARD = "11111111-1111-4111-8111-111111111111";
const STATEMENT = "22222222-2222-4222-8222-222222222222";
const source = readFileSync(resolve(__dirname, "../public/push-sw.js"), "utf8");

type Listener = (event: unknown) => void;

/** Loads the real worker against a fake scope. */
function worker(windows: unknown[] = []) {
	const listeners = new Map<string, Listener>();
	const shown: Array<{ data: unknown }> = [];
	const opened: string[] = [];
	const self = {
		location: { origin: ORIGIN },
		addEventListener: (type: string, fn: Listener) => listeners.set(type, fn),
		registration: {
			showNotification: async (_title: string, options: { data: unknown }) => {
				shown.push(options);
			},
		},
		clients: {
			matchAll: async () => windows,
			openWindow: async (url: string) => {
				opened.push(url);
			},
		},
	};
	runInNewContext(source, { self, URL });
	const fire = async (type: string, event: Record<string, unknown>) => {
		let done: Promise<unknown> = Promise.resolve();
		listeners.get(type)?.({
			...event,
			waitUntil: (p: Promise<unknown>) => {
				done = p;
			},
		});
		await done;
	};
	return { fire, shown, opened };
}

/** Push the payload, click the notification, return the opened URL. */
async function clickThrough(payload: object): Promise<string | undefined> {
	const sw = worker();
	await sw.fire("push", { data: { json: () => payload } });
	await sw.fire("notificationclick", {
		notification: { close: () => {}, data: sw.shown[0]?.data },
	});
	return sw.opened[0];
}

const due = {
	statementId: STATEMENT,
	creditCardId: CARD,
	dueDate: "2026-06-15",
};

describe("notification deep links open a real screen", () => {
	it.each([
		["card due", buildCreditCardDuePayload(due)],
		["card due soon", buildCreditCardDueSoonPayload(due)],
	])("%s opens that statement", async (_name, payload) => {
		expect(await clickThrough(payload)).toBe(
			`/cards/${CARD}/statements/${STATEMENT}`,
		);
	});

	it("a budget alert opens the dashboard, which shows the budget", async () => {
		const payload = buildBudgetThresholdPayload({ periodMonth: "2026-06-01" });
		expect(await clickThrough(payload)).toBe("/");
	});

	it("every builder's link lands on an SPA route", async () => {
		for (const payload of [
			buildCreditCardDuePayload(due),
			buildCreditCardDueSoonPayload(due),
			buildBudgetThresholdPayload({ periodMonth: "2026-06-01" }),
			buildNoSpendCheckPayload({ localDate: "2026-06-15" }),
		]) {
			const url = await clickThrough(payload);
			expect(url && isSpaRoutePath(url), url).toBe(true);
		}
	});

	it("ids that are not UUIDs are never put in a path", async () => {
		const payload = buildCreditCardDuePayload({
			...due,
			creditCardId: "../../people",
		});
		expect(await clickThrough(payload)).toBe("/cards");
	});

	// The push worker's scope is /push/, so it controls no app window and
	// WindowClient.navigate() always rejects.
	it("opens a new window when an open one cannot be navigated", async () => {
		const sw = worker([
			{
				focus: async () => {},
				navigate: async () => {
					throw new TypeError("not controlled");
				},
			},
		]);
		await sw.fire("notificationclick", {
			notification: { close: () => {}, data: { deepLink: "/cards" } },
		});
		expect(sw.opened).toEqual(["/cards"]);
	});
});
