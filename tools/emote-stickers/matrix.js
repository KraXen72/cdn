const PACK_EVENT_TYPE = "im.ponies.room_emotes";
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

	constructor(homeserver) {
		this.homeserver = homeserver;
	}

	/** Send a request, waiting and retrying when the server limits the request rate. */
	async #request(path, options = {}) {
		const headers = this.#token ? { Authorization: `Bearer ${this.#token}` } : {};

		for (let attempt = 1; ; attempt++) {
			const response = await fetch(`${this.homeserver}/_matrix/client/${path}`, { ...options, headers });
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
		this.#token = (await response.json()).access_token;
	}

	async signOut() {
		await this.#request("v3/logout", { method: "POST", body: "{}" });
		this.#token = null;
	}

	/** List the joined spaces that have bridged emotes, as `{ name, emotes: [{ shortcode, url }] }`. */
	async listServers() {
		const response = await this.#request("v3/joined_rooms");
		const { joined_rooms: roomIds } = await response.json();

		const servers = await mapParallel(roomIds, async (roomId) => {
			const pack = await this.#getState(roomId, `${PACK_EVENT_TYPE}/${BRIDGE_PACK_KEY}`);
			const emotes = Object.entries(pack?.images ?? {}).map(([shortcode, image]) => ({ shortcode, url: image.url }));
			if (emotes.length === 0) return null;

			const nameEvent = await this.#getState(roomId, "m.room.name");
			emotes.sort((a, b) => a.shortcode.localeCompare(b.shortcode));
			return { name: nameEvent?.name ?? roomId, emotes };
		});

		return servers.filter(Boolean);
	}

	/** Return a state event's content, or null when the room has none or does not let us read it. */
	async #getState(roomId, state) {
		try {
			const response = await this.#request(`v3/rooms/${encodeURIComponent(roomId)}/state/${state}`);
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
