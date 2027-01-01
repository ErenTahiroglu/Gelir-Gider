/** The owner's money accounts and spending categories: add, correct, archive. */
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { type FormEvent, type ReactNode, useRef, useState } from "react";
import {
	fetchAllLedgerAccounts,
	fetchSpendingCategories,
} from "../../api/manual-expenses-api";
import {
	archiveCategory,
	archiveMoneyAccount,
	type CategoryFields,
	createCategory,
	renameMoneyAccount,
	updateCategory,
} from "../../api/records-api";
import { focusOnOpen } from "../../lib/focus";
import { formatMoneyToTry } from "../../lib/money";
import { isMoneyAccount } from "../../lib/money-account";
import { SPENDING_CLASS } from "../../lib/spending-class";
import { useExclusiveWrite } from "../../lib/use-exclusive-write";
import { NewMoneyAccount } from "../common/NewMoneyAccount";
import { WriteStatus } from "../common/WriteStatus";

type CategoryClass = CategoryFields["defaultBudgetCategory"];
const CLASSES: [CategoryClass, string][] = [
	["ASK", "Her kayıtta sor"],
	["MANDATORY_EXPENSE", SPENDING_CLASS.MANDATORY_EXPENSE],
	["DISCRETIONARY_SPEND", SPENDING_CLASS.DISCRETIONARY_SPEND],
	["SHORT_TERM_PURCHASE", SPENDING_CLASS.SHORT_TERM_PURCHASE],
];

function ClassSelect({
	id,
	value,
	onChange,
}: {
	id: string;
	value: CategoryClass;
	onChange: (value: CategoryClass) => void;
}) {
	return (
		<div className="form-group">
			<label className="form-label" htmlFor={id}>
				Türü
			</label>
			<select
				id={id}
				className="form-input"
				value={value}
				onChange={(e) => onChange(e.target.value as CategoryClass)}
			>
				{CLASSES.map(([key, text]) => (
					<option key={key} value={key}>
						{text}
					</option>
				))}
			</select>
		</div>
	);
}

/** One list with one open form and one write at a time. */
function useRecordList(query: {
	refetch: () => Promise<{ isError: boolean }>;
}) {
	const client = useQueryClient();
	const [open, setOpen] = useState<{
		id: string;
		name: string;
		archiving?: boolean;
		kind?: CategoryClass;
	} | null>(null);
	const write = useExclusiveWrite({
		// A name or an account is on almost every screen.
		refresh: () => client.invalidateQueries(),
		reread: () => query.refetch(),
		reset: () => setOpen(null),
	});
	return { open, setOpen, write };
}

function RecordRow({
	id,
	name,
	detail,
	archiveText,
	list: { open, setOpen, write },
	kind,
	save,
	archive,
}: {
	id: string;
	name: string;
	detail: ReactNode;
	archiveText: string;
	list: ReturnType<typeof useRecordList>;
	kind?: CategoryClass;
	save: (name: string, kind: CategoryClass) => Promise<unknown>;
	/** Left out when the record cannot be archived now. */
	archive?: (() => Promise<unknown>) | undefined;
}) {
	const mine = open?.id === id ? open : null;
	const close = () => setOpen(null);
	// The button that opened the form gets the focus back.
	const opener = useRef<string | null>(null);
	const back = (which: string) => (button: HTMLElement | null) => {
		if (!button || opener.current !== which) return;
		opener.current = null;
		button.focus();
	};

	function submit(event: FormEvent) {
		event.preventDefault();
		const text = mine?.name.trim();
		if (!text) {
			write.setError("Ad yazın.");
			return;
		}
		void write.run({
			send: () => save(text, mine?.kind ?? "ASK"),
			done: close,
		});
	}

	return (
		<li style={{ marginBottom: "var(--space-3)" }}>
			{name} <span className="text-secondary">{detail}</span>{" "}
			{(!mine || (mine.archiving && !archive)) && (
				<>
					<button
						type="button"
						className="btn btn-sm btn-secondary"
						ref={back("edit")}
						aria-label={`Düzenle: ${name}`}
						disabled={write.locked}
						onClick={() => {
							opener.current = "edit";
							setOpen({ id, name, ...(kind && { kind }) });
						}}
					>
						Düzenle
					</button>{" "}
					{archive && (
						<button
							type="button"
							className="btn btn-sm btn-secondary"
							ref={back("archive")}
							aria-label={`Arşivle: ${name}`}
							disabled={write.locked}
							onClick={() => {
								opener.current = "archive";
								setOpen({ id, name, archiving: true });
							}}
						>
							Arşivle
						</button>
					)}
				</>
			)}
			{mine?.archiving && archive && (
				<div>
					<p>{archiveText}</p>
					<button
						type="button"
						className="btn btn-sm btn-danger"
						ref={focusOnOpen}
						disabled={write.locked}
						onClick={() => void write.run({ send: archive, done: close })}
					>
						Evet, arşivle
					</button>{" "}
					<button
						type="button"
						className="btn btn-sm btn-secondary"
						disabled={write.locked}
						onClick={close}
					>
						Vazgeç
					</button>
				</div>
			)}
			{mine && !mine.archiving && (
				<form onSubmit={submit} noValidate>
					<fieldset disabled={write.locked} style={{ border: 0, padding: 0 }}>
						<div className="form-group">
							<label className="form-label" htmlFor={`name-${id}`}>
								Yeni ad
							</label>
							<input
								id={`name-${id}`}
								ref={focusOnOpen}
								className="form-input"
								maxLength={100}
								value={mine.name}
								onChange={(e) => setOpen({ ...mine, name: e.target.value })}
							/>
						</div>
						{mine.kind && (
							<ClassSelect
								id={`kind-${id}`}
								value={mine.kind}
								onChange={(value) => setOpen({ ...mine, kind: value })}
							/>
						)}
						<button type="submit" className="btn btn-sm btn-primary">
							Kaydet
						</button>{" "}
						<button
							type="button"
							className="btn btn-sm btn-secondary"
							onClick={close}
						>
							Vazgeç
						</button>
					</fieldset>
				</form>
			)}
		</li>
	);
}

