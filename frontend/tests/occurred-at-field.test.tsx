import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { useOccurredAt } from "../src/components/common/OccurredAtField";

let read: () => string | null;
function Probe() {
	const when = useOccurredAt();
	read = when.read;
	return when.field;
}

describe("the day of a payment", () => {
	it("is now while it is not touched", () => {
		render(<Probe />);
		expect(Math.abs(Date.now() - Date.parse(read() ?? ""))).toBeLessThan(5000);
	});

	it("can be an earlier day, in Istanbul time", () => {
		render(<Probe />);
		fireEvent.change(screen.getByLabelText("Tarih ve saat"), {
			target: { value: "2026-03-05T14:30" },
		});
		expect(read()).toBe("2026-03-05T11:30:00.000Z");
	});

	it("is not guessed when it is empty", () => {
		render(<Probe />);
		fireEvent.change(screen.getByLabelText("Tarih ve saat"), {
			target: { value: "" },
		});
		expect(read()).toBeNull();
	});
});
