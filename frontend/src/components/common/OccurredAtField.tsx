import { useState } from "react";
import {
	formatIstanbulDateTimeLocal,
	parseIstanbulDateTimeLocalToIso,
} from "../../lib/istanbul-date";

/**
 * When something happened: the time it already has, or now, unless the owner
 * enters another time.
 */
export function useOccurredAt(disabled = false, original?: string) {
	const [now] = useState(() => formatIstanbulDateTimeLocal(new Date()));
	const opened = original
		? formatIstanbulDateTimeLocal(new Date(original))
		: now;
	const [entered, setEntered] = useState<string | null>(null);
	return {
		field: (
			<div className="form-group">
				<label className="form-label">
					Tarih ve saat
					<input
						type="datetime-local"
						className="form-input"
						value={entered ?? opened}
						max={formatIstanbulDateTimeLocal(new Date())}
						disabled={disabled}
						onChange={(e) => setEntered(e.target.value)}
					/>
				</label>
			</div>
		),
		/** The instant, or null when what was entered is not a date. */
		read: (): string | null => {
			if (entered === null) return original ?? new Date().toISOString();
			try {
				return parseIstanbulDateTimeLocalToIso(entered);
			} catch {
				return null;
			}
		},
	};
}
