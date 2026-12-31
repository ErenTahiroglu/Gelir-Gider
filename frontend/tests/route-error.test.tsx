import {
	createMemoryHistory,
	createRootRoute,
	createRouter,
	RouterProvider,
} from "@tanstack/react-router";
import { fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { router } from "../src/App";

describe("a page that cannot be shown", () => {
	afterEach(() => vi.restoreAllMocks());

	it("says so in Turkish, without the error itself, and can be reloaded", async () => {
		vi.spyOn(console, "error").mockImplementation(() => {});
		const reload = vi.fn();
		vi.stubGlobal("location", { ...window.location, reload });
		const { defaultErrorComponent } = router.options;
		const broken = createRouter({
			routeTree: createRootRoute({
				component: () => {
					throw new Error("Failed to fetch /assets/x.js secret 123,45");
				},
			}),
			history: createMemoryHistory(),
			...(defaultErrorComponent ? { defaultErrorComponent } : {}),
		});
		render(<RouterProvider router={broken as never} />);
		const alert = await screen.findByRole("alert");
		expect(alert).toHaveTextContent(/Sayfa açılamadı/);
		expect(document.body).not.toHaveTextContent(/secret|went wrong/);
		fireEvent.click(screen.getByRole("button", { name: "Yeniden yükle" }));
		expect(reload).toHaveBeenCalled();
		vi.unstubAllGlobals();
	});
});
