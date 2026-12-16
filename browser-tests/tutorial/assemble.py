#!/usr/bin/env python3
"""Turn what record.js saw into a tutorial film.

    python assemble.py              # out/start/tape.json  -> out/rspixel-tutorial-uz.mp4
    python assemble.py editor       # out/editor/tape.json -> out/rspixel-editor-uz.mp4
    python assemble.py path/to/tape.json [film.mp4] [voice/]

The tape says which film it is and what the file is called; `TUT_OUT` moves
`out/` for this script exactly as it does for record.js.

Three jobs:

  TIME. Frames arrive whenever the screen changed, each with the moment it
  arrived. They are laid on a 30 fps grid by holding each until the next —
  here, frame by frame, not by ffmpeg (see "frames onto the grid"). The
  stretches record.js marked are squeezed by their factor, and everything
  after them, the narration included, moves up by what was saved. There are
  three kinds, and they are not the same kind of liberty. A HURRIED stretch is
  real waiting (an upload, a render) shown faster than it happened. A SLOW
  stretch was recorded in slow motion precisely so that squeezing it gives
  life-speed motion with more frames in it (record.js, Tape.slowly) — the
  viewer sees nothing they would not see on a phone. A CUT is not shown at
  all: the film goes from the picture before it to the picture after. Every
  one of them is printed below with where it falls and how long it really
  took, so that what was left out is on the record.
  The voice is never squeezed, only the picture under it, and record.js keeps
  its cues on this same clock (Tape.film) so they still land.

  PICTURE. The phone screen (430 x 932) is set on a 1080 x 1920 canvas — the
  shape Telegram, Instagram and YouTube all play full-screen on a phone — under
  a frame that carries the name and the address the whole way through.

  SOUND. Each narration clip starts at the moment its scene asked for it.
"""
import itertools
import json
import os
import pathlib
import subprocess
import sys

HERE = pathlib.Path(__file__).resolve().parent
OUT = pathlib.Path(os.environ.get("TUT_OUT") or HERE / "out")
which = sys.argv[1] if len(sys.argv) > 1 else "start"
# Resolved, because the frames are named relative to the tape and this may be
# started from anywhere.
tape_path = (pathlib.Path(which) if which.endswith(".json") else OUT / which / "tape.json").resolve()
if not tape_path.exists():
    sys.exit(f"no tape at {tape_path} — record it first: node record.js {which if not which.endswith('.json') else ''}")
tape_dir = tape_path.parent
tape = json.loads(tape_path.read_text())
out_path = (pathlib.Path(sys.argv[2]) if len(sys.argv) > 2 else OUT / tape["output"]).resolve()
VOICE = (pathlib.Path(sys.argv[3]) if len(sys.argv) > 3 else HERE / "voice").resolve()
# narration.json says which clip is which line; the tape only says when.
narr = {l["id"]: l for l in json.loads((HERE / "narration.json").read_text(encoding="utf-8"))["lines"]}
missing = [narr[c["id"]]["file"] for c in tape["audio"] if not (VOICE / narr[c["id"]]["file"]).exists()]
if missing:
    sys.exit(f"no narration clips for {missing} in {VOICE} — see README.md, 'The voice'")
if not (HERE / "frame.png").exists():
    sys.exit("no frame.png — run `node make_frame.js` first")
FRAME = HERE / "frame.png"

FPS = 30
W, H = 1080, 1920
# Where the phone screen sits on the canvas. Must agree with make_frame.js,
# which cuts the hole these numbers describe.
SCR_W, SCR_H, SCR_X, SCR_Y = 812, 1760, 134, 118

t0, end = tape["t0"], tape["end"]
fast = sorted(tape["fast"], key=lambda f: f["a"])


def film_time(t: float) -> float:
    """Real milliseconds -> seconds on the finished film."""
    saved = 0.0
    for f in fast:
        if t <= f["a"]:
            break
        span = min(t, f["b"]) - f["a"]
        # A cut takes no time at all; the others take their share.
        saved += span if f.get("kind") == "cut" else span - span / f["factor"]
    return max(0.0, (t - t0 - saved) / 1000.0)


