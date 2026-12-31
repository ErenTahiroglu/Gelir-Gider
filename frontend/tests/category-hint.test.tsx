import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import * as api from "../src/api/manual-expenses-api";
import { CategoryHint } from "../src/components/common/CategoryHint";

vi.mock("../src/api/manual-expenses-api");
const categories = [{ id: "cat-market", name: "Market" }];
const use = vi.fn();
const show = (merchant: string, chosen = "") => {
	const ui = (text: string) => (
		<QueryClientProvider client={client}>
			<CategoryHint
				merchant={text}
				chosen={chosen}
				categories={categories}
				onUse={use}
			/>
		</QueryClientProvider>
	);
	const client = new QueryClient();
	const { rerender } = render(ui(merchant));
	return (text: string) => rerender(ui(text));
};

describe("the category hint", () => {
	beforeEach(() => {
		vi.resetAllMocks();
		vi.mocked(api.fetchCategorySuggestion).mockResolvedValue({
			categoryId: "cat-market",
		});
	});

	it("offers the last category of the shop and sets it only on a press", async () => {
		show("Migros");
		const button = await screen.findByRole("button", { name: /Market/ });
		expect(use).not.toHaveBeenCalled();
		fireEvent.click(button);
		expect(use).toHaveBeenCalledWith("cat-market");
	});

	it("asks once, after the owner stopped typing", async () => {
		const type = show("Mi");
		type("Migr");
		type("Migros");
		await screen.findByRole("button");
		expect(vi.mocked(api.fetchCategorySuggestion).mock.calls).toEqual([
			["Migros"],
		]);
	});

	it("is silent when a category is chosen, unknown or gone", async () => {
		show("Migros", "cat-other");
		await new Promise((done) => setTimeout(done, 600));
		expect(api.fetchCategorySuggestion).not.toHaveBeenCalled();
		vi.mocked(api.fetchCategorySuggestion).mockResolvedValue({
			categoryId: "cat-gone",
		});
		show("Migros");
		await waitFor(() => expect(api.fetchCategorySuggestion).toHaveBeenCalled());
		expect(screen.queryByRole("button")).toBeNull();
	});
});
