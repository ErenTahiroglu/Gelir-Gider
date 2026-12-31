import { SPENDING_CLASS, type SpendingClass } from "../../lib/spending-class";

/** The class of a purchase is always on the screen: every figure uses it. */
export function SpendingClassField<T extends SpendingClass>({
	value,
	options,
	onChange,
}: {
	value: T;
	options: T[];
	onChange: (value: T) => void;
}) {
	return (
		<label className="form-label">
			Harcama sınıfı
			<select
				className="form-select"
				value={value}
				onChange={(e) => onChange(e.target.value as T)}
			>
				{options.map((option) => (
					<option key={option} value={option}>
						{SPENDING_CLASS[option]}
					</option>
				))}
			</select>
		</label>
	);
}