# ---- frames onto the grid ----
frames = [f for f in tape["frames"]]
# The last frame painted before the clapperboard is what is on screen at 0.
before = [f for f in frames if f["t"] <= t0]
after = [f for f in frames if f["t"] > t0]
seq = ([dict(before[-1], t=t0)] if before else []) + after
total = film_time(end)
# Which captured frame is on screen in each thirtieth of a second: the last
# one to have arrived by then. Decided here and handed to ffmpeg one picture
# per output frame, because the obvious way — a concat list of files with
# durations — reads stills on a 25 fps clock whatever the durations say. The
# film came out with every sixth frame a repeat of the fifth: 25 pictures a
# second inside a 30 fps file, and a stutter five times a second through every
# scroll, which measured as "25.5 new pictures a second" in scenes that had
# been captured at sixty.
times = [film_time(f["t"]) for f in seq]
grid, j = [], 0
for n in range(round(total * FPS)):
    while j + 1 < len(seq) and times[j + 1] <= n / FPS:
        j += 1
    grid.append(j)

# ---- the command ----
cmd = ["ffmpeg", "-hide_banner", "-loglevel", "error", "-y",
       "-f", "image2pipe", "-framerate", str(FPS), "-c:v", "mjpeg", "-i", "pipe:0",
       "-loop", "1", "-framerate", str(FPS), "-i", str(FRAME)]
for clip in tape["audio"]:
    cmd += ["-i", str(VOICE / narr[clip["id"]]["file"])]

fc = [
    f"color=c=0xf3f1ec:s={W}x{H}:r={FPS}[bg]",
    f"[0:v]fps={FPS},scale={SCR_W}:{SCR_H}:flags=lanczos,setsar=1[scr]",
    f"[bg][scr]overlay={SCR_X}:{SCR_Y}:shortest=1[under]",
    "[under][1:v]overlay=0:0:shortest=1,format=yuv420p[v]",
]
mix = []
for i, clip in enumerate(tape["audio"]):
    ms = round(film_time(clip["t"]) * 1000)
    fc.append(f"[{i + 2}:a]aresample=48000,adelay={ms}:all=1[a{i}]")
    mix.append(f"[a{i}]")
# normalize=0: amix otherwise divides every clip by the number of inputs, and
# a narrator at a tenth of his volume is a silent film with extra steps.
#
# pan, not aformat, to make it stereo: ffmpeg's default mono-to-stereo keeps
# the POWER constant, which puts the voice 3 dB down in each ear — the first
# cut measured -18 LUFS, quiet beside everything else in a phone's feed. This
# copies the voice to both sides at full level (about -15 LUFS), and the
# limiter holds the peaks a decibel under full scale so the AAC encoder has
# room for the overshoot it always adds.
fc.append(f"{''.join(mix)}amix=inputs={len(mix)}:normalize=0:dropout_transition=0,"
          f"pan=stereo|c0=c0|c1=c0,alimiter=limit=0.891:level=false:attack=3:release=60,"
          f"apad,atrim=0:{total:.3f}[a]")

cmd += ["-filter_complex", ";".join(fc), "-map", "[v]", "-map", "[a]",
        "-t", f"{total:.3f}", "-r", str(FPS),
        "-c:v", "libx264", "-preset", "slow", "-crf", "19", "-pix_fmt", "yuv420p",
        "-color_primaries", "bt709", "-color_trc", "bt709", "-colorspace", "bt709",
        "-c:a", "aac", "-b:a", "160k", "-ar", "48000",
        "-movflags", "+faststart", str(out_path)]
ffmpeg = subprocess.Popen(cmd, stdin=subprocess.PIPE)
held, picture = None, b""
for j in grid:
    if j != held:
        held, picture = j, (tape_dir / seq[j]["file"]).read_bytes()
    ffmpeg.stdin.write(picture)
ffmpeg.stdin.close()
if ffmpeg.wait():
    sys.exit(f"ffmpeg failed ({ffmpeg.returncode})")

