import {
	createMemoryHistory,
	createRootRoute,
	createRoute,
	createRouter,
	RouterProvider,
} from "@tanstack/react-router";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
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

	it("does not take what was typed on one record to another record", async () => {
		const root = createRootRoute();
		const history = createMemoryHistory({ initialEntries: ["/r/a"] });
		const pages = createRouter({
			routeTree: root.addChildren([
				createRoute({
					getParentRoute: () => root,
					path: "/r/$id",
					component: () => <input aria-label="Not" />,
				}),
			]),
			history,
			defaultRemountDeps: router.options.defaultRemountDeps as never,
		});
		render(<RouterProvider router={pages as never} />);
		fireEvent.change(await screen.findByLabelText("Not"), {
			target: { value: "a" },
		});
		history.push("/r/b");
		await waitFor(() => expect(screen.getByLabelText("Not")).toHaveValue(""));
	});
});
