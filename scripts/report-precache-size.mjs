/**
 * What the service worker downloads at installation. Sizes are the files in
 * dist/; the gzip column is each file compressed on its own at level 9 and
 * summed (the plan's definition), so it is an estimate of transfer, not a
 * network measurement. Fails above 460,800 bytes (DEC-9), or if it cannot read
 * the precache list or a file named in it.
 */
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";

const sw = fs.readFileSync("dist/sw.js", "utf8");
// The plugin lists the manifest and its icons twice; the worker fetches once.
const urls = [
	...new Set(
		[...sw.matchAll(/\{url:"([^"]+)",revision:/g)].map((m) => m[1]),
	),
];
if (urls.length === 0) throw new Error("no precache entries found in sw.js");

const groups = new Map();
for (const url of urls) {
	const data = fs.readFileSync(path.join("dist", url));
	const type = path.extname(url).slice(1);
	const sum = groups.get(type) ?? { files: 0, raw: 0, gzip: 0 };
	groups.set(type, {
		files: sum.files + 1,
		raw: sum.raw + data.length,
		gzip: sum.gzip + zlib.gzipSync(data, { level: 9 }).length,
	});
}

const total = { files: 0, raw: 0, gzip: 0 };
for (const [type, sum] of [...groups].sort((a, b) => b[1].gzip - a[1].gzip)) {
	console.log(
		`${type}: ${sum.files} files, ${sum.raw} bytes raw, ${sum.gzip} bytes gzip (estimate)`,
	);
	total.files += sum.files;
	total.raw += sum.raw;
	total.gzip += sum.gzip;
}
console.log(
	`precache total: ${total.files} files, ${total.raw} bytes raw, ${total.gzip} bytes gzip (estimate)`,
);
const LIMIT = 460800;
if (total.gzip > LIMIT) {
	console.error(
		`precache is ${total.gzip - LIMIT} bytes over the ${LIMIT} byte limit`,
	);
	process.exit(1);
}
console.log(`precache limit ${LIMIT}: ${LIMIT - total.gzip} bytes left`);