print(f"{out_path}  {total:.1f}s  {out_path.stat().st_size / 1e6:.1f} MB")
print("narration starts at:", ", ".join(f"{c['id']} {film_time(c['t']):.2f}s" for c in tape["audio"]))
for f in fast:
    took = (f["b"] - f["a"]) / 1000
    if f.get("kind") == "cut":
        print(f"  {film_time(f['a']):6.2f}s            a cut: {took:.1f}s that happened and is not shown")
        continue
    what = ("recorded slow, shown at life speed" if f.get("kind") == "slow"
            else "real waiting, shown faster than it happened")
    print(f"  {film_time(f['a']):6.2f}s – {film_time(f['b']):6.2f}s  x{f['factor']:g}  {what} ({took:.1f}s)")

# ---- the audit: is the motion smooth? ----
# Frames exist only where the screen changed, so frames close together are
# something moving, and how many of them fall in a second of film is how
# smooth it looks. This is what showed the start screens running at 13 a
# second, which no amount of looking at stills would have.
#
# "Close together" is an eighth of a second. Slower than that is not counted
# as motion at all — the address being typed is ten frames in a second and a
# half, and that is typing, not stutter — so this cannot see a movement that
# has fallen below 8 a second. It has never had to.
#
# Counted on the grid above, so it is the film's own frames being counted: of
# the output frames in each movement, how many show a picture the one before
# did not.
#
# A cut ends a movement whatever the clock says: the last frame before it and
# the first after are no time apart on the film, and are not the same motion.
starts_at = sorted((film_time(c["t"]), c["id"]) for c in tape["audio"])
cuts = [f["a"] for f in fast if f.get("kind") == "cut"]
runs, first = [], 0
for i in range(1, len(times) + 1):
    if (i == len(times) or times[i] - times[i - 1] > 0.125
            or any(seq[i - 1]["t"] <= c < seq[i]["t"] for c in cuts)):
        a, b = times[first], times[i - 1]
        if i - first >= 6 and b - a >= 0.3:
            slots = grid[int(a * FPS) + 1:int(b * FPS) + 1]
            fresh = sum(1 for x, y in itertools.pairwise(slots) if x != y)
            runs.append((a, b, FPS * fresh / max(1, len(slots) - 1)))
        first = i
choppy = [r for r in runs if r[2] < 20]
print(f"\nmotion: {len(runs)} runs, slowest {min(r[2] for r in runs):.0f} new pictures a second"
      + ("" if choppy else " — nothing under 20"))
for a, b, fps in choppy:
    scene = next((i for t, i in reversed(starts_at) if t <= a), "—")
    print(f"  CHOPPY {a:6.2f}s – {b:6.2f}s  {scene}  {fps:4.1f} fps")

# ---- the audit: did each tap land where the voice puts it? ----
# The picture is paced by the voice, so this is checkable rather than a matter
# of opinion. Each tap that the narration calls for is meant to fall inside a
# stretch of its line — from the word that names the action to the word that
# ends the thought — as the recogniser timed them. The film's script says
# which stretch when it makes the tap (`within`, in films/*.js) and record.js
# writes that down beside the moment the finger pressed. A tap outside its
# window means the choreography and the audio have come apart, and the film
# says "press this" about a button that was pressed a second ago.
SLACK = 0.30   # a finger arrives a beat before or after a syllable; more than this is audible
starts = {c["id"]: film_time(c["t"]) for c in tape["audio"]}
print("\ntap                    at        into its line   should fall in     ")
late = 0
for m in tape["marks"]:
    if "within" not in m:
        continue
    what = m["label"].split(" ", 1)[-1]
    line, a, b = m["within"]
    into = film_time(m["t"]) - starts[line]
    lo, hi = narr[line]["words"][a] / 1000, narr[line]["words"][b] / 1000
    ok = lo - SLACK <= into <= hi + SLACK
    late += not ok
    print(f"{what:22} {film_time(m['t']):6.2f}s   {into:6.2f}s        {lo:5.2f}–{hi:5.2f}s  "
          f"({line}: {a} … {b})  {'ok' if ok else 'OUT OF STEP'}")
if late:
    sys.exit(f"{late} tap(s) out of step with the narration")
