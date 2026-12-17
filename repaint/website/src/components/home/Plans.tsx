/**
 * The plans' limits, side by side. Copied by hand from repaint/pkg/config/src/Tiers.ts.
 *
 * shortcut: the numbers are typed out here, so they go stale if Tiers.ts changes; read them from
 * the config package if the site starts depending on it.
 */
const ROWS: readonly (readonly [string, string, string])[] = [
	["Cached message age", "7 days", "14 days"],
	["Cached messages", "1 GB", "8 GB"],
	["Transcripts", "1 GB", "8 GB"],
	["Transcripts kept for", "14 days", "Until you clean them up"],
	["Saved transcript media", "1 GB", "32 GB"],
	["Largest saved file", "50 MB", "250 MB"],
	["AI Auto Moderation data", "256 MB", "4 GB"],
	["AI budget per month", "11M tokens", "70M tokens"],
	["AI scans per minute", "30", "120"],
	["Audit log kept for", "30 days", "90 days"],
	["Highlights per member", "15", "50"]
];

/**
 * The two plans, as a table in a dashboard card.
 */
export function Plans() {
	return (
		<section id="plans" className="scroll-mt-16">
			<div className="mx-auto max-w-[1320px] px-6 py-28">
				<div className="rise max-w-[640px]">
					<h2 className="text-[40px] leading-[1.02] font-extrabold tracking-[-0.045em] text-balance sm:text-[60px]">
						Free for most servers
					</h2>
					<p className="mt-5 text-[18px] leading-[1.6] text-muted-foreground">
						Every feature is on Swatch, the free plan. Palette gives big and busy
						servers more room and longer history.
					</p>
				</div>
				<div className="rise mt-12 overflow-x-auto rounded-[14px] bg-card shadow-[0_0_0_1px_rgb(255_255_255/0.06),0_12px_32px_rgb(0_0_0/0.4)]">
					<table className="w-full text-left sm:min-w-[560px]">
						<thead>
							<tr className="border-b">
								<th scope="col" className="px-3 py-5 sm:px-6">
									<span className="sr-only">Limit</span>
								</th>
								<th scope="col" className="px-3 py-5 sm:px-6">
									<span className="text-[22px] font-bold">Swatch</span>
									<span className="mt-1 block text-[14.5px] font-normal text-muted-foreground">
										Free, for good
									</span>
								</th>
								<th scope="col" className="bg-primary/10 px-3 py-5 sm:px-6">
									<span className="text-[22px] font-bold">Palette</span>
									<span className="mt-1 block text-[14.5px] font-normal text-muted-foreground">
										Pricing coming soon
									</span>
								</th>
							</tr>
						</thead>
						<tbody className="divide-y">
							{ROWS.map(([label, swatch, palette]) => (
								<tr key={label}>
									<th
										scope="row"
										className="px-3 py-4 sm:px-6 text-[15.5px] font-medium"
									>
										{label}
									</th>
									<td className="px-3 py-4 sm:px-6 text-[15.5px] text-muted-foreground">
										{swatch}
									</td>
									<td className="bg-primary/10 px-3 py-4 sm:px-6 text-[15.5px] font-semibold">
										{palette}
									</td>
								</tr>
							))}
						</tbody>
					</table>
				</div>
			</div>
		</section>
	);
}
