import { resolve } from "node:path";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";
import { VitePWA } from "vite-plugin-pwa";
import {
	API_NAVIGATION_DENYLIST,
	API_PATH_PATTERN,
} from "./src/http/api-prefixes";

/**
 * workbox-build copies this function's SOURCE into sw.js, where no import
 * exists, so the pattern is written into the body as a literal. A regular
 * expression here would be tested against the full URL and never match.
 * Navigations are left to the navigation route and the browser.
 */
const isApiFetch = new Function(
	"options",
	`return options.sameOrigin && options.request.mode !== "navigate" && ${API_PATH_PATTERN}.test(options.url.pathname);`,
) as (options: { url: URL; request: Request; sameOrigin: boolean }) => boolean;

export default defineConfig({
	root: "frontend",
	plugins: [
		react(),
		VitePWA({
			registerType: "prompt",
			injectRegister: null, // We manage registration explicitly for update prompt & push coexistence
			filename: "sw.js",
			manifestFilename: "manifest.webmanifest",
			manifest: {
				name: "Gelir-Gider",
				short_name: "Gelir-Gider",
				lang: "tr",
				id: "/",
				start_url: "/",
				scope: "/",
				display: "standalone",
				theme_color: "#08111F",
				background_color: "#08111F",
				icons: [
					{
						src: "/icons/icon-192.png",
						sizes: "192x192",
						type: "image/png",
						purpose: "any",
					},
					{
						src: "/icons/icon-512.png",
						sizes: "512x512",
						type: "image/png",
						purpose: "any",
					},
					{
						src: "/icons/maskable-192.png",
						sizes: "192x192",
						type: "image/png",
						purpose: "maskable",
					},
					{
						src: "/icons/maskable-512.png",
						sizes: "512x512",
						type: "image/png",
						purpose: "maskable",
					},
				],
			},
			workbox: {
				clientsClaim: true,
				globPatterns: ["**/*.{js,css,html,ico,png,svg,webmanifest}"],
				// The PDF reader is large and loads only when a file is chosen (DEC-9).
				// No page shows the logo with its name.
				globIgnores: [
					"**/push-sw.js",
					"**/assets/pdf*.js",
					"**/brand/lockup-*.svg",
				],
				navigateFallback: "/index.html",
				navigateFallbackDenylist: [
					API_NAVIGATION_DENYLIST,
					/^\/push-sw\.js($|\?)/,
					/^\/push\//,
				],
				// Workbox registers this for GET only; other methods always go
				// to the network untouched.
				runtimeCaching: [{ urlPattern: isApiFetch, handler: "NetworkOnly" }],
			},
		}),
	],
	resolve: {
		alias: {
			"@": resolve(__dirname, "frontend/src"),
		},
	},
	build: {
		manifest: true,
		outDir: resolve(__dirname, "dist"),
		emptyOutDir: true,
		sourcemap: true,
	},
	server: {
		port: 5173,
		strictPort: true,
		proxy: {
			[API_PATH_PATTERN.source]: {
				target: "http://localhost:8787",
				changeOrigin: false,
			},
		},
	},
});
