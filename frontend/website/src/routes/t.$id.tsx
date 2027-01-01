import { createFileRoute } from "@tanstack/react-router";
import { type TranscriptDocument, TranscriptIdSchema } from "@repaint/transcripts";
import { type ReactElement, type ReactNode, useEffect, useState } from "react";

import { Notice, PaintLoader } from "@/components/transcript/Notice";
import { decryptTranscript } from "@/components/transcript/Decrypt";
import styles from "@/styles/transcript.css?url";
import { getTranscript, getTranscriptMedia } from "@/lib/TranscriptRequests";
import type { SavedMediaLink } from "@/server/Transcripts";

/** The decrypted content and browser-only viewer, ready to display together. */
interface OpenedTranscript {
	/** The authenticated snapshot decrypted in the browser. */
	document: TranscriptDocument;
	/** Signed links to the transcript's saved media, by media ID, or null when none could be loaded. */
	mediaUrls: Record<string, SavedMediaLink> | null;
	/** The viewer imported after decryption, including Skyra's web components. */
	View: typeof import("@/components/transcript/TranscriptView").default;
}

export const Route = createFileRoute("/t/$id")({
	head: () => ({
		meta: [
			{ name: "robots", content: "noindex, nofollow, noarchive" },
			{ name: "theme-color", content: "#141620" },
			{ title: "Repaint Transcripts" }
		],
		links: [{ rel: "stylesheet", href: styles }]
	}),
	component: TranscriptRoute,
	errorComponent: () => (
		<Page>
			<Notice
				title="This transcript didn't display"
				body="Its saved data couldn't be shown. Reload the page to try again."
				role="alert"
			/>
		</Page>
	)
});

/**
 * The viewer's own header over its page, in place of the site's.
 *
 * @param props - The page to frame.
 * @param props.children - The transcript or a notice.
 * @returns The framed page.
 */
function Page({ children }: { children: ReactNode }): ReactElement {
	return (
		<>
			<header className="viewer-header" aria-label="Repaint">
				<div className="viewer-brand">
					<img src="/branding/drawn.svg" width="34" height="34" alt="" />
					<span className="brand-name">Repaint</span>
				</div>
			</header>
			{children}
		</>
	);
}

/**
 * Remounts private state when navigating to a different transcript.
 *
 * @returns The page keyed by its route ID so a different transcript cannot reuse decrypted state.
 */
function TranscriptRoute(): ReactElement {
	const { id } = Route.useParams();
	return (
		<Page>
			<TranscriptPage key={id} id={id} />
		</Page>
	);
}

/**
 * Opens the capability URL without sending its fragment key to the server.
 *
 * @param props - The transcript selected by the current route.
 * @param props.id - The identifier used to retrieve ciphertext and authenticate its content.
 * @returns A loading state, explained failure, or the lazily loaded decrypted conversation.
 */
function TranscriptPage({ id }: { id: string }): ReactElement {
	const [opened, setOpened] = useState<OpenedTranscript | null>(null);
	const [error, setError] = useState<string | null>(null);

	useEffect(() => {
		window.document.title = error
			? "Unavailable transcript — Repaint Transcripts"
			: opened
				? `${Object.keys(opened.document.channels ?? {}).length > 1 ? "" : "#"}${opened.document.channelName} · ${opened.document.guildName} — Repaint Transcripts`
				: "Opening transcript… — Repaint Transcripts";

		return () => {
			window.document.title = "Repaint Transcripts";
		};
	}, [opened, error]);

	useEffect(() => {
		let current = true;

		/**
		 * Retrieves and decrypts ciphertext, then loads the viewer without replacing the opening status.
		 *
		 * @returns A promise that resolves after updating the mounted page; failures become visible errors.
		 * @remarks Results are ignored after this effect is cleaned up during navigation or unmounting.
		 */
		async function open(): Promise<void> {
			const key = window.location.hash.slice(1);
			if (!TranscriptIdSchema.safeParse(id).success || !/^[A-Za-z0-9_-]{43}$/.test(key)) {
				if (current)
					setError(
						"This link is missing part of its key. Copy the whole link again, including everything after the #."
					);
				return;
			}

			try {
				const result = await getTranscript({ data: id });
				if (result.status !== "ready") {
					if (current)
						setError(
							result.status === "missing"
								? "It has expired, or it was deleted."
								: "Transcripts can't be reached right now. Try again in a minute."
						);
					return;
				}

				const document = await decryptTranscript(id, key, result.payload);
				if (!current) return;

				const hasMedia = document.messages.some(message =>
					message.media?.some(entry => entry !== null && "id" in entry)
				);
				const [{ default: View }, media] = await Promise.all([
					import("@/components/transcript/TranscriptView"),
					hasMedia
						? getTranscriptMedia({ data: id }).catch(() => null)
						: Promise.resolve(null)
				]);
				const mediaUrls = media?.status === "ready" ? media.urls : null;

				if (current) setOpened({ document, mediaUrls, View });
			} catch {
				if (current)
					setError(
						"Check your connection and that you copied the whole link, then reload. If it still fails, the saved data may be damaged."
					);
			}
		}

		void open();
		return () => {
			current = false;
		};
	}, [id]);

	if (error) return <Notice title="This transcript didn't open" body={error} role="alert" />;
	if (!opened) return <OpeningTranscript />;

	const { document, mediaUrls, View } = opened;
	return <View document={document} mediaUrls={mediaUrls} />;
}

/**
 * Keeps the same loading presentation during decryption and viewer code loading.
 *
 * @returns The shared opening status with Repaint's paint loader.
 */
function OpeningTranscript(): ReactElement {
	return (
		<Notice
			title="Opening transcript"
			body="Decrypting it in your browser. The key never leaves this page."
			role="status"
			icon={<PaintLoader />}
		/>
	);
}
