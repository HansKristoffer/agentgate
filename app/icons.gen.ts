// Writes icons.blood from lucide's paths: bun app/icons.gen.ts <lucide-react folder> > app/icons.blood
// To add an icon, add its lucide name here and run it again.
const NAMES = [
  "Activity",
  "ArrowLeft",
  "ArrowRight",
  "ChartColumn",
  "Bot",
  "Boxes",
  "Check",
  "CircleCheck",
  "ChevronDown",
  "ChevronRight",
  "CircleHelp",
  "Copy",
  "Ellipsis",
  "ExternalLink",
  "Eye",
  "EyeOff",
  "Factory",
  "FileKey",
  "FileText",
  "FolderGit2",
  "FolderOpen",
  "GitBranch",
  "GitPullRequest",
  "Globe",
  "Inbox",
  "KeyRound",
  "Layers",
  "LayoutDashboard",
  "LoaderCircle",
  "Minus",
  "Monitor",
  "Network",
  "Pause",
  "Pencil",
  "Pin",
  "Play",
  "Plus",
  "RefreshCw",
  "Search",
  "Settings",
  "SlidersHorizontal",
  "Sparkles",
  "SquareTerminal",
  "Terminal",
  "TriangleAlert",
  "Users",
  "X",
];
const dir = process.argv[2]!;
const n = (x: number) => {
  const s = (Math.round(x * 1000) / 1000).toString();
  return s.includes(".") ? s : s + ".0";
};
const line = (a: number[]) => `0.0, ${a.map(n).join(", ")}`;
const arc = (a: number[]) => `1.0, ${a.map(n).join(", ")}`;
const cubic = (a: number[]) => `2.0, ${a.map(n).join(", ")}`;

/** An SVG arc as centre, radius and the two angles. Every lucide arc is circular. */
function arcOf(x0: number, y0: number, r: number, large: number, sweep: number, x1: number, y1: number) {
  const dx = (x0 - x1) / 2,
    dy = (y0 - y1) / 2,
    d2 = dx * dx + dy * dy;
  r = Math.max(r, Math.sqrt(d2));
  const k = Math.sqrt(Math.max(0, (r * r - d2) / d2)) * (large === sweep ? -1 : 1);
  const cx = k * dy + (x0 + x1) / 2,
    cy = -k * dx + (y0 + y1) / 2;
  const a0 = Math.atan2(y0 - cy, x0 - cx);
  let a1 = Math.atan2(y1 - cy, x1 - cx);
  if (sweep && a1 < a0) a1 += 2 * Math.PI;
  if (!sweep && a1 > a0) a1 -= 2 * Math.PI;
  return arc([cx, cy, r, a0, a1]);
}

function path(d: string): string[] {
  const out: string[] = [];
  const toks = d.match(/[a-zA-Z]|-?(?:\d*\.\d+|\d+)(?:e-?\d+)?/g)!;
  let i = 0,
    cmd = "",
    x = 0,
    y = 0,
    sx = 0,
    sy = 0,
    px = 0,
    py = 0;
  const num = () => Number(toks[i++]);
  // Arc flags may be written without a separator: "a4 4 0 014 4".
  const flag = () => {
    const t = toks[i]!;
    if (t.length > 1 && /^[01]/.test(t)) {
      toks[i] = t.slice(1);
      return Number(t[0]);
    }
    i++;
    return Number(t);
  };
  while (i < toks.length) {
    if (/[a-zA-Z]/.test(toks[i]!)) cmd = toks[i++]!;
    const rel = cmd === cmd.toLowerCase(),
      ox = rel ? x : 0,
      oy = rel ? y : 0;
    const to = (nx: number, ny: number) => {
      if (nx !== x || ny !== y) out.push(line([x, y, nx, ny]));
      x = nx;
      y = ny;
    };
    switch (cmd.toLowerCase()) {
      case "m":
        x = ox + num();
        y = oy + num();
        sx = x;
        sy = y;
        cmd = rel ? "l" : "L";
        break;
      case "l": {
        const a = ox + num(),
          b = oy + num();
        to(a, b);
        break;
      }
      case "h":
        to(ox + num(), y);
        break;
      case "v":
        to(x, oy + num());
        break;
      case "z":
        to(sx, sy);
        break;
      case "a": {
        const r = num();
        num();
        num();
        const l = flag(),
          s = flag(),
          a = ox + num(),
          b = oy + num();
        out.push(arcOf(x, y, r, l, s, a, b));
        x = a;
        y = b;
        break;
      }
      case "c": {
        const c = [ox + num(), oy + num(), ox + num(), oy + num(), ox + num(), oy + num()];
        out.push(cubic([x, y, ...c]));
        px = c[2]!;
        py = c[3]!;
        x = c[4]!;
        y = c[5]!;
        break;
      }
      case "s": {
        const c = [2 * x - px, 2 * y - py, ox + num(), oy + num(), ox + num(), oy + num()];
        out.push(cubic([x, y, ...c]));
        px = c[2]!;
        py = c[3]!;
        x = c[4]!;
        y = c[5]!;
        break;
      }
      default:
        throw new Error(`path command ${cmd} in ${d}`);
    }
  }
  return out;
}

