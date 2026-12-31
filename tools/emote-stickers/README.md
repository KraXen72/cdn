# emote-stickers

Turns the emotes of a Discord server that is bridged to Matrix with
[Out Of Your Element](https://gitdab.com/cadence/out-of-your-element) into WhatsApp sticker packs.
Conversion is done by [sticker-convert](https://github.com/laggykiller/sticker-convert).

You need [uv](https://docs.astral.sh/uv/) on a computer, the
[Sticker Maker](https://play.google.com/store/apps/details?id=com.marsvard.stickermakerforwhatsapp)
app on your phone, and a Matrix account that has joined the server's space.

1. Try a few emotes first:

   ```sh
   uv run emote_stickers.py @you:example.org "server name" --limit 10
   ```

2. Send the `.wastickers` files from `stickers/` to your phone, open them with Sticker Maker and add
   them to WhatsApp.
3. If the size looks wrong, change it with `--size` (default 64). Then run again without `--limit`.

The script asks for your Matrix password, signs in as a temporary device and signs out when done.
If your account has no password (for example, it uses single sign-on), set an access token in the
`MATRIX_TOKEN` environment variable instead.

## Sticker size

WhatsApp requires every sticker to be 512×512 pixels and draws them all at the same size. The script
makes emotes look small by surrounding them with transparent padding. The message still takes up the
height of a full sticker, and emotes also look small in WhatsApp's sticker picker.

`--size` assumes WhatsApp draws a sticker about 160 units wide, which is an estimate.
