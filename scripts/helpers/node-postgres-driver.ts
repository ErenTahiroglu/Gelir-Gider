/**
 * Preload for tools that are run against a local PostgreSQL in a test: the
 * production driver speaks only WebSocket. Everything else is the real tool.
 */
import { drizzle } from "drizzle-orm/node-postgres";
import { setDatabaseFactoryOverrideForTest } from "../../src/db/client.ts";

setDatabaseFactoryOverrideForTest((url) => {
	if (!["127.0.0.1", "localhost"].includes(new URL(url).hostname)) {
		throw new Error("This driver is for a local test database only");
	}
	// biome-ignore lint/suspicious/noExplicitAny: cross-driver drizzle client
	return drizzle({
		connection: { connectionString: url, allowExitOnIdle: true },
	}) as any;
});
