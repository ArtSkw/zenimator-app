# ZENimator

![ZENimator with the Zenek mascot mid-jump on the canvas, layers on the left, sliders for jump height and scale on the right](.github/preview.jpg)

ZENimator turns your SVG into a Lottie animation. Describe how it should move; an agent animates it,
checks its own frames and fixes what looks off.

**Live:** https://artskw.github.io/zenimator-app/
(to generate, you need an access token or the engine on your own computer)

## Highlights

- It animates your drawing as it is, never a redrawn copy.
- You watch it work: the agent's notes and test frames appear as it goes.
- Changes are a conversation: "wider bag sway, blink twice per loop".
- Sliders match the scene: speed, movement, scale and whatever else that animation needs.
- Text stays editable, and a speech bubble grows to fit a translation.
- Exports to Lottie, dotLottie, HTML, MP4, WebM and GIF, with ready packs for web and mobile.

A generation takes a few minutes, because the agent checks its work before showing it to you.

## Run it

You need Node.js 20+ and [Claude Code](https://claude.com/claude-code), logged in. No API key.

```sh
git clone https://github.com/ArtSkw/zenimator-app.git
cd zenimator-app
npm run install:all
npm run doctor       # checks your setup
npm run agent        # terminal 1: the engine
npm run app          # terminal 2: the interface
```

Then open http://localhost:5173/zenimator-app/.

## Licence

© 2026 ZEN.COM. The source is here for the ZEN.COM team to try and improve; it is not open source.
See [LICENSE](LICENSE).