type Node = [string, Record<string, string>];
function shape([tag, a]: Node): string[] {
  const f = (k: string) => Number(a[k] ?? 0);
  if (tag === "path") return path(a.d!);
  if (tag === "line") return [line([f("x1"), f("y1"), f("x2"), f("y2")])];
  if (tag === "circle") return [arc([f("cx"), f("cy"), f("r"), 0, 2 * Math.PI])];
  if (tag === "polyline" || tag === "polygon") {
    const p = a
        .points!.trim()
        .split(/[\s,]+/)
        .map(Number),
      out: string[] = [];
    for (let i = 2; i < p.length; i += 2) out.push(line([p[i - 2]!, p[i - 1]!, p[i]!, p[i + 1]!]));
    if (tag === "polygon") out.push(line([p[p.length - 2]!, p[p.length - 1]!, p[0]!, p[1]!]));
    return out;
  }
  if (tag === "rect") {
    const x = f("x"),
      y = f("y"),
      w = f("width"),
      h = f("height"),
      r = Number(a.rx ?? a.ry ?? 0);
    return path(
      `M${x + r} ${y}h${w - 2 * r}a${r} ${r} 0 0 1 ${r} ${r}v${h - 2 * r}a${r} ${r} 0 0 1 ${-r} ${r}h${-(w - 2 * r)}a${r} ${r} 0 0 1 ${-r} ${-r}v${-(h - 2 * r)}a${r} ${r} 0 0 1 ${r} ${-r}z`,
    );
  }
  throw new Error(`element ${tag}`);
}

const kebab = (s: string) =>
  s
    .replace(/([a-z])([A-Z])/g, "$1-$2")
    .replace(/([a-zA-Z])(\d)/g, "$1-$2")
    .toLowerCase();
const consts: string[] = [],
  arms: string[] = [];
for (const name of NAMES) {
  const src = await Bun.file(`${dir}/dist/esm/icons/${kebab(name)}.js`).text();
  const nodes = new Function(`return ${/createLucideIcon\("[^"]+", (\[[\s\S]*?\])\);/.exec(src)![1]}`)() as Node[];
  const ops = nodes.flatMap(shape),
    count = ops.join(", ").split(", ").length;
  const id = kebab(name).replaceAll("-", "_").toUpperCase();
  consts.push(`priv const ${id}: [f32; ${count}] = [${ops.join(", ")}]`);
  arms.push(`        .${name} => strokes(${id}, mut c, k, st)`);
}
console.log(`/// Lucide's icons (ISC license, lucide.dev) as strokes on its 24-point grid. Written by icons.gen.ts.
namespace look

@derive(Copy, Eq, Show)
pub enum Icon { ${NAMES.join(", ")} }

${consts.join("\n")}

/// Each stroke is a kind and its numbers: 0 a line, 1 an arc (centre, radius, angles), 2 a cubic curve.
fn strokes(ops: [f32], mut c: ui.canvas.Ctx, k: f32, st: ui.canvas.StrokeStyle) {
    let i: u64 = 0
    while i < ops.len() {
        if ops[i] == 0.0 {
            c.line(at(ops, i + 1, k), at(ops, i + 3, k), st)
            i += 5
        } else if ops[i] == 1.0 {
            c.arc(at(ops, i + 1, k), ops[i + 3] * k, ops[i + 4], ops[i + 5], st)
            i += 6
        } else {
            c.cubic_bezier(at(ops, i + 1, k), at(ops, i + 3, k), at(ops, i + 5, k), at(ops, i + 7, k), st)
            i += 9
        }
    }
}
fn at(ops: [f32], i: u64, k: f32) -> ui.canvas.Pt { ui.canvas.Pt { x: ops[i] * k, y: ops[i + 1] * k } }

/// Draws \`icon\` in a square of \`size\` points.
pub fn paint_icon(icon: Icon, size: f32, ink: ui.Color, mut c: ui.canvas.Ctx) {
    let k = size / 24.0
    let st = ui.canvas.StrokeStyle { width: 2.0 * k, ink, caps: ui.CAP_ROUND }
    match icon {
${arms.join("\n")}
    }
}`);
