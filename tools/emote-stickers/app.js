import { findHomeserver, mapParallel, MatrixClient } from "./matrix.js";
import { createPackFile, isAnimated, isSupported, MIN_PACK_SIZE, splitIntoPacks } from "./stickers.js";

// remembers the homeserver while its sign-in page is open
const SSO_HOMESERVER_KEY = "emote-stickers-homeserver";

const getElement = (id) => document.getElementById(id);
const sections = ["account-form", "login-form", "server-section", "pack-section"].map(getElement);
const statusText = getElement("status");
const progressBar = getElement("progress");
const sizeInput = getElement("size");

let client = null;

function showSections(...ids) {
	for (const section of sections) section.hidden = !ids.includes(section.id);
}

function setStatus(text, { isError = false } = {}) {
	statusText.textContent = text;
	statusText.hidden = !text;
	statusText.classList.toggle("error", isError);
}

function setProgress(value, max) {
	progressBar.hidden = false;
	progressBar.max = max;
	progressBar.value = value;
}

function createElement(tag, properties, ...children) {
	const element = Object.assign(document.createElement(tag), properties);
	element.append(...children);
	return element;
}

/** Run a step with the buttons disabled, and show its error if it fails. */
async function run(text, task) {
	const buttons = [...document.querySelectorAll("main button")];
	for (const button of buttons) button.disabled = true;
	setStatus(text);

	try {
		await task();
		setStatus("");
	} catch (error) {
		console.error(error);
		setStatus(error.message, { isError: true });
	} finally {
		progressBar.hidden = true;
		for (const button of buttons) button.disabled = false;
	}
}

async function showLogin(userId) {
	client = new MatrixClient(await findHomeserver(userId));
	const loginTypes = await client.getLoginTypes();

	getElement("server-name").textContent = new URL(client.homeserver).host;
	getElement("password-login").hidden = !loginTypes.includes("m.login.password");
	getElement("sso-login").hidden = !loginTypes.includes("m.login.sso");
	showSections("login-form");
}

function openSsoLogin() {
	sessionStorage.setItem(SSO_HOMESERVER_KEY, client.homeserver);
	location.href = client.getSsoUrl(location.origin + location.pathname);
}

async function showServers() {
	getElement("sign-out").hidden = false;
	showSections();
	setStatus("Looking for bridged servers…");

	const servers = await client.listServers();
	if (servers.length === 0) {
		throw new Error("None of your joined spaces has bridged Discord emotes. Join the server's space first.");
	}

	getElement("servers").replaceChildren(...servers.map((server) => createElement("button", {
		type: "button",
		textContent: `${server.name} (${server.emotes.length} emotes)`,
		onclick: () => run("Downloading emotes…", () => showPacks(server)),
	})));
	showSections("server-section");
}

async function downloadEmotes(emotes) {
	let downloaded = 0;
	setProgress(0, emotes.length);

	return mapParallel(emotes, async ({ shortcode, url }) => {
		const blob = await client.download(url);
		const animated = await isAnimated(blob).catch(() => {
			throw new Error(`:${shortcode}: is not a readable image (${blob.type || "unknown type"})`);
		});
		setProgress(++downloaded, emotes.length);
		return { shortcode, blob, animated };
	});
}

/** Return the server's emotes, preceded by the extra ones the user asked for. */
async function collectEmotes(server) {
	const shortcodes = getElement("extra-emotes").value.split(/[\s,:]+/).filter(Boolean);
	if (shortcodes.length === 0) return server.emotes;

	const extraEmotes = await client.findEmotes(shortcodes);
	const extraUrls = new Set(extraEmotes.map((emote) => emote.url));
	return [...extraEmotes, ...server.emotes.filter((emote) => !extraUrls.has(emote.url))];
}

async function showPacks(server) {
	const emotes = await downloadEmotes(await collectEmotes(server));

	// converting happens on the device, so the session is no longer needed
	await client.signOut();
	getElement("sign-out").hidden = true;

	// WhatsApp does not allow static and animated stickers in one pack
	const groups = {
		static: emotes.filter((emote) => !emote.animated),
		animated: emotes.filter((emote) => emote.animated),
	};
	const packs = Object.entries(groups).flatMap(([kind, group]) =>
		splitIntoPacks(group).map((packEmotes, index) => ({
			title: `${server.name} ${kind} ${index + 1}`,
			emotes: packEmotes,
		})));

	getElement("packs").replaceChildren(...packs.map(createPackCard));
	showSections("pack-section");
}

function createPackCard(pack) {
	const count = pack.emotes.length;
	const warning = count < MIN_PACK_SIZE ? `, WhatsApp needs ${MIN_PACK_SIZE}: add more in Sticker Maker` : "";
	const thumbnails = pack.emotes.map(({ shortcode, blob }) => {
		const src = URL.createObjectURL(blob);
		return createElement("img", { src, alt: shortcode, title: shortcode, onload: () => URL.revokeObjectURL(src) });
	});

	return createElement("article", { className: "pack" },
		createElement("h3", { textContent: pack.title }),
		createElement("p", { textContent: `${count} emotes${warning}` }),
		createElement("div", { className: "thumbnails" }, ...thumbnails),
		createElement("button", {
			type: "button",
			textContent: "Save pack",
			onclick: () => run(`Converting ${pack.title}…`, () => savePack(pack)),
		}));
}

async function savePack(pack) {
	setProgress(0, pack.emotes.length);
	const file = await createPackFile(pack, Number(sizeInput.value), (count) => setProgress(count, pack.emotes.length));

	const url = URL.createObjectURL(file);
	const fileName = pack.title.replace(/[^\p{L}\p{N}_-]+/gu, "-");
	createElement("a", { href: url, download: `${fileName}.wastickers` }).click();
	setTimeout(() => URL.revokeObjectURL(url), 60_000);
}

/** Continue after the homeserver's sign-in page has sent the user back with a login token. */
async function finishSsoLogin(loginToken) {
	history.replaceState(null, "", location.pathname);
	const homeserver = sessionStorage.getItem(SSO_HOMESERVER_KEY);
	sessionStorage.removeItem(SSO_HOMESERVER_KEY);
	if (!homeserver) throw new Error("The sign-in was started in another tab. Please try again.");

	client = new MatrixClient(homeserver);
	await client.signInWithSsoToken(loginToken);
	await showServers();
}

function showSize() {
	getElement("size-label").textContent = sizeInput.value;
}

getElement("account-form").addEventListener("submit", (event) => {
	event.preventDefault();
	run("Contacting your server…", () => showLogin(getElement("user").value.trim()));
});

getElement("login-form").addEventListener("submit", (event) => {
	event.preventDefault();
	run("Signing in…", async () => {
		await client.signInWithPassword(getElement("user").value.trim(), getElement("password").value);
		getElement("password").value = "";
		await showServers();
	});
});

getElement("sso-login").addEventListener("click", openSsoLogin);
getElement("sign-out").addEventListener("click", () => run("Signing out…", async () => {
	await client.signOut();
	location.reload();
}));
sizeInput.addEventListener("input", showSize);

showSize();
const loginToken = new URLSearchParams(location.search).get("loginToken");
if (!isSupported()) {
	showSections();
	setStatus("This browser cannot create WebP stickers. Open this page in Chrome.", { isError: true });
} else if (loginToken) {
	run("Signing in…", () => finishSsoLogin(loginToken));
}
