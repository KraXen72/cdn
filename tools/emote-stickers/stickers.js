import { createAnimation } from "./webp.js";

// WhatsApp's requirements for stickers and packs
const CANVAS_SIZE = 512;
const ICON_SIZE = 96;
const MAX_STATIC_BYTES = 100_000;
const MAX_ANIMATED_BYTES = 500_000;
const MAX_ANIMATION_DURATION = 10_000;
const MIN_FRAME_DURATION = 8;
const MAX_PACK_SIZE = 30;
const MIN_PACK_SIZE = 3;

// sizes of the additional stickers in a pack with too few emotes, relative to the chosen size
const LARGER_SCALES = [1.5, 2];

// estimated width of a sticker in a WhatsApp chat, in the same units as the emote size setting
const WHATSAPP_STICKER_SIZE = 160;

const QUALITIES = [0.9, 0.75, 0.55, 0.35];
const FRAME_STEPS = [1, 2, 3, 4];

export function isSupported() {
	const canvas = document.createElement("canvas");
	return "ImageDecoder" in window && canvas.toDataURL("image/webp").startsWith("data:image/webp");
}

async function openDecoder(blob) {
	const decoder = new ImageDecoder({ data: await blob.arrayBuffer(), type: blob.type });
	// the frame count is final only once all data has been read
	await Promise.all([decoder.tracks.ready, decoder.completed]);
	return decoder;
}

export async function isAnimated(blob) {
	const decoder = await openDecoder(blob);
	const { frameCount } = decoder.tracks.selectedTrack;
	decoder.close();
	return frameCount > 1;
}

/** Split emotes evenly, so the last pack does not fall below WhatsApp's minimum size. */
function splitIntoPacks(emotes) {
	const packCount = Math.ceil(emotes.length / MAX_PACK_SIZE);
	const getBoundary = (index) => Math.floor((index * emotes.length) / packCount);
	return Array.from({ length: packCount }, (_, index) => emotes.slice(getBoundary(index), getBoundary(index + 1)));
}

/** Add larger versions of the emotes until the pack reaches WhatsApp's minimum size. */
function fillPack(emotes) {
	const filled = [...emotes];
	for (const scale of LARGER_SCALES) {
		if (filled.length >= MIN_PACK_SIZE) break;
		filled.push(...emotes.map((emote) => ({ ...emote, scale })));
	}

	return filled;
}

/** Arrange emotes into packs. WhatsApp does not allow static and animated stickers in one pack. */
export function createPacks(name, emotes) {
	const groups = {
		static: emotes.filter((emote) => !emote.animated),
		animated: emotes.filter((emote) => emote.animated),
	};
	return Object.entries(groups).flatMap(([kind, group]) =>
		splitIntoPacks(group).map((packEmotes, index) => ({
			title: `${name} ${kind} ${index + 1}`,
			emotes: fillPack(packEmotes),
		})));
}

/** Fit an image into a centered box. Coordinates are even, as animated WebP requires. */
function fitArea(image, boxSize, canvasSize) {
	const scale = boxSize / Math.max(image.displayWidth, image.displayHeight);
	const toEven = (value) => Math.max(2, 2 * Math.round(value / 2));
	const width = toEven(image.displayWidth * scale);
	const height = toEven(image.displayHeight * scale);
	const center = (length) => 2 * Math.floor((canvasSize - length) / 4);
	return { x: center(width), y: center(height), width, height };
}

function draw(image, canvasWidth, canvasHeight, area) {
	const canvas = new OffscreenCanvas(canvasWidth, canvasHeight);
	const context = canvas.getContext("2d");
	context.imageSmoothingQuality = "high";
	context.drawImage(image, area.x, area.y, area.width, area.height);
	return canvas;
}

async function encode(canvas, type, quality) {
	const blob = await canvas.convertToBlob({ type, quality });
	return new Uint8Array(await blob.arrayBuffer());
}

