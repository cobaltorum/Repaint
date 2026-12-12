import { useEffect, useRef, useState } from "react";

/**
 * Tracks whether an element is on screen.
 *
 * @param threshold How much of it must show to count, from 0 to 1.
 * @returns A ref for the element, and whether it's on screen now.
 */
export function useInView<T extends Element>(threshold = 0.3) {
	const ref = useRef<T>(null);
	const [isInView, setInView] = useState(false);

	useEffect(() => {
		const element = ref.current;
		if (!element) return;

		const observer = new IntersectionObserver(
			([entry]) => setInView(Boolean(entry?.isIntersecting)),
			{
				threshold
			}
		);

		observer.observe(element);
		return () => observer.disconnect();
	}, [threshold]);

	return [ref, isInView] as const;
}

/**
 * Whether the visitor asked for less motion. False while rendering on the server.
 *
 * @returns Whether to skip animation.
 */
export function usePrefersReducedMotion(): boolean {
	const [isReduced, setReduced] = useState(false);

	useEffect(() => {
		const query = window.matchMedia("(prefers-reduced-motion: reduce)");
		const update = () => setReduced(query.matches);

		update();
		query.addEventListener("change", update);
		return () => query.removeEventListener("change", update);
	}, []);

	return isReduced;
}

/**
 * Marks every `.rise` element with `data-seen` once it scrolls into view, so it rises in once.
 */
export function useRiseOnScroll(): void {
	useEffect(() => {
		const observer = new IntersectionObserver(
			entries => {
				for (const entry of entries) {
					if (!entry.isIntersecting) continue;
					entry.target.setAttribute("data-seen", "");
					observer.unobserve(entry.target);
				}
			},
			{ threshold: 0.15 }
		);

		const watch = () => {
			for (const element of document.querySelectorAll(".rise:not([data-seen])")) {
				observer.observe(element);
			}
		};
		// A page reached by a link can mount after its URL changes, so watch for elements added later.
		const additions = new MutationObserver(watch);

		watch();
		additions.observe(document.body, { childList: true, subtree: true });

		return () => {
			additions.disconnect();
			observer.disconnect();
		};
	}, []);
}
