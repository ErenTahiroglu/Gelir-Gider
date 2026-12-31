/**
 * The technical code of a thing the owner only gives a name. The same name
 * always gives the same code, so a repeated or reloaded request replays instead
 * of creating a second one. FNV-1a keeps names that share a transliteration
 * apart.
 */
export function codeFromName(name: string, maxLength: number): string {
	let hash = 0x811c9dc5;
	for (let i = 0; i < name.length; i++) {
		hash = Math.imul(hash ^ name.charCodeAt(i), 0x01000193) >>> 0;
	}
	const slug = name
		.replaceAll("ı", "i")
		.normalize("NFD")
		.replace(/\p{M}/gu, "")
		.toUpperCase()
		.replace(/[^A-Z0-9]+/g, "_")
		.replace(/^(?![A-Z])/, "K");
	return `${slug.slice(0, maxLength - 9)}_${hash.toString(16).padStart(8, "0").toUpperCase()}`;
}
