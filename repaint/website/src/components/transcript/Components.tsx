import { DiscordSpoiler } from "@skyra/discord-components-react";
import type { MessageComponentJSON } from "@repaint/discord-core";
import type { ReactNode } from "react";

import { Markdown } from "@/components/transcript/Markdown";
import { Media, resolveMedia } from "@/components/transcript/Media";
import { Emoji } from "@/components/transcript/Emoji";
import { safeLink } from "@/components/transcript/Links";

/**
 * Identifies layouts whose attachment visibility is controlled entirely by Components V2.
 * The stored message does not retain flags, but these component types require IS_COMPONENTS_V2.
 */
export function isComponentsV2(components: readonly MessageComponentJSON[]): boolean {
	return components.some(component => component.type >= 9);
}

/**
 * Renders legacy controls and Components V2 without any Discord interaction handlers.
 *
 * @param props - The captured components and their rendering context.
 * @param props.components - Client's serialized components, including any nested layouts.
 * @param props.mentions - User, role, and channel names fixed at generation time.
 * @param props.attachments - This message's attachment URLs for resolving attachment:// references.
 * @param props.depth - The current nesting depth; defaults to zero for root components.
 * @returns Archived controls and content, or a notice when the nesting limit is exceeded.
 */
export function Components({
	components,
	mentions,
	attachments,
	depth = 0
}: {
	components: readonly MessageComponentJSON[];
	mentions: Record<string, string>;
	attachments: readonly string[];
	depth?: number;
}): ReactNode {
	if (depth > 10) return <span className="unavailable">Component nesting limit reached.</span>;

	return components.map((component, index) => {
		const nested = (children: readonly MessageComponentJSON[]) => (
			<Components
				components={children}
				mentions={mentions}
				attachments={attachments}
				depth={depth + 1}
			/>
		);
		let result: ReactNode;

		switch (component.type) {
			case 1:
				result = <div className="action-row">{nested(component.components)}</div>;
				break;
			case 2: {
				const label = "label" in component ? component.label : "Premium button";
				const emoji =
					"emoji" in component && component.emoji ? (
						<Emoji
							id={component.emoji.id}
							name={component.emoji.name ?? "emoji"}
							animated={component.emoji.animated}
						/>
					) : null;
				const url = "url" in component ? safeLink(component.url) : null;
				result =
					url && !component.disabled ? (
						<a
							className="discord-button link-button"
							href={url}
							target="_blank"
							rel="noopener noreferrer"
						>
							{emoji}
							{label} ↗
						</a>
					) : (
						<button
							className={`discord-button button-style-${component.style}`}
							data-original-disabled={component.disabled || undefined}
							disabled
							title="Archived control; Discord interactions are unavailable."
						>
							{emoji}
							{label}
						</button>
					);
				break;
			}
			case 3:
			case 5:
			case 6:
			case 7:
			case 8: {
				const options = "options" in component ? component.options : [];
				const selected = options
					.filter(option => option.default)
					.map(option => option.label);
				if ("defaultValues" in component) {
					selected.push(
						...component.defaultValues.map(
							value =>
								`${value.type === "channel" ? "#" : "@"}${mentions[value.id] ?? value.id}`
						)
					);
				}
				const label = selected.length
					? selected.join(", ")
					: component.placeholder || "Make a selection";
				result = (
					<details
						className="discord-select"
						data-original-disabled={component.disabled || undefined}
					>
						<summary
							onClick={event => {
								if (component.disabled || !options.length)
									event.preventDefault();
							}}
							title="Archived selection; no Discord action will be performed."
						>
							<span>{label}</span>
							<span aria-hidden="true">⌄</span>
						</summary>
						<div className="select-options">
							{options.map((option, optionIndex) => (
								<div className="select-option" key={optionIndex}>
									{option.emoji && (
										<Emoji
											id={option.emoji.id}
											name={option.emoji.name ?? "emoji"}
											animated={option.emoji.animated}
										/>
									)}
									<div>
										<span>{option.label}</span>
										{option.description && (
											<small>{option.description}</small>
										)}
									</div>
									{option.default && (
										<span aria-label="Selected">✓</span>
									)}
								</div>
							))}
						</div>
					</details>
				);
				break;
			}
			case 9:
				result = (
					<div className="v2-section">
						<div>{nested(component.components)}</div>
						<div className="v2-accessory">{nested([component.accessory])}</div>
					</div>
				);
				break;
			case 10:
				result = (
					<div className="v2-text">
						<Markdown
							text={component.content}
							mentions={mentions}
							context="component"
						/>
					</div>
				);
				break;
			case 11: {
				const media = (
					<div className="v2-thumbnail">
						<Media
							url={resolveMedia(
								component.media.proxyUrl || component.media.url,
								attachments
							)}
							name={component.description}
							kind="image"
						/>
					</div>
				);
				result = component.spoiler ? <DiscordSpoiler>{media}</DiscordSpoiler> : media;
				break;
			}
			case 12:
				result = (
					<div
						className={`v2-gallery ${component.items.length === 1 ? "single" : ""}`}
						data-count={component.items.length}
					>
						{component.items.map((item, itemIndex) => {
							const media = (
								<Media
									url={resolveMedia(
										item.media.proxyUrl || item.media.url,
										attachments
									)}
									name={item.description}
									kind={
										item.media.contentType?.startsWith("video/")
											? "video"
											: item.media.contentType?.startsWith(
														"image/"
												  )
												? "image"
												: undefined
									}
								/>
							);
							return (
								<div key={itemIndex}>
									{item.spoiler ? (
										<DiscordSpoiler>{media}</DiscordSpoiler>
									) : (
										media
									)}
								</div>
							);
						})}
					</div>
				);
				break;
			case 13: {
				const file = (
					<Media
						url={resolveMedia(component.file.url, attachments)}
						name={component.name}
						file
					/>
				);
				result = component.spoiler ? <DiscordSpoiler>{file}</DiscordSpoiler> : file;
				break;
			}
			case 14:
				result = (
					<div className={`v2-separator spacing-${component.spacing}`}>
						{component.divider && <hr />}
					</div>
				);
				break;
			case 17: {
				const color = component.accentColor;
				const container = (
					<div
						className="v2-container"
						style={
							Number.isInteger(color) &&
							color !== null &&
							color >= 0 &&
							color <= 0xffffff
								? {
										borderLeftColor: `#${color.toString(16).padStart(6, "0")}`,
										borderLeftWidth: 4
									}
								: undefined
						}
					>
						{nested(component.components)}
					</div>
				);
				result = component.spoiler ? (
					<DiscordSpoiler>{container}</DiscordSpoiler>
				) : (
					container
				);
				break;
			}
			default:
				result = (
					<span className="unavailable">
						This component is not supported by this viewer yet.
					</span>
				);
		}

		return (
			<div className="archived-component" data-component-type={component.type} key={index}>
				{result}
			</div>
		);
	});
}
