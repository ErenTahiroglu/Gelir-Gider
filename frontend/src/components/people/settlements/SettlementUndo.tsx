import { useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { voidPersonSettlement } from "../../../api/people-api";
import type { SettlementProductDto } from "../../../api/people-types";
import { formatMoneyToTry } from "../../../lib/money";
import { useExclusiveWrite } from "../../../lib/use-exclusive-write";
import { WriteStatus } from "../../common/WriteStatus";

/** Undoes one repayment that was entered by mistake. The record stays. */
export function SettlementUndo({
	settlement,
}: {
	settlement: SettlementProductDto;
}) {
	const client = useQueryClient();
	const [open, setOpen] = useState(false);
	const [reason, setReason] = useState("");
	const write = useExclusiveWrite({
		refresh: () => client.invalidateQueries(),
		reread: async () => {
			await client.invalidateQueries();
			return { isError: false };
		},
		reset: () => setOpen(false),
	});

	function undo() {
		const why = reason.trim();
		if (!why) {
			write.setError("Neden geri alındığını yazın.");
			return;
		}
		const key = crypto.randomUUID();
		void write.run({
			send: () =>
				voidPersonSettlement(
					settlement.personId,
					settlement.obligationId,
					settlement.settlementId,
					{ expectedRevisionNo: settlement.revisionNo, reason: why },
					key,
				),
			done: () => setOpen(false),
		});
	}

	return (
		<>
			{open ? (
				<fieldset disabled={write.locked} style={{ border: 0, padding: 0 }}>
					<p>
						Ödeme yalnız bu borç için geri alınır. Ödeme başka borçlara da
						dağıtıldıysa onları ayrıca geri alın. Hedefe veya rezerve aktarılan
						para yerinde kalır; gerekirse oradan geri çekin.
					</p>
					<label className="form-label">
						Neden
						<input
							className="form-input"
							maxLength={500}
							value={reason}
							onChange={(e) => setReason(e.target.value)}
						/>
					</label>
					<button
						type="button"
						className="btn btn-sm btn-outline-danger"
						onClick={undo}
					>
						Ödemeyi geri al
					</button>{" "}
					<button
						type="button"
						className="btn btn-sm btn-secondary"
						onClick={() => setOpen(false)}
					>
						Vazgeç
					</button>
				</fieldset>
			) : (
				<button
					type="button"
					className="btn btn-sm btn-secondary"
					aria-label={`${formatMoneyToTry(settlement.cashAmount)} ödemesini geri al`}
					onClick={() => setOpen(true)}
				>
					Geri al
				</button>
			)}
			<WriteStatus write={write} />
		</>
	);
}
