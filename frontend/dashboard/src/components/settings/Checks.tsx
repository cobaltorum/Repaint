import { loadChecks } from "@repaint/rules/browser";
import { Suspense, use, type ReactNode } from "react";

/**
 * Waits for the settings checks, a download of about 440 KB that only flows, scanning and custom
 * commands need.
 */
export function WithChecks({ children }: { readonly children: ReactNode }) {
	return (
		<Suspense fallback={null}>
			<Loaded>{children}</Loaded>
		</Suspense>
	);
}

function Loaded({ children }: { readonly children: ReactNode }) {
	use(loadChecks());
	return children;
}
