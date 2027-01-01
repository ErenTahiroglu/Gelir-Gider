/** Whether an error, or what caused it, carries this text of a database guard. */
export function causedBy(err: unknown, text: string): boolean {
	for (let e = err; e instanceof Error; e = e.cause) {
		if (e.message.includes(text)) return true;
	}
	return false;
}
