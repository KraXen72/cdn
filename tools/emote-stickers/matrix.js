const PACK_EVENT_TYPE = "im.ponies.room_emotes";
const ROOM_PACK_TYPES = new Set([PACK_EVENT_TYPE, "m.room.image_pack"]);
const PERSONAL_PACK_TYPE = "im.ponies.user_emotes";
const BRIDGE_PACK_KEY = "moe.cadence.ooye.pack.emojis";

const PARALLEL_REQUESTS = 6;
const MAX_ATTEMPTS = 8;

const wait = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds));

/** Like `Promise.all(items.map(task))`, with a limit on how many tasks run at once. */
export async function mapParallel(items, task) {
	const results = [];
	let next = 0;

	async function work() {
		while (next < items.length) {
			const index = next++;
			results[index] = await task(items[index]);
		}
	}

	await Promise.all(Array.from({ length: PARALLEL_REQUESTS }, work));
	return results;
}

/** List a pack's emotes as `{ shortcode, url }`. */
function getEmotes(pack) {
	return Object.entries(pack?.images ?? {}).map(([shortcode, image]) => ({ shortcode, url: image.url }));
}

/** Find the homeserver URL for a Matrix ID such as `@name:example.org`. */
export async function findHomeserver(userId) {
	const serverName = userId.slice(userId.indexOf(":") + 1);
	try {
		const response = await fetch(`https://${serverName}/.well-known/matrix/client`);
		const discovery = await response.json();
		return discovery["m.homeserver"].base_url.replace(/\/+$/, "");
	} catch {
		// servers without a discovery file are reachable at their own name
		return `https://${serverName}`;
	}
}

/** The few Matrix API calls needed to read a bridged emote pack. */
export class MatrixClient {
	#token = null;
	#userId = null;

	constructor(homeserver) {
		this.homeserver = homeserver;
	}

	/** Send a request, waiting and retrying when the server limits the request rate. */
	async #request(path, options = {}) {
		const headers = this.#token ? { Authorization: `Bearer ${this.#token}` } : {};

		for (let attempt = 1; ; attempt++) {
			const response = await fetch(`${this.homeserver}/_matrix/client/${path}`, { ...options, headers }).catch(() => {
				throw new Error(`Could not reach ${this.homeserver}. Check your connection or turn off ad blocking for this page.`);
			});
			if (response.ok) return response;

			const error = await response.json().catch(() => ({}));
			if (response.status === 429 && attempt < MAX_ATTEMPTS) {
				await wait(error.retry_after_ms ?? 1000 * attempt);
				continue;
			}

			const message = error.error ?? `${path} failed with status ${response.status}`;
			throw Object.assign(new Error(message), { status: response.status });
		}
	}

	async getLoginTypes() {
		const response = await this.#request("v3/login");
		const { flows } = await response.json();
		return flows.map((flow) => flow.type);
	}

	getSsoUrl(returnUrl) {
		return `${this.homeserver}/_matrix/client/v3/login/sso/redirect?redirectUrl=${encodeURIComponent(returnUrl)}`;
	}

	signInWithPassword(user, password) {
		return this.#signIn({ type: "m.login.password", identifier: { type: "m.id.user", user }, password });
	}

	signInWithSsoToken(token) {
		return this.#signIn({ type: "m.login.token", token });
	}

	async #signIn(credentials) {
		const body = JSON.stringify({ ...credentials, initial_device_display_name: "Emote stickers" });
		const response = await this.#request("v3/login", { method: "POST", body });
		const session = await response.json();
		this.#token = session.access_token;
		this.#userId = session.user_id;
	}

	async signOut() {
		await this.#request("v3/logout", { method: "POST", body: "{}" });
		this.#token = null;
	}

	async #listRoomIds() {
		const response = await this.#request("v3/joined_rooms");
		return (await response.json()).joined_rooms;
	}

	/** List the joined spaces that have bridged emotes, as `{ name, emotes: [{ shortcode, url }] }`. */
	async listServers() {
		const servers = await mapParallel(await this.#listRoomIds(), async (roomId) => {
			const emotes = getEmotes(await this.#getOptional(this.#getStatePath(roomId, `/${PACK_EVENT_TYPE}/${BRIDGE_PACK_KEY}`)));
			if (emotes.length === 0) return null;

			const nameEvent = await this.#getOptional(this.#getStatePath(roomId, "/m.room.name"));
			emotes.sort((a, b) => a.shortcode.localeCompare(b.shortcode));
			return { name: nameEvent?.name ?? roomId, emotes };
		});

		return servers.filter(Boolean);
	}

	/** Find emotes by shortcode in the personal pack first, then in the packs of all joined rooms. */
	async findEmotes(shortcodes) {
		const personalPack = await this.#getOptional(
			`v3/user/${encodeURIComponent(this.#userId)}/account_data/${PERSONAL_PACK_TYPE}`,
		);
		const available = getEmotes(personalPack);
		const find = (shortcode) =>
			available.find((emote) => emote.shortcode.toLowerCase() === shortcode.toLowerCase());

		if (!shortcodes.every(find)) available.push(...await this.#listRoomEmotes());

		const missing = shortcodes.filter((shortcode) => !find(shortcode));
		if (missing.length > 0) {
			throw new Error(`Not found in your personal pack or your rooms' packs: ${missing.join(", ")}`);
		}

		return shortcodes.map(find);
	}

	async #listRoomEmotes() {
		const roomEmotes = await mapParallel(await this.#listRoomIds(), async (roomId) => {
			// a room can have several packs under any name, so this has to read its whole state
			const events = await this.#getOptional(this.#getStatePath(roomId)) ?? [];
			return events.filter((event) => ROOM_PACK_TYPES.has(event.type)).flatMap((event) => getEmotes(event.content));
		});
		return roomEmotes.flat();
	}

	#getStatePath(roomId, event = "") {
		return `v3/rooms/${encodeURIComponent(roomId)}/state${event}`;
	}

	/** Return the response's data, or null when it does not exist or we are not allowed to read it. */
	async #getOptional(path) {
		try {
			const response = await this.#request(path);
			return await response.json();
		} catch (error) {
			if (error.status === 403 || error.status === 404) return null;
			throw error;
		}
	}

	async download(mxcUrl) {
		const response = await this.#request(`v1/media/download/${mxcUrl.replace(/^mxc:\/\//, "")}`);
		return response.blob();
	}
}