async function convertStatic(decoder, emoteSize) {
	const { image } = await decoder.decode();
	const canvas = draw(image, CANVAS_SIZE, CANVAS_SIZE, fitArea(image, emoteSize, CANVAS_SIZE));
	image.close();

	for (const quality of QUALITIES) {
		const sticker = await encode(canvas, "image/webp", quality);
		if (sticker.length <= MAX_STATIC_BYTES) return sticker;
	}

	throw new Error("The sticker is too large for WhatsApp");
}

/** Decode the frames that fit in WhatsApp's maximum duration, each cropped to the emote's area. */
async function decodeFrames(decoder, emoteSize) {
	const frames = [];
	let area = null;
	let totalDuration = 0;

	for (let frameIndex = 0; frameIndex < decoder.tracks.selectedTrack.frameCount; frameIndex++) {
		const { image } = await decoder.decode({ frameIndex });
		const duration = Math.max(MIN_FRAME_DURATION, Math.round((image.duration ?? 0) / 1000));
		totalDuration += duration;
		if (totalDuration > MAX_ANIMATION_DURATION) {
			image.close();
			break;
		}

		area ??= fitArea(image, emoteSize, CANVAS_SIZE);
		const canvas = draw(image, area.width, area.height, { ...area, x: 0, y: 0 });
		frames.push({ canvas, duration });
		image.close();
	}

	return { frames, area };
}

/** Keep every nth frame, showing it for as long as the frames it replaces. */
function dropFrames(frames, step) {
	const kept = [];
	for (let index = 0; index < frames.length; index += step) {
		const replaced = frames.slice(index, index + step);
		const duration = replaced.reduce((total, frame) => total + frame.duration, 0);
		kept.push({ canvas: frames[index].canvas, duration });
	}

	return kept;
}

async function convertAnimated(decoder, emoteSize) {
	const { frames, area } = await decodeFrames(decoder, emoteSize);

	for (const step of FRAME_STEPS) {
		const keptFrames = dropFrames(frames, step);
		for (const quality of QUALITIES) {
			const encodedFrames = [];
			for (const { canvas, duration } of keptFrames) {
				encodedFrames.push({ data: await encode(canvas, "image/webp", quality), duration });
			}

			const sticker = createAnimation(encodedFrames, CANVAS_SIZE, area);
			if (sticker.length <= MAX_ANIMATED_BYTES) return sticker;
		}
	}

	throw new Error("The animation is too large for WhatsApp");
}

/** Convert an emote to a WhatsApp sticker, padded so it appears at `size` in the chat. */
export async function convertEmote(emote, size) {
	const scaledSize = Math.min(size * (emote.scale ?? 1), WHATSAPP_STICKER_SIZE);
	const emoteSize = (CANVAS_SIZE * scaledSize) / WHATSAPP_STICKER_SIZE;
	const decoder = await openDecoder(emote.blob);
	try {
		return emote.animated ? await convertAnimated(decoder, emoteSize) : await convertStatic(decoder, emoteSize);
	} catch (error) {
		throw new Error(`:${emote.shortcode}: could not be converted. ${error.message}`);
	} finally {
		decoder.close();
	}
}

async function createIcon(emote) {
	const decoder = await openDecoder(emote.blob);
	const { image } = await decoder.decode();
	const canvas = draw(image, ICON_SIZE, ICON_SIZE, fitArea(image, ICON_SIZE, ICON_SIZE));
	image.close();
	decoder.close();
	return encode(canvas, "image/png");
}

/** Build a .wastickers file: a zip with the title, author, icon and stickers. */
export async function createPackFile(pack, size, onProgress) {
	const files = {
		"title.txt": fflate.strToU8(pack.title),
		"author.txt": fflate.strToU8("Emote stickers"),
		"cover.png": await createIcon(pack.emotes[0]),
	};

	for (const [index, emote] of pack.emotes.entries()) {
		const number = String(index + 1).padStart(2, "0");
		const safeName = emote.shortcode.replace(/[^\w-]/g, "_");
		files[`${number}_${safeName}.webp`] = await convertEmote(emote, size);
		onProgress(index + 1);
	}

	return new Blob([fflate.zipSync(files, { level: 0 })], { type: "application/octet-stream" });
}
