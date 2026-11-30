# Print Autopsy

[![Print Autopsy: a 20-second tour](docs/brag.gif)](docs/brag.mp4)

**[Watch the 20-second video with sound](docs/brag.mp4)**

Watches a Bambu Lab printer on your network, photographs every print layer by layer, and has an AI
explain what went wrong on the ones that fail or get cancelled.

The camera frames and G-code in the video are from a real print recorded by the app. The AI
breakdown shown is an example, labelled as such.

## Run it

    git clone https://github.com/csherm08/print-autopsy.git
    cd print-autopsy
    npm install
    npm start

Needs Node 23 or newer.

Then open http://127.0.0.1:4777 and fill in Settings: the printer's IP address, its access code,
and an Anthropic API key. It has to stay running while you print.

## What the printer needs

- **LAN Only Liveview turned on** (printer screen, Settings). This exposes the camera stream the
  app takes its per-layer stills from. Without it prints are listed but have no frames.
- Fallback: if a storage device is attached and timelapse is enabled for a print, the app pulls the
  printer's own timelapse over FTP when no live frames were captured. This path has not been
  exercised against a real printer yet.

You can also upload any timelapse video by hand from the dashboard.

## G-code

When a print is sent from Bambu Studio or OrcaSlicer on the same computer, the sliced G-code is
copied from the slicer's temporary files at print start (matched by layer count) and stored gzipped
with the print. A .gcode or .3mf can also be attached by hand on the print's page. The AI gets every
slicer setting, a one-line summary of every layer, the slicer's plate preview, and raw G-code around
the layer where the problem starts. Settings has three levels for how much raw G-code is sent.

## Options (environment variables)

- `PORT`, `HOST` - where the dashboard listens. It defaults to 127.0.0.1 because there is no login.
- `AUTOPSY_DATA_DIR` - where the database, settings and frames live (default `./data`).
- `AUTOPSY_STREAM_URL` - use another camera (any ffmpeg-readable URL) instead of the printer's.
- `ANTHROPIC_API_KEY` - used when no key is saved in Settings.

## Layout

- `src/printer.ts` - MQTT status watcher and per-layer frame capture
- `src/analyze.ts` - frame sampling, prompt and structured AI diagnosis
- `src/gcode.ts` - finding, parsing and excerpting the sliced G-code
- `src/pipeline.ts` - what happens when a print ends or a video is uploaded
- `src/ftp.ts` - timelapse fallback
- `src/server.ts` - HTTP API and static dashboard (`public/`)

## License

MIT
