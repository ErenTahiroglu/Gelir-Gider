/**
 * The signed-in shell (sidebar, top bar, navigation, its icons) is needed only
 * after the unlock, so it is not part of the startup chunk.
 */

import React, { Suspense } from "react";

const load = () => import("./AppShell");

/** Starts the download with the app; a failure shows when the shell renders. */
export function preloadAppShell(): void {
	load().catch(() => {});
}

const Shell = React.lazy(() => load().then((m) => ({ default: m.AppShell })));

/** A chunk that cannot load must not leave a blank page. */
class ShellBoundary extends React.Component<
	{ children: React.ReactNode },
	{ failed: boolean }
> {
	override state = { failed: false };

	static getDerivedStateFromError() {
		return { failed: true };
	}

	override render() {
		if (!this.state.failed) return this.props.children;
		return (
			<main className="auth-surface">
				<div className="auth-card">
					<div className="auth-alert" role="alert">
						Ekran yüklenemedi. Bağlantınızı kontrol edip sayfayı yenileyin.
					</div>
					<div className="auth-actions">
						<button
							type="button"
							className="btn btn-primary"
							onClick={() => window.location.reload()}
						>
							Sayfayı yenile
						</button>
					</div>
				</div>
			</main>
		);
	}
}

export function LazyAppShell({ children }: { children: React.ReactNode }) {
	return (
		<ShellBoundary>
			<Suspense
				fallback={
					<div className="app-booting-shell" role="status">
						<div className="booting-spinner" aria-hidden="true" />
						<span className="booting-text">Yükleniyor…</span>
					</div>
				}
			>
				<Shell>{children}</Shell>
			</Suspense>
		</ShellBoundary>
	);
}
