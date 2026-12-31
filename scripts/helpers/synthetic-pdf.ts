/**
 * Writes a small PDF with invented text, for tests and for trying the fixture
 * utility before a real document is used. Text only, with the Turkish letters.
 */
const EXTRA: Record<string, [number, string]> = {
	ğ: [128, "gbreve"],
	Ğ: [129, "Gbreve"],
	ı: [130, "dotlessi"],
	İ: [131, "Idotaccent"],
	ş: [132, "scedilla"],
	Ş: [133, "Scedilla"],
};

const encode = (text: string) =>
	[...text]
		.map((char) => {
			const code = EXTRA[char]?.[0] ?? char.charCodeAt(0);
			return code.toString(16).padStart(2, "0");
		})
		.join("");

/** One page is a list of lines; a line is a list of `[x, text]`. */
export type PdfPage = [number, string][][];

export function syntheticPdf(pages: PdfPage[]): Uint8Array {
	const objects: string[] = [];
	const first = 4;
	objects[1] = "<< /Type /Catalog /Pages 2 0 R >>";
	objects[2] = `<< /Type /Pages /Count ${pages.length} /Kids [${pages
		.map((_, i) => `${first + i * 2} 0 R`)
		.join(" ")}] >>`;
	objects[3] = `<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding << /Type /Encoding /BaseEncoding /WinAnsiEncoding /Differences [${Object.values(
		EXTRA,
	)
		.map(([code, name]) => `${code} /${name}`)
		.join(" ")}] >> >>`;
	for (const [i, page] of pages.entries()) {
		const text = page
			.flatMap((line, row) =>
				line.map(
					([x, value]) =>
						`BT /F1 9 Tf 1 0 0 1 ${x} ${800 - row * 14} Tm <${encode(value)}> Tj ET`,
				),
			)
			.join("\n");
		objects[first + i * 2] =
			`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << /Font << /F1 3 0 R >> >> /Contents ${first + i * 2 + 1} 0 R >>`;
		objects[first + i * 2 + 1] =
			`<< /Length ${text.length} >>\nstream\n${text}\nendstream`;
	}
	let out = "%PDF-1.4\n";
	const offsets: number[] = [];
	for (let n = 1; n < objects.length; n++) {
		offsets[n] = out.length;
		out += `${n} 0 obj\n${objects[n]}\nendobj\n`;
	}
	const start = out.length;
	out += `xref\n0 ${objects.length}\n0000000000 65535 f \n${offsets
		.slice(1)
		.map((at) => `${String(at).padStart(10, "0")} 00000 n \n`)
		.join("")}`;
	out += `trailer\n<< /Size ${objects.length} /Root 1 0 R >>\nstartxref\n${start}\n%%EOF\n`;
	return Uint8Array.from(out, (char) => char.charCodeAt(0));
}

/** An invented card statement of two pages. */
export const SAMPLE: PdfPage[] = [
	[
		[[40, "ÖRNEK BANKA A.Ş."]],
		[[40, "Sayın DENEME KİŞİSİ"]],
		[[40, "Kart No: 0000 00** **** 0000"]],
		[
			[40, "İşlem Tarihi"],
			[140, "Açıklama"],
			[440, "Tutar (TL)"],
		],
		[
			[40, "03.01.2090"],
			[140, "DENEME MARKET İSTANBUL"],
			[447, "1.234,56"],
		],
		[
			[40, "05.01.2090"],
			[140, "ÖRNEK KAFE"],
			[455, "85,00"],
		],
		[[40, "Sayfa 1/2"]],
	],
	[
		[
			[40, "İşlem Tarihi"],
			[140, "Açıklama"],
			[440, "Tutar (TL)"],
		],
		[
			[40, "09.01.2090"],
			[140, "ÖDEMENİZ İÇİN TEŞEKKÜRLER"],
			[443, "-1.000,00"],
		],
		[
			[140, "Toplam"],
			[455, "319,56"],
		],
	],
];
