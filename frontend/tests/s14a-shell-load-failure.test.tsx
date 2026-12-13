import { render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { LazyAppShell } from "../src/components/layout/LazyAppShell";

vi.mock("../src/components/layout/AppShell", () => {
	throw new Error("chunk could not load");
});

describe("shell chunk failure", () => {
	it("says so in Turkish and offers a reload instead of a blank page", async () => {
		vi.spyOn(console, "error").mockImplementation(() => {});
		render(
			<LazyAppShell>
				<p>gizli içerik</p>
			</LazyAppShell>,
		);

		expect(await screen.findByRole("alert")).toHaveTextContent(
			"Ekran yüklenemedi",
		);
		expect(
			screen.getByRole("button", { name: "Sayfayı yenile" }),
		).toBeInTheDocument();
		expect(screen.queryByText("gizli içerik")).not.toBeInTheDocument();
	});
});
