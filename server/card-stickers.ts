export const STICKER_KINDS = ["test", "merge", "later", "review", "star", "blocked", "discuss", "docs"] as const;
export type StickerKind = (typeof STICKER_KINDS)[number];

export function isStickerKind(value: unknown): value is StickerKind {
	return STICKER_KINDS.some((kind) => kind === value);
}

/** An optional field makes old board files load with no stickers. Keep the order they were added. */
export function savedStickers(value: unknown): { stickers?: StickerKind[] } {
	const stickers = Array.isArray(value) ? [...new Set(value.filter(isStickerKind))] : [];
	return stickers.length ? { stickers } : {};
}
