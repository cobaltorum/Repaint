import type { ReactNode } from "react";
import { Link } from "@tanstack/react-router";
import { cn } from "@/lib/Utils";

/**
 * The bar along the bottom of every page: where else to go, then whatever the page adds.
 */
export function Bar({
	children,
	navClassName
}: {
	readonly children: ReactNode;
	readonly navClassName?: string;
}) {
	return (
		<div className="site-bar">
			<nav aria-label="Site" className={cn("flex h-full gap-[inherit]", navClassName)}>
				<Link to="/" activeOptions={{ exact: true, includeHash: false }}>
					Repaint
				</Link>
				<Link to="/docs">Docs</Link>
				<a href="https://github.com/cobaltorum/Repaint" className="max-sm:!hidden">
					GitHub
				</a>
			</nav>
			{children}
		</div>
	);
}

/**
 * The bucket and name at the top of a page, which lead home.
 */
export function Brand({
	className,
	nameClassName
}: {
	readonly className?: string;
	readonly nameClassName?: string;
}) {
	return (
		<Link
			to="/"
			aria-label="Repaint home"
			className={cn(
				"flex w-fit items-center gap-2.5 text-[22px] font-bold tracking-[-0.03em]",
				className
			)}
		>
			<img src="/branding/drawn.svg" alt="" width={34} height={40} />
			<span className={nameClassName}>Repaint</span>
		</Link>
	);
}
