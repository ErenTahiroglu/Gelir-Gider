/** The import screens speak words, and say why a row was refused. */
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import * as importsApi from "../src/api/imports-api";
import { ImportApplyProgress } from "../src/components/imports/ImportApplyProgress";
import { ImportBatchPage } from "../src/components/imports/ImportBatchPage";
import { ImportRowsReview } from "../src/components/imports/ImportRowsReview";

vi.mock("../src/api/imports-api");
vi.mock("@tanstack/react-router", () => ({
	Link: ({ children }: { children: ReactNode }) => <span>{children}</span>,
	useNavigate: () => vi.fn(),
	useParams: () => ({ batchId: "b1" }),
}));

const row = {
	id: "r1",
	rowOrdinal: 1,
	recordType: "CREDIT_CARD_PURCHASE",
	status: "NEEDS_REVIEW",
	// A row with a day and no time.
	occurredAt: "2026-03-05T00:00:00.000Z",
	payload: {
		merchant: "DENEME MARKET",
		amount: "1234.56",
		purchaseCategory: "MANDATORY",
	},
	duplicateCandidates: [],
};
const batch = {
	id: "b1",
	sourceKind: "GENERIC_CSV_V1",
	sourceFileName: "statement-table-2.csv",
	parserType: "GENERIC_CSV_V1",
	parserVersion: "1",
	observedAt: "2026-04-01T10:00:00.000Z",
	createdAt: "2026-04-01T10:00:00.000Z",
	totalRows: 1,
	readyCount: 0,
	needsReviewCount: 1,
	possibleDuplicateCount: 0,
	exactDuplicateCount: 0,
	appliedCount: 0,
	linkedCount: 0,
	skippedCount: 0,
	unsupportedCount: 0,
};
const show = (page: ReactNode) =>
	render(
		<QueryClientProvider client={new QueryClient()}>
			{page}
		</QueryClientProvider>,
	);

beforeEach(() => {
	vi.clearAllMocks();
	vi.mocked(importsApi.getImportBatch).mockResolvedValue(batch as never);
	vi.mocked(importsApi.getImportBatchPreview).mockResolvedValue({
		batch,
		rowSample: [row],
		rowSampleLimit: 25,
	} as never);
	vi.mocked(importsApi.getImportRows).mockResolvedValue({
		items: [row],
		nextCursor: null,
	} as never);
});

describe("import screens", () => {
	it.each([
		["the batch page", <ImportBatchPage key="a" />],
		["the review page", <ImportRowsReview key="b" />],
	])("%s has no codes, and prints money and days", async (_name, page) => {
		show(page);
		const line = (await screen.findByText("DENEME MARKET")).closest("tr");
		expect(line).toHaveTextContent("Kart harcaması");
		expect(line).toHaveTextContent("İnceleme Gerekiyor");
		expect(line).toHaveTextContent("₺1.234,56");
		expect(line).toHaveTextContent("05.03.2026");
		expect(line).not.toHaveTextContent("03:00");
		expect(document.body.textContent).not.toMatch(
			/[A-Z]+_[A-Z]+|statement-table/,
		);
	});

	it("the review page names the class of a row", async () => {
		show(<ImportRowsReview />);
		await screen.findByText("DENEME MARKET");
		expect(screen.getByText(/Zorunlu Temel İhtiyaç/)).toBeInTheDocument();
	});

	it("says why a row was refused and goes on with the other rows", async () => {
		const apply = vi
			.mocked(importsApi.applyReadyImportRows)
			.mockResolvedValueOnce({
				appliedCount: 1,
				failedCount: 1,
				remainingReadyCount: 4,
				hasMore: true,
				nextOrdinal: 50,
				results: [
					{
						importRowId: "r7",
						rowOrdinal: 6,
						status: "FAILED",
						errorCode: "CREDIT_CARD_BEFORE_OPENING",
					},
				],
			} as never)
			.mockResolvedValueOnce({
				appliedCount: 3,
				failedCount: 0,
				remainingReadyCount: 1,
				hasMore: true,
				nextOrdinal: null,
				results: [],
			} as never);
		show(
			<ImportApplyProgress
				batchId="b1"
				readyCount={5}
				isOpen
				onClose={vi.fn()}
			/>,
		);
		fireEvent.click(screen.getByTestId("btn-start-apply"));
		const refused = await screen.findByText(/7\. satır/);
		expect(refused).toHaveTextContent(/başlangıç/);
		fireEvent.click(
			screen.getByRole("button", { name: "Diğer satırlarla devam et" }),
		);
		await waitFor(() => expect(apply).toHaveBeenCalledTimes(2));
		expect(apply).toHaveBeenLastCalledWith("b1", 50, 50);
		expect(await screen.findByText(/1 satır aktarılmadı/)).toBeInTheDocument();
		// The refused row stays on the screen with its reason.
		expect(screen.getByText(/7\. satır/)).toBeInTheDocument();
		expect(screen.queryByRole("button", { name: /devam et/ })).toBeNull();
	});
});
