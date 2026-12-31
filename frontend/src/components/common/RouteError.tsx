/** A page whose code did not load, or that failed. The menu stays usable. */
export const RouteError = () => (
	<section className="card" role="alert">
		<h1 className="card-title">Sayfa açılamadı</h1>
		<p>
			Bağlantınızı kontrol edip yeniden yükleyin. Kaydettiğiniz bilgiler
			etkilenmez.
		</p>
		<button
			type="button"
			className="btn btn-primary"
			onClick={() => window.location.reload()}
		>
			Yeniden yükle
		</button>
	</section>
);
