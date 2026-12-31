import { useState } from "react";
import {
	formatIstanbulDateTimeLocal,
	parseIstanbulDateTimeLocalToIso,
} from "../../lib/istanbul-date";

/** When something happened: now, unless the owner enters another time. */
export function useOccurredAt(disabled = false) {
	const [opened] = useState(() => formatIstanbulDateTimeLocal(new Date()));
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
						disabled={disabled}
						onChange={(e) => setEntered(e.target.value)}
					/>
				</label>
			</div>
		),
		/** The instant, or null when what was entered is not a date. */
		read: (): string | null => {
			if (entered === null) return new Date().toISOString();
			try {
				return parseIstanbulDateTimeLocalToIso(entered);
			} catch {
				return null;
			}
		},
	};
}
