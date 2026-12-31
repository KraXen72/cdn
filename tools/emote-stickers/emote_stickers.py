# /// script
# requires-python = ">=3.11"
# dependencies = ["pillow>=11", "requests>=2.32", "sticker-convert>=2.22,<3"]
# ///
"""
Turn the emotes of a Discord server bridged to Matrix into WhatsApp sticker packs.

Reads the emote pack that the Out Of Your Element bridge keeps in the server's
Matrix space, converts the images with sticker-convert and zips them into
.wastickers files, which the Sticker Maker app can import.
"""

import argparse
import getpass
import math
import os
import re
import subprocess
import sys
import tempfile
import zipfile
from io import BytesIO
from pathlib import Path

import requests
from PIL import Image
from requests.adapters import HTTPAdapter
from urllib3.util import Retry

PACK_EVENT_TYPE = "im.ponies.room_emotes"
BRIDGE_PACK_KEY = "moe.cadence.ooye.pack.emojis"

# WhatsApp allows at most 30 stickers in a pack
MAX_PACK_SIZE = 30
MIN_PACK_SIZE = 3

ICON_SIZE = 96

# estimated width of a sticker in a WhatsApp chat, in the same units as --size
WHATSAPP_STICKER_SIZE = 160

EXTENSIONS = {
    "image/png": ".png",
    "image/apng": ".apng",
    "image/gif": ".gif",
    "image/webp": ".webp",
    "image/jpeg": ".jpg",
}


class MatrixClient:
    """The few Matrix API calls needed to read an emote pack."""

    def __init__(self, user_id: str):
        self.user_id = user_id
        self.session = requests.Session()
        # homeservers may rate limit the many small downloads
        retry = Retry(total=8, backoff_factor=1, status_forcelist=[429, 502, 503, 504], raise_on_status=False)
        self.session.mount("https://", HTTPAdapter(max_retries=retry))
        self.homeserver = self._discover_homeserver()

    def _discover_homeserver(self) -> str:
        server_name = self.user_id.split(":", 1)[1]
        response = self.session.get(f"https://{server_name}/.well-known/matrix/client", timeout=30)
        if not response.ok:
            return f"https://{server_name}"

        return response.json()["m.homeserver"]["base_url"].rstrip("/")

    def _request(self, method: str, path: str, **options) -> requests.Response:
        response = self.session.request(
            method, f"{self.homeserver}/_matrix/client/{path}", timeout=300, **options
        )
        if not response.ok:
            sys.exit(f"Matrix request {path.split('?')[0]} failed: {response.status_code} {response.text}")

        return response

    def use_token(self, token: str) -> None:
        self.session.headers["Authorization"] = f"Bearer {token}"

    def login(self, password: str) -> None:
        response = self._request("POST", "v3/login", json={
            "type": "m.login.password",
            "identifier": {"type": "m.id.user", "user": self.user_id},
            "password": password,
            "initial_device_display_name": "emote-stickers",
        })
        self.use_token(response.json()["access_token"])

    def logout(self) -> None:
        self._request("POST", "v3/logout", json={})

    def list_bridged_packs(self) -> dict[str, dict]:
        """Map the name of each joined space to the content of its bridged emote pack."""
        packs = {}
        for room_id in self._request("GET", "v3/joined_rooms").json()["joined_rooms"]:
            pack = self._get_state(room_id, f"{PACK_EVENT_TYPE}/{BRIDGE_PACK_KEY}")
            if not pack or not pack.get("images"):
                continue

            name = (self._get_state(room_id, "m.room.name") or {}).get("name", room_id)
            packs[name] = pack

        return packs

    def _get_state(self, room_id: str, state: str) -> dict | None:
        room = requests.utils.quote(room_id, safe="")
        url = f"{self.homeserver}/_matrix/client/v3/rooms/{room}/state/{state}"
        response = self.session.get(url, timeout=30)
        if response.status_code == 404:
            return None

        response.raise_for_status()
        return response.json()

    def download(self, mxc_url: str) -> tuple[bytes, str]:
        """Return the file's bytes and its file extension."""
        media_path = mxc_url.removeprefix("mxc://")
        response = self._request("GET", f"v1/media/download/{media_path}")
        content_type = response.headers.get("Content-Type", "").split(";")[0]
        if content_type not in EXTENSIONS:
            sys.exit(f"{mxc_url} has an unsupported type: {content_type}")

        return response.content, EXTENSIONS[content_type]


def find_pack(packs: dict[str, dict], server: str) -> tuple[str, dict]:
    matches = [name for name in packs if server.lower() in name.lower()]
    if len(matches) != 1:
        available = "\n".join(f"  {name}" for name in packs) or "  (none)"
        sys.exit(f"{len(matches)} spaces match '{server}'. Spaces with bridged emotes:\n{available}")

    return matches[0], packs[matches[0]]


def download_emotes(client: MatrixClient, images: dict[str, dict], folder: Path) -> None:
    """Save the emotes under names that sort alphabetically by shortcode."""
    for index, shortcode in enumerate(sorted(images, key=str.lower)):
        data, extension = client.download(images[shortcode]["url"])
        safe_name = re.sub(r"[^\w-]", "_", shortcode)
        Path(folder, f"{index:04}_{safe_name}{extension}").write_bytes(data)


