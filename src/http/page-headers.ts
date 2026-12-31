/**
 * Headers of the app page. The API has its own, stricter ones. Static files get
 * the same list from `frontend/public/_headers`, which Cloudflare does not
 * apply to an answer of the Worker; a test keeps the two equal.
 */
export const PAGE_HEADERS: Record<string, string> = {
	"Content-Security-Policy":
		"default-src 'self'; img-src 'self' data:; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
	"X-Content-Type-Options": "nosniff",
	"X-Frame-Options": "DENY",
	"Referrer-Policy": "no-referrer",
	"Permissions-Policy": "geolocation=(), camera=(), microphone=(), payment=()",
};

export function withPageHeaders(page: Response): Response {
	const response = new Response(page.body, page);
	for (const [name, value] of Object.entries(PAGE_HEADERS))
		response.headers.set(name, value);
	return response;
}
