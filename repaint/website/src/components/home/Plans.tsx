import { Link } from "@tanstack/react-router";
import { planLimit } from "@/docs/Limits";

/** The limits most servers would notice, and what to call them here. */
const ROWS = (
	[
		["Auto moderation rules", "automod_rules"],
		["Custom commands", "custom_commands"],
		["Messages kept for logs", "message_age_days"],
		["Transcripts kept for", "transcript_retention_days"],
		["Audit log kept for", "audit_log_retention_days"],
		["Saved images and files", "media_storage_bytes"],
		["Messages AI can check per day", "jev_scans_per_day"]
	] as const
).map(([label, key]) => ({ label, values: planLimit(key).values }));

/**
 * The two plans, as a table in a dashboard card.
 */
export function Plans() {
	return (
		<section id="plans" className="scroll-mt-16">
			<div className="mx-auto max-w-[1320px] px-6 py-16 sm:py-20">
				<div className="fade max-w-[640px]">
					<h2 className="text-[28px] leading-[1.15] font-bold tracking-[-0.03em] text-balance sm:text-[34px]">
						Plans
					</h2>
					<p className="mt-3 text-[18px] leading-[1.6] text-muted-foreground">
						Both include every feature, but palette gives you more of each.
					</p>
				</div>
				<div className="fade mt-8 overflow-x-auto rounded-[14px] bg-card shadow-[0_0_0_1px_rgb(255_255_255/0.06),0_12px_32px_rgb(0_0_0/0.4)]">
					<table className="w-full text-left sm:min-w-[560px]">
						<thead>
							<tr className="border-b">
								<th scope="col" className="px-3 py-5 sm:px-6">
									<span className="sr-only">Limit</span>
								</th>
								<th scope="col" className="px-3 py-5 sm:px-6">
									<span className="text-[22px] font-bold">Swatch</span>
									<span className="mt-1 block text-[14.5px] font-normal text-muted-foreground">
										Free
									</span>
								</th>
								<th scope="col" className="bg-primary/10 px-3 py-5 sm:px-6">
									<span className="text-[22px] font-bold">
										Paintbrush
									</span>
									<span className="mt-1 block text-[14.5px] font-normal text-muted-foreground">
										Price coming soon
									</span>
								</th>
							</tr>
						</thead>
						<tbody className="divide-y">
							{ROWS.map(({ label, values: [swatch, paintbrush] }) => (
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
										{paintbrush}
									</td>
								</tr>
							))}
						</tbody>
					</table>
				</div>
				<Link
					to="/docs/$"
					params={{ _splat: "server/plans" }}
					className="mt-6 inline-block font-semibold text-lilac underline-offset-4 hover:underline"
				>
					See every limit
				</Link>
			</div>
		</section>
	);
}
