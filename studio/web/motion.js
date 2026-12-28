// When each panel and line happens, and where the camera is. The preview and the saved video both use this.
(function (root) {
  "use strict";
  const FPS = 30;
  const LEAD = 0.5, GAP = 0.35, TAIL = 0.7, LEAST = 2; // seconds
  const PACE = 0.45; // of the screen crossed in a second. Faster than this is hard to look at.
  const STAGES = { wide: [1920, 1080], tall: [1080, 1920], square: [1080, 1080] };

  // "auto" looks at the panel's shape. Panels that nearly fit take turns moving in and out, and so do ones so wide
  // that a slide would show mostly empty art. A long strip is always read downwards.
  function choose(panel, [W, H], index) {
    if (panel.motion && panel.motion !== "auto") return panel.motion;
    const shape = panel.w / panel.h / (W / H);
    return shape > 1.35 && shape < 4 ? "across" : shape < 0.6 ? "down" : index % 2 ? "out" : "in";
  }

  const pan = ({ w, h }, [W, H], motion) => (motion === "across" ? Math.max(H / h, 1.12 * W / w) : Math.max(W / w, 1.12 * H / h));

  // Where the panel sits `progress` of the way through its shot: its top left corner and scale on the stage.
  function camera(panel, stage, motion, progress, rtl = true) {
    const [W, H] = stage, { w, h } = panel;
    const p = Math.min(1, Math.max(0, (progress - 0.06) / 0.88)), eased = p * p * (3 - 2 * p);
    if (motion === "across" || motion === "down") {
      const scale = pan(panel, stage, motion), spareX = W - w * scale, spareY = H - h * scale;
      return motion === "across" ? { x: spareX * (rtl ? 1 - eased : eased), y: spareY / 2, scale } : { x: spareX / 2, y: spareY * eased, scale };
    }
    const fit = Math.min(W / w, H / h), zoom = motion === "in" ? 1 + 0.14 * eased : motion === "out" ? 1.14 - 0.14 * eased : 1;
    const focus = panel.focus || { x: 0.5, y: 0.5 }; // stays where it is while the rest moves away from it
    return { x: (W - w * fit) / 2 + focus.x * w * fit * (1 - zoom), y: (H - h * fit) / 2 + focus.y * h * fit * (1 - zoom), scale: fit * zoom };
  }

  function travel(panel, stage, motion) {
    if (motion !== "across" && motion !== "down") return 0;
    const scale = pan(panel, stage, motion);
    return motion === "across" ? (panel.w * scale - stage[0]) / stage[0] : (panel.h * scale - stage[1]) / stage[1];
  }

  // `length(line)` is how long its voice lasts. Every shot is a whole number of frames, so sound can't creep away from picture.
  function plan(panels, stage, length) {
    const shots = [];
    let first = 0;
    panels.forEach((panel, index) => {
      const motion = choose(panel, stage, index), lines = [];
      let at = LEAD;
      for (const line of panel.lines) {
        const seconds = length(line);
        if (!seconds) continue;
        lines.push({ id: line.id, start: first / FPS + at, end: first / FPS + at + seconds });
        at += seconds + GAP;
      }
      const needed = lines.length ? at - GAP + TAIL : 0;
      const wanted = panel.seconds || Math.max(LEAST, needed, travel(panel, stage, motion) / PACE);
      const frames = Math.ceil(Math.max(wanted, needed) * FPS - 1e-6);
      shots.push({ id: panel.id, first, frames, motion, lines, stretched: Boolean(panel.seconds) && needed > panel.seconds });
      first += frames;
    });
    return { shots, frames: first, seconds: first / FPS };
  }

  // The shot on screen at a frame, how far through it is, and the line being said.
  function at(plan, frame) {
    const index = plan.shots.findIndex((s) => frame < s.first + s.frames);
    if (index < 0) return null;
    const shot = plan.shots[index], now = frame / FPS;
    return { index, shot, progress: shot.frames > 1 ? (frame - shot.first) / (shot.frames - 1) : 0, line: shot.lines.find((l) => now >= l.start - 0.1 && now < l.end + 0.2) || null };
  }

  const api = { FPS, STAGES, choose, camera, plan, at };
  if (typeof module !== "undefined") module.exports = api;
  else root.StudioMotion = api;
})(globalThis);
