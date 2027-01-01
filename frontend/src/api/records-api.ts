/** Corrections of the owner's accounts, income sources and categories. */
import { apiPost } from "./client";
import type { SpendingCategoryItem } from "./manual-expenses-types";

export type CategoryFields = Pick<
	SpendingCategoryItem,
	"name" | "defaultBudgetCategory"
>;

const account = (id: string) => `/ledger/accounts/${encodeURIComponent(id)}`;
const category = (id: string) =>
	`/spending/categories/${encodeURIComponent(id)}`;

export const renameMoneyAccount = (id: string, name: string) =>
	apiPost(`${account(id)}/rename`, { name });
export const archiveMoneyAccount = (id: string) =>
	apiPost(`${account(id)}/archive`, {});

export const createCategory = (fields: CategoryFields) =>
	apiPost("/spending/categories", fields);
export const updateCategory = (id: string, fields: CategoryFields) =>
	apiPost(category(id), fields);
export const archiveCategory = (id: string) =>
	apiPost(`${category(id)}/archive`, {});

export const correctIncomeSource = (
	id: string,
	fields: { name: string; expectedMonthlyAmount: string | null },
) => apiPost(`/income/sources/${encodeURIComponent(id)}/correct`, fields);
