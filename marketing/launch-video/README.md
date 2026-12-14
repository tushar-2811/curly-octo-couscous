# Ontenure launch video

A 30-second, captions-only launch video for Twitter/X: 1920x1080, 30 fps, H.264 (yuv420p,
`+faststart`). No voiceover and no music.

- `scenes.html`: the seven scenes as one HTML/CSS page. `window.setTime(t)` draws the frame at
  `t` seconds; nothing in it runs on its own timer, so every render is identical.
- `render.mjs`: starts headless Chrome, drives it over the DevTools protocol, screenshots every
  frame and pipes the PNGs into `ffmpeg`.
- `fonts/`: Inter and JetBrains Mono (the dashboard's fonts), with their OFL licenses.
- `out/ontenure-launch.mp4`: the video. `out/ontenure-launch-poster.png`: a 1280x720 poster
  (the end card at 28.5 s).

The screens are mockups in the dashboard's style (black, white and greys). All names are made
up: Mia, Raj, Nova, Vinay, `acme/web`, PF-1234.

## Re-render

Needs Node 22+ (for the global `WebSocket`), ffmpeg, and Chrome. The script uses Playwright's
`chrome-headless-shell` from `~/Library/Caches/ms-playwright` when it's there, and Google Chrome
otherwise. (On macOS, Google Chrome's new headless mode stopped answering screenshots partway
through a render; the headless shell renders all 900 frames in about 35 seconds.)

```bash
cd marketing/launch-video
node render.mjs
```

It writes both files in `out/` in under a minute. Other paths:
`CHROME=/path/to/chrome FFMPEG=/path/to/ffmpeg node render.mjs`.

Check a few stills before a full render (written to `out/frames/`):

```bash
node render.mjs --frames 0,7.8,13.2,25.5,29.9
```

You can also open `scenes.html?t=12` in a browser to see the frame at 12 seconds.

## Change the domain

For one render:

```bash
node render.mjs --domain example.com
```

To change it for good, edit `domain` in the `CONFIG` block at the bottom of `scenes.html`.

## Change captions or wording

Every caption has a key (`data-cap="..."` in `scenes.html`):

| Key                   | Scene           | Text                                                            |
| --------------------- | --------------- | --------------------------------------------------------------- |
| `hook`, `hookSub`     | 1 (0–4 s)       | AI employees that work inside your team. / Not another chatbot. |
| `chat`, `chatSub`     | 2 (4–8.5 s)     | Message an AI engineer in Google Chat.                          |
| `work`, `workSub`     | 3 (8.5–13.5 s)  | It writes the code and opens a pull request.                    |
| `change`, `changeSub` | 4 (13.5–17.5 s) | Want a change? Ask in Chat.                                     |
| `ask`, `askSub`       | 5 (17.5–22 s)   | Stuck? It asks the right colleague.                             |
| `tasks`, `tasksSub`   | 6 (22–26 s)     | See every ticket and the scorecard.                             |
| `endSub`, `cta`       | 7 (26–30 s)     | Private beta. / Join the beta waitlist                          |

Either edit the text in the HTML, or override it in `CONFIG.captions`, for example
`captions: { cta: 'Get early access' }`. Keep captions short: the headline is 66 px and has
room for about 45 characters on one line. Check with `--frames` after a change.

## Change timing

Each scene has `data-start` and `data-end` (seconds), and each element that animates in has
`data-in` (the second it starts to appear; it takes 0.45 s). Keep every caption on screen for
at least 2 seconds. If you lengthen the video, raise `CONFIG.duration` and the last scene's
timings, and `POSTER_T` in `render.mjs` if the end card moves.

## Twitter/X limits

The output is well within them: H.264 High profile, yuv420p, 30 fps, no audio track,
about 1.6 MB, 30 seconds (the limits are 512 MB and 2:20).
