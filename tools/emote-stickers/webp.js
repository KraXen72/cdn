// Browsers can encode a still WebP but not an animated one. An animated WebP is a list of still
// images with some headers, so it can be assembled from stills.
// Format: https://developers.google.com/speed/webp/docs/riff_container

const ANIMATION_FLAG = 0x02;
const ALPHA_FLAG = 0x10;
const DO_NOT_BLEND_FLAG = 0x02;

const IMAGE_CHUNKS = new Set(["ALPH", "VP8 ", "VP8L"]);

function concatenate(parts) {
	const result = new Uint8Array(parts.reduce((total, part) => total + part.length, 0));
	let offset = 0;
	for (const part of parts) {
		result.set(part, offset);
		offset += part.length;
	}

	return result;
}

/** Encode a number as little-endian bytes. */
function encodeNumber(value, byteCount) {
	return Uint8Array.from({ length: byteCount }, (_, index) => (value >>> (8 * index)) & 0xff);
}

function createChunk(name, data) {
	const padding = new Uint8Array(data.length % 2);
	return concatenate([new TextEncoder().encode(name), encodeNumber(data.length, 4), data, padding]);
}

/** Take the chunks holding the image itself from a still WebP file. */
function extractImageChunks(file) {
	const view = new DataView(file.buffer, file.byteOffset, file.byteLength);
	const chunks = [];

	// the file starts with 12 bytes: "RIFF", the file size and "WEBP"
	let offset = 12;
	while (offset + 8 <= file.length) {
		const name = new TextDecoder().decode(file.subarray(offset, offset + 4));
		const size = view.getUint32(offset + 4, true);
		const end = offset + 8 + size + (size % 2);
		if (IMAGE_CHUNKS.has(name)) chunks.push(file.subarray(offset, end));
		offset = end;
	}

	return concatenate(chunks);
}

/**
 * Join still WebP files into an endlessly looping animation.
 *
 * @param frames `{ data, duration }` per frame, with the duration in milliseconds
 * @param canvasSize width and height of the animation
 * @param area `{ x, y, width, height }` that every frame covers; x and y must be even
 */
export function createAnimation(frames, canvasSize, area) {
	const header = createChunk("VP8X", concatenate([
		encodeNumber(ANIMATION_FLAG | ALPHA_FLAG, 4),
		encodeNumber(canvasSize - 1, 3),
		encodeNumber(canvasSize - 1, 3),
	]));

	// four bytes of transparent background, then two for the loop count, where 0 is endless
	const animation = createChunk("ANIM", new Uint8Array(6));

	const frameChunks = frames.map(({ data, duration }) => createChunk("ANMF", concatenate([
		encodeNumber(area.x / 2, 3),
		encodeNumber(area.y / 2, 3),
		encodeNumber(area.width - 1, 3),
		encodeNumber(area.height - 1, 3),
		encodeNumber(duration, 3),
		encodeNumber(DO_NOT_BLEND_FLAG, 1),
		extractImageChunks(data),
	])));

	const content = concatenate([new TextEncoder().encode("WEBP"), header, animation, ...frameChunks]);
	return createChunk("RIFF", content);
}
