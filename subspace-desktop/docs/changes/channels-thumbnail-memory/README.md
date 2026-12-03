# Channels thumbnail memory

## Intent

Keep the channel and thread composers responsive when a conversation contains
many large image attachments.

## Spec and delivery

The thumbnail cache scales attachment images to at most 512 pixels on the
long edge before handing them to the renderer. Its 64 entries hold at most
64 MiB of decoded thumbnail pixels. The attachment viewer still reads the
original file. The cache releases retired textures from every window's sprite
atlas when a card is replaced, evicted, or cleared. Unchanged images keep
their existing texture. Pending loads are cleared when their queue entry is
dropped or their matching session's request finishes.

## Tasks and evidence

- [x] Test thumbnail aspect ratio and size. Check that card replacement and
  cache clearing release their GPU textures, and that an unchanged card
  retains its texture.
- [x] Run all 1,101 Channels unit tests and the three image decoder tests.
- [x] Exercise both composers in the macOS capture app with 67 thread replies,
  including 32 images at 2048 × 2048. Send 60 keystrokes to each composer at
  one-second intervals, including spaces, and check the rendered draft after
  each one. The previous build missed the deadline at key 36. The fixed build
  rendered all 120 characters before their next scheduled key and peaked at
  about 300 MB of physical memory.

## Board checklist

| Area | Outcome |
| --- | --- |
| Identity, registration, layout and controls | The existing Channels board, attachment card and composer handle the smaller image at the same display size. |
| Caching and refresh | The transient cache caps image size and releases renderer resources on retirement. |
| Configuration, search, agent tools and contracts | The existing board settings, search and integration interfaces continue to apply. |
