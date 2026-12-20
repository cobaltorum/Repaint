import { useEffect } from "react";

/**
 * Plays what's below the first screen once it's reached: a `.fade` as it comes into view, a `.scene`
 * once a good part of it has. What's already on screen plays as the page loads, and without scripts
 * everything does, so nothing stays hidden.
 */
export function useScenes(): void {
	useEffect(() => {
		if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;

		const stopFades = playOnScroll(".fade", 0.06);
		const stopScenes = playOnScroll(".scene", 0.3);

		return () => {
			stopFades();
			stopScenes();
		};
	}, []);
}

/**
 * Holds back the matching elements until their top is above the bottom part of the screen.
 *
 * @param selector What to hold back.
 * @param bottom The share of the screen's height, from the bottom, that doesn't count yet.
 * @returns Stops watching and lets everything show.
 */
function playOnScroll(selector: string, bottom: number): () => void {
	const observer = new IntersectionObserver(
		entries => {
			for (const { isIntersecting, target } of entries) {
				if (!isIntersecting) continue;
				target.setAttribute("data-scene", "playing");
				observer.unobserve(target);
			}
		},
		{ rootMargin: `0px 0px -${bottom * 100}% 0px` }
	);

	const waiting = [...document.querySelectorAll(selector)].filter(
		element => element.getBoundingClientRect().top >= window.innerHeight * (1 - bottom)
	);

	for (const element of waiting) {
		element.setAttribute("data-scene", "waiting");
		observer.observe(element);
	}

	return () => {
		observer.disconnect();
		// The footer outlives the page, so it mustn't stay hidden on the next one.
		for (const element of waiting) element.removeAttribute("data-scene");
	};
}
