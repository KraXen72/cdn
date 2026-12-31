# emote-stickers

A web page that turns the emotes of a Discord server into WhatsApp sticker packs. The server must be
bridged to Matrix with [Out Of Your Element](https://gitdab.com/cadence/out-of-your-element), and your
Matrix account must have joined its space. It runs entirely in the browser and needs Chrome or another
Chromium-based browser.

1. Open <https://kraxen72.github.io/cdn/tools/emote-stickers/> on your phone and sign in to Matrix.
2. Pick the server. To include emotes from your personal pack or from other rooms' packs, enter their
   names first. They get their own pack.
3. Save one pack, open the `.wastickers` file with
   [Sticker Maker](https://play.google.com/store/apps/details?id=com.marsvard.stickermakerforwhatsapp)
   and add it to WhatsApp.
4. Adjust the size if needed, then save the remaining packs.

Tap an emote to save it as a single image, for adding to a pack by hand.

Your password goes only to your homeserver. The page signs out once it has downloaded the emotes. If you
close it earlier, a session named "Emote stickers" stays in your account and you can remove it there.

WhatsApp needs at least 3 stickers in a pack. A pack with fewer emotes also gets larger versions of them.

## Sticker size

WhatsApp requires every sticker to be 512×512 pixels and draws them all at the same size. The page
makes emotes look small by surrounding them with transparent padding. The message still takes up the
height of a full sticker, and emotes also look small in WhatsApp's sticker picker.

The size setting assumes WhatsApp draws a sticker about 160 units wide, which is an estimate.

## Development

| Action | Command |
| --- | --- |
| Run | `python3 -m http.server` in this folder, then open <http://localhost:8000> |

- `matrix.js` signs in and reads the emote pack.
- `stickers.js` converts emotes and builds the `.wastickers` files.
- `webp.js` assembles animated WebP files, which browsers cannot encode themselves.
- `app.js` connects these to the page.
