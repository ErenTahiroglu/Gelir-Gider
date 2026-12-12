import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import type React from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CsvImportForm } from "../src/components/imports/CsvImportForm";

vi.mock("../src/api/imports-api");

const wrapper = ({ children }: { children: React.ReactNode }) => (
	<QueryClientProvider client={new QueryClient()}>
		{children}
	</QueryClientProvider>
);

const FOCUSABLE =
	'input:not([type="hidden"]):not([disabled]), button:not([disabled]), a[href], select, textarea, [tabindex]';

/**
 * AX-01: a role="button" element must not contain focusable content
 * (axe rule nested-interactive). The file input stays reachable for
 * programmatic click and for tests, but it must be outside the dropzone and
 * out of the tab order, so keyboard users get ONE stop (the dropzone).
 */
describe("AX-01 CSV dropzone accessibility structure", () => {
	afterEach(cleanup);

	it("the role=button dropzone has no focusable descendants", () => {
		render(<CsvImportForm onSuccess={vi.fn()} />, { wrapper });
		const zone = screen.getByTestId("csv-dropzone");
		expect(zone.getAttribute("role")).toBe("button");
		expect(zone.querySelectorAll(FOCUSABLE)).toHaveLength(0);
	});

	it("the file input is not in the tab order and keeps its accessible name", () => {
		render(<CsvImportForm onSuccess={vi.fn()} />, { wrapper });
		const input = screen.getByTestId("csv-file-input");
		expect(input.getAttribute("tabindex")).toBe("-1");
		expect(input.getAttribute("aria-label")).toBe("CSV Ekstre Dosyası Seç");
	});

	it("clicking the dropzone and pressing Enter/Space still open the file chooser", () => {
		render(<CsvImportForm onSuccess={vi.fn()} />, { wrapper });
		const input = screen.getByTestId("csv-file-input") as HTMLInputElement;
		const click = vi.spyOn(input, "click");
		const zone = screen.getByTestId("csv-dropzone");
		fireEvent.click(zone);
		fireEvent.keyDown(zone, { key: "Enter" });
		fireEvent.keyDown(zone, { key: " " });
		expect(click).toHaveBeenCalledTimes(3);
	});
});