function Accounts() {
	const query = useQuery({
		queryKey: ["ledger-accounts", "all"],
		queryFn: () => fetchAllLedgerAccounts(),
	});
	const list = useRecordList(query);
	return (
		<section className="card mt-6" aria-labelledby="own-accounts">
			<h2 id="own-accounts">Banka ve nakit hesapları</h2>
			<p>İçinde para olan bir hesap arşivlenemez; önce parayı aktarın.</p>
			<WriteStatus write={list.write} />
			{query.isError && <p role="alert">Hesaplar yüklenemedi.</p>}
			<ul>
				{query.data?.filter(isMoneyAccount).map((a) => (
					<RecordRow
						key={a.accountId}
						id={a.accountId}
						name={a.name}
						detail={formatMoneyToTry(a.balance)}
						archiveText="Arşivlenen hesap geri açılmaz. Bu hesapla yapılan eski kayıtlar kalır, ama artık düzeltilemez ve iptal edilemez."
						list={list}
						save={(name) => renameMoneyAccount(a.accountId, name)}
						archive={
							/^-?0+(\.0+)?$/.test(a.balance)
								? () => archiveMoneyAccount(a.accountId)
								: undefined
						}
					/>
				))}
			</ul>
			<NewMoneyAccount onCreated={() => {}} />
		</section>
	);
}

function Categories() {
	const query = useQuery({
		queryKey: ["spending-categories"],
		queryFn: fetchSpendingCategories,
	});
	const list = useRecordList(query);
	const [name, setName] = useState("");
	const [kind, setKind] = useState<CategoryClass>("ASK");
	const { write } = list;
	const active =
		query.data?.categories.filter((c) => c.status === "ACTIVE") ?? [];

	function add(event: FormEvent) {
		event.preventDefault();
		const text = name.trim();
		if (!text) {
			write.setError("Ad yazın.");
			return;
		}
		void write.run({
			send: () => createCategory({ name: text, defaultBudgetCategory: kind }),
			done: () => setName(""),
		});
	}

	return (
		<section className="card mt-6" aria-labelledby="own-categories">
			<h2 id="own-categories">Harcama kategorileri</h2>
			<WriteStatus write={write} />
			{query.isError && <p role="alert">Kategoriler yüklenemedi.</p>}
			<ul>
				{active.map((c) => (
					<RecordRow
						key={c.id}
						id={c.id}
						name={c.name}
						detail={CLASSES.find(([k]) => k === c.defaultBudgetCategory)?.[1]}
						archiveText="Bu kategori yeni kayıtlarda seçilemez. Eski kayıtlarda kalır."
						list={list}
						kind={c.defaultBudgetCategory}
						save={(text, next) =>
							updateCategory(c.id, {
								name: text,
								defaultBudgetCategory: next,
							})
						}
						archive={() => archiveCategory(c.id)}
					/>
				))}
			</ul>
			{/* One form at a time: two selects would have the same label. */}
			{!active.some((c) => c.id === list.open?.id) && (
				<form onSubmit={add} noValidate>
					<fieldset disabled={write.locked} style={{ border: 0, padding: 0 }}>
						<div className="form-group">
							<label className="form-label" htmlFor="new-category">
								Yeni kategorinin adı
							</label>
							<input
								id="new-category"
								className="form-input"
								maxLength={100}
								value={name}
								onChange={(e) => setName(e.target.value)}
							/>
						</div>
						<ClassSelect id="new-kind" value={kind} onChange={setKind} />
						<button type="submit" className="btn btn-primary">
							Ekle
						</button>
					</fieldset>
				</form>
			)}
		</section>
	);
}

export function RecordsPage() {
	return (
		<div className="page-container">
			<h1 className="page-title">Hesaplar ve kategoriler</h1>
			<Accounts />
			<Categories />
		</div>
	);
}
