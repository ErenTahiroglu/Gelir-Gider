/** A cancel says that a purchase never was; a refund says that it was. */
export const VoidIsNotRefund = () => (
	<p>
		Yalnız yanlış girilmiş bir harcamayı iptal edin: iptal, harcama hiç olmamış
		gibi o ayın rakamlarını da değiştirir. Paranız iade edildiyse harcamayı
		iptal etmeyin; harcamanın sayfasındaki “İadeler” bölümüne yazın.
	</p>
);
