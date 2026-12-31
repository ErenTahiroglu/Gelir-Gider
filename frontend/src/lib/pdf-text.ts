/**
 * Text of a PDF with its positions, read on this device. The file is not sent
 * anywhere and not stored. What cannot be read safely is refused by name.
 */
import type { TextLine } from "./statement-table";

const MAX_BYTES = 10 * 1024 * 1024;
const MAX_PAGES = 60;
const MAX_MILLISECONDS = 30_000;

export type PdfError =
	| "TOO_LARGE"
	| "TOO_MANY_PAGES"
	| "TOO_SLOW"
	| "PASSWORD"
	| "NOT_A_PDF"
	/** A scanned document is a picture; there is no text to read. */
	| "NO_TEXT";

export type PdfResult =
	/** `unread` are pages (from 1) with no text that can be read as lines. */
	{ lines: TextLine[]; pages: number; unread: number[] } | { error: PdfError };

interface PdfItem {
	str: string;
	width: number;
	/** `[a, b, c, d, x, y]`; y grows upwards. */
	transform: number[];
}

const isTurned = ({ transform: [a = 0, b = 0] }: PdfItem) =>
	Math.abs(b) > Math.abs(a) / 10;

/** A scanned page, a sideways page or an empty one: movements may be on it. */
function isUnread(items: PdfItem[]): boolean {
	const letters = (some: PdfItem[]) =>
		some.reduce((sum, item) => sum + item.str.trim().length, 0);
	const turned = letters(items.filter(isTurned));
	return letters(items) - turned <= turned;
}

/** Lines of one page, from the top. */
export function linesOf(items: PdfItem[]): TextLine[] {
	const lines: { y: number; height: number; line: TextLine }[] = [];
	const upright = items
		.filter((item) => item.str !== "" && !isTurned(item))
		.map(({ str, width, transform: [height = 0, , , , x = 0, y = 0] }) => ({
			str,
			width,
			x,
			y,
			height,
		}));
	for (const { str, width, x, y, height } of upright.sort(
		(p, q) => q.y - p.y,
	)) {
		const last = lines.at(-1);
		const cell = { x, width, text: str };
		if (last && last.y - y < Math.max(last.height, height) / 2) {
			last.line.push(cell);
		} else lines.push({ y, height, line: [cell] });
	}
	return lines.map(({ line }) => line.sort((p, q) => p.x - q.x));
}

/** The part of pdf.js that is used; the browser and Node have other builds. */
interface PdfLibrary {
	getDocument(source: object): {
		promise: Promise<{
			numPages: number;
			getPage(
				page: number,
			): Promise<{ getTextContent(): Promise<{ items: unknown[] }> }>;
		}>;
		destroy(): Promise<void>;
	};
}

class Refused extends Error {
	constructor(readonly code: PdfError) {
		super(code);
	}
}

export async function readPdf(
	library: PdfLibrary,
	data: Uint8Array,
	limit = MAX_MILLISECONDS,
): Promise<PdfResult> {
	if (data.length > MAX_BYTES) return { error: "TOO_LARGE" };
	const task = library.getDocument({
		data,
		// Text needs no fonts of the system, no pictures and no scripts.
		disableFontFace: true,
		useSystemFonts: false,
		useWasm: false,
		enableXfa: false,
		stopAtErrors: true,
		verbosity: 0,
	});
	let timer: ReturnType<typeof setTimeout> | undefined;
	const read = async () => {
		const document = await task.promise;
		const pages = document.numPages;
		if (pages > MAX_PAGES) throw new Refused("TOO_MANY_PAGES");
		const lines: TextLine[] = [];
		const unread: number[] = [];
		for (let page = 1; page <= pages; page++) {
			const { items } = await (await document.getPage(page)).getTextContent();
			const text = items.filter(
				(item): item is PdfItem =>
					typeof (item as Partial<PdfItem>).str === "string",
			);
			if (isUnread(text)) unread.push(page);
			// The empty line is the end of the page.
			lines.push(...linesOf(text), []);
		}
		if (unread.length === pages) {
			throw new Refused("NO_TEXT");
		}
		return { lines, pages, unread };
	};
	try {
		return await Promise.race([
			read(),
			new Promise<never>((_, reject) => {
				timer = setTimeout(() => reject(new Refused("TOO_SLOW")), limit);
			}),
		]);
	} catch (error) {
		if (error instanceof Refused) return { error: error.code };
		return {
			error:
				(error as Error).name === "PasswordException"
					? "PASSWORD"
					: "NOT_A_PDF",
		};
	} finally {
		clearTimeout(timer);
		await task.destroy();
	}
}

/** Loaded only when a file is chosen; it is large and rarely needed. */
export async function readPdfFile(file: File): Promise<PdfResult> {
	if (file.size > MAX_BYTES) return { error: "TOO_LARGE" };
	const [library, worker] = await Promise.all([
		import("pdfjs-dist"),
		import("pdfjs-dist/build/pdf.worker.min.mjs?url"),
	]);
	library.GlobalWorkerOptions.workerSrc = worker.default;
	return readPdf(library, new Uint8Array(await file.arrayBuffer()));
}
