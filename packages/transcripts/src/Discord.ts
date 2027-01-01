// Embeds and components as transcripts keep them, which is how backend/core writes them.

interface EmbedMedia {
	url: string | null;
	proxyUrl: string | null;
	contentType: string | null;
	description: string | null;
	height: number | null;
	width: number | null;
}

/** An embed in a saved message. */
export interface EmbedJSON {
	title: string | null;
	type: string | null;
	description: string | null;
	url: string | null;
	timestamp: number | null;
	createdAt: string | null;
	color: number | null;
	hexColor: string | null;
	footer: { text: string; iconUrl: string | null; proxyIconUrl: string | null } | null;
	image: EmbedMedia | null;
	thumbnail: EmbedMedia | null;
	video: EmbedMedia | null;
	provider: { name: string | null; url: string | null } | null;
	author: {
		name: string;
		url: string | null;
		iconUrl: string | null;
		proxyIconUrl: string | null;
	} | null;
	fields: { name: string; value: string; inline: boolean }[];
}

interface Emoji {
	id: string | null;
	name: string | null;
	animated: boolean;
}

interface MediaItem {
	url: string;
	proxyUrl: string | null;
	width: number | null;
	height: number | null;
	contentType: string | null;
}

interface Base<Type extends number> {
	/** Discord's number for the kind of component. */
	type: Type;
	id: number | null;
}

interface BaseButton<Style extends number> extends Base<2> {
	style: Style;
	disabled: boolean;
}

interface LabeledButton<Style extends number> extends BaseButton<Style> {
	label: string | null;
	emoji: Emoji | null;
}

type Button =
	| (LabeledButton<1 | 2 | 3 | 4> & { customId: string })
	| (LabeledButton<5> & { url: string })
	| (BaseButton<6> & { skuId: string });

interface BaseSelect<Type extends number> extends Base<Type> {
	customId: string;
	placeholder: string | null;
	minValues: number;
	maxValues: number;
	disabled: boolean;
}

type Select =
	| (BaseSelect<3> & {
			options: {
				label: string;
				value: string;
				description: string | null;
				emoji: Emoji | null;
				default: boolean;
			}[];
	  })
	| (BaseSelect<5 | 6 | 7 | 8> & { defaultValues: { id: string; type: string }[] });

interface Text extends Base<10> {
	content: string;
}

interface Thumbnail extends Base<11> {
	media: MediaItem;
	description: string | null;
	spoiler: boolean;
}

/** A component in a saved message. */
export type MessageComponentJSON =
	| (Base<1> & { components: MessageComponentJSON[] })
	| Button
	| Select
	| (Base<9> & { components: Text[]; accessory: Button | Thumbnail })
	| Text
	| Thumbnail
	| (Base<12> & { items: { media: MediaItem; description: string | null; spoiler: boolean }[] })
	| (Base<13> & { file: MediaItem; spoiler: boolean; name: string | null; size: number | null })
	| (Base<14> & { divider: boolean; spacing: number })
	| (Base<17> & {
			accentColor: number | null;
			hexAccentColor: string | null;
			spoiler: boolean;
			components: MessageComponentJSON[];
	  });