def convert_emotes(downloads: Path, converted: Path, size: int) -> None:
    """Convert emotes to WhatsApp's format, padded so they appear at ``size`` in the chat."""
    padding = round(100 * (1 - size / WHATSAPP_STICKER_SIZE))
    subprocess.run([
        sys.executable, "-m", "sticker_convert",
        "--no-confirm",
        "--input-dir", str(downloads),
        "--output-dir", str(converted),
        "--preset", "whatsapp",
        "--padding-percent", str(padding),
        # keep static emotes static, they get their own packs
        "--no-fake-vid",
    ], check=True)


def is_animated(sticker: Path) -> bool:
    with Image.open(sticker) as image:
        return getattr(image, "n_frames", 1) > 1


def split_into_packs(stickers: list[Path]) -> list[list[Path]]:
    """Split stickers evenly, so the last pack does not fall below WhatsApp's minimum size."""
    pack_count = math.ceil(len(stickers) / MAX_PACK_SIZE)
    if pack_count == 0:
        return []

    boundaries = [index * len(stickers) // pack_count for index in range(pack_count + 1)]
    return [stickers[start:end] for start, end in zip(boundaries, boundaries[1:])]


def create_icon(sticker: Path) -> bytes:
    """Create the pack icon, with the sticker's padding cropped away."""
    with Image.open(sticker) as image:
        frame = image.convert("RGBA")

    emote = frame.crop(frame.getchannel("A").getbbox())
    emote.thumbnail((ICON_SIZE, ICON_SIZE))
    icon = Image.new("RGBA", (ICON_SIZE, ICON_SIZE))
    icon.paste(emote, ((ICON_SIZE - emote.width) // 2, (ICON_SIZE - emote.height) // 2))

    buffer = BytesIO()
    icon.save(buffer, "PNG")
    return buffer.getvalue()


def write_pack(stickers: list[Path], title: str, output: Path) -> None:
    with zipfile.ZipFile(output, "w") as archive:
        archive.writestr("title.txt", title)
        archive.writestr("author.txt", "emote-stickers")
        archive.writestr("cover.png", create_icon(stickers[0]))
        for sticker in stickers:
            archive.write(sticker, sticker.name)


def write_packs(stickers: list[Path], name: str, output: Path) -> None:
    """Write static and animated stickers to separate packs, as WhatsApp requires."""
    output.mkdir(parents=True, exist_ok=True)
    file_name = re.sub(r"[^\w-]+", "-", name).strip("-")

    groups = {"static": [], "animated": []}
    for sticker in stickers:
        groups["animated" if is_animated(sticker) else "static"].append(sticker)

    for kind, group in groups.items():
        for number, pack in enumerate(split_into_packs(group), start=1):
            path = output / f"{file_name}-{kind}-{number}.wastickers"
            write_pack(pack, f"{name} {kind} {number}", path)
            print(f"Wrote {path} with {len(pack)} stickers")
            if len(pack) < MIN_PACK_SIZE:
                print(f"  WhatsApp needs at least {MIN_PACK_SIZE}: add more to this pack in Sticker Maker")


def parse_arguments() -> argparse.Namespace:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("user", help="your Matrix ID, e.g. @name:example.org")
    parser.add_argument("server", help="part of the Discord server's name, as shown in Matrix")
    parser.add_argument("--size", type=int, default=64, help="approximate emote size in the chat (default: 64)")
    parser.add_argument("--limit", type=int, help="convert only the first N emotes, to try out a size")
    parser.add_argument("--output", type=Path, default=Path("stickers"), help="output folder (default: stickers)")
    arguments = parser.parse_args()

    if not re.fullmatch(r"@[^:]+:.+", arguments.user):
        parser.error("user must look like @name:example.org")
    if not 1 <= arguments.size <= WHATSAPP_STICKER_SIZE:
        parser.error(f"--size must be between 1 and {WHATSAPP_STICKER_SIZE}")
    if arguments.limit is not None and arguments.limit < 1:
        parser.error("--limit must be at least 1")

    return arguments


def export(client: MatrixClient, arguments: argparse.Namespace) -> None:
    name, pack = find_pack(client.list_bridged_packs(), arguments.server)
    images = dict(list(pack["images"].items())[:arguments.limit])

    with tempfile.TemporaryDirectory() as temporary:
        downloads = Path(temporary, "downloads")
        converted = Path(temporary, "converted")
        downloads.mkdir()
        converted.mkdir()

        print(f"Downloading {len(images)} emotes from {name}", flush=True)
        download_emotes(client, images, downloads)
        convert_emotes(downloads, converted, arguments.size)

        stickers = sorted(converted.glob("*.webp"))
        write_packs(stickers, name, arguments.output)

    if len(stickers) < len(images):
        sys.exit(f"Only {len(stickers)} of {len(images)} emotes were converted, see the output above")


def main() -> None:
    arguments = parse_arguments()
    client = MatrixClient(arguments.user)

    token = os.environ.get("MATRIX_TOKEN")
    if token:
        client.use_token(token)
        export(client, arguments)
        return

    client.login(getpass.getpass(f"Password for {arguments.user}: "))
    try:
        export(client, arguments)
    finally:
        client.logout()


if __name__ == "__main__":
    main()
