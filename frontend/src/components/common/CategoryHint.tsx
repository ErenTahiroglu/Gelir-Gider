import { useQuery } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { fetchCategorySuggestion } from "../../api/manual-expenses-api";

/**
 * The category the owner used last for the same shop. The owner decides: it is
 * set only on a press.
 */
export function CategoryHint({
	merchant,
	chosen,
	categories,
	onUse,
}: {
	merchant: string;
	chosen: string;
	categories: { id: string; name: string }[];
	onUse: (categoryId: string) => void;
}) {
	const text = merchant.trim();
	const [settled, setSettled] = useState("");
	useEffect(() => {
		const timer = setTimeout(() => setSettled(text), 400);
		return () => clearTimeout(timer);
	}, [text]);
	const { data } = useQuery({
		queryKey: ["spending-category-suggestion", settled],
		queryFn: () => fetchCategorySuggestion(settled),
		staleTime: 0,
		enabled: !chosen && settled !== "" && settled === text,
	});
	const category =
		!chosen && settled === text
			? categories.find((c) => c.id === data?.categoryId)
			: undefined;
	return category ? (
		<button
			type="button"
			className="btn btn-sm btn-secondary"
			style={{ marginTop: "var(--space-2)" }}
			onClick={() => onUse(category.id)}
		>
			Son kullandığın kategori: {category.name} — Seç
		</button>
	) : null;
}
