import React from 'react';

/** Rounded rhombus centred on the origin (isometric plate / tile outline). */
const roundedDiamond = (a: number, b: number, k: number): string => {
  const len = Math.hypot(a, b);
  const ux = (a / len) * k;
  const uy = (b / len) * k;
  const f = (v: number) => +v.toFixed(2);
  return [
    `M ${f(ux)} ${f(-b + uy)}`,
    `L ${f(a - ux)} ${f(-uy)}`,
    `Q ${f(a)} 0 ${f(a - ux)} ${f(uy)}`,
    `L ${f(ux)} ${f(b - uy)}`,
    `Q 0 ${f(b)} ${f(-ux)} ${f(b - uy)}`,
    `L ${f(-a + ux)} ${f(uy)}`,
    `Q ${f(-a)} 0 ${f(-a + ux)} ${f(-uy)}`,
    `L ${f(-ux)} ${f(-b + uy)}`,
    `Q 0 ${f(-b)} ${f(ux)} ${f(-b + uy)}`,
    'Z',
  ].join(' ');
};

/** Isometric cube: wireframe or solid; footprint centre at the origin. */
const IsoCube: React.FC<{ w: number; h: number; solid?: boolean }> = ({ w, h, solid }) => {
  const d = w * 0.5;
  const top = `M0 ${-d} L${w} 0 L0 ${d} L${-w} 0 Z`;
  const left = `M${-w} 0 L0 ${d} L0 ${d + h} L${-w} ${h} Z`;
  const right = `M0 ${d} L${w} 0 L${w} ${h} L0 ${d + h} Z`;
  if (solid) {
    return <path className="login-art-cube-solid" d={`${top} ${left} ${right}`} />;
  }
  return (
    <g>
      <path className="login-art-box" d={top} />
      <path className="login-art-box-side" d={left} />
      <path className="login-art-box" d={right} />
    </g>
  );
};

/** Tall isometric column (the 3D bars in the lower-right group). */
const IsoColumn: React.FC<{ w: number; h: number }> = ({ w, h }) => {
  const d = w * 0.55;
  return (
    <g>
      <path className="login-art-bar" d={`M0 ${-d} L${w} 0 L0 ${d} L${-w} 0 Z`} />
      <path className="login-art-bar" d={`M${-w} 0 L0 ${d} L0 ${d + h} L${-w} ${h} Z`} />
      <path className="login-art-bar" d={`M0 ${d} L${w} 0 L${w} ${h} L0 ${d + h} Z`} />
    </g>
  );
};

/** Box block with an optional tape band and hanging flap (top of the stack). */
const IsoBoxBlock: React.FC<{ w: number; d: number; h: number; tape?: boolean }> = ({ w, d, h, tape }) => (
  <g>
    <path className="login-art-box" d={`M0 ${-d} L${w} 0 L0 ${d} L${-w} 0 Z`} />
    <path className="login-art-box-side" d={`M${-w} 0 L0 ${d} L0 ${d + h} L${-w} ${h} Z`} />
    <path className="login-art-box" d={`M0 ${d} L${w} 0 L${w} ${h} L0 ${d + h} Z`} />
    {tape && (
      <g>
        <path className="login-art-line" d={`M${-w * 0.2} ${-d * 0.75} L${w * 0.76} ${d * 0.2}`} />
        <path className="login-art-line" d={`M${-w * 0.47} ${-d * 0.5} L${w * 0.5} ${d * 0.48}`} />
        <path
          className="login-art-box"
          d={`M${w * 0.23} ${d * 0.77} L${w * 0.45} ${d * 0.55} L${w * 0.45} ${d * 0.55 + 22} L${w * 0.23} ${d * 0.77 + 22} Z`}
        />
      </g>
    )}
  </g>
);

/** Rounded isometric tile with a coin glyph (the "$" counters). */
const IsoTile: React.FC<{ a: number; b: number; t: number; italic?: boolean }> = ({ a, b, t, italic }) => {
  const d = roundedDiamond(a, b, b * 0.5);
  return (
    <g>
      <path className="login-art-box-side" d={d} transform={`translate(0 ${t})`} />
      <path className="login-art-box" d={d} />
      <text
        className="login-art-glyph"
        x="0"
        y="1"
        textAnchor="middle"
        dominantBaseline="central"
        fontSize={b * 1.2}
        fontWeight={700}
        fontStyle={italic ? 'italic' : undefined}
        fontFamily="Arial, Helvetica, sans-serif"
      >
        $
      </text>
    </g>
  );
};

/* Isometric floor grid: a rhombus split into 12 cells each way. */
const GRID = { cx: 1013, cy: 438, a: 375, b: 210 };
const GRID_N = 12;
const gridLines: string[] = (() => {
  const { cx, cy, a, b } = GRID;
  const f = (v: number) => +v.toFixed(1);
  const out: string[] = [];
  for (let i = 0; i <= GRID_N; i++) {
    const t = i / GRID_N;
    out.push(`M${f(cx - a * t)} ${f(cy - b + b * t)} L${f(cx + a * (1 - t))} ${f(cy + b * t)}`);
    out.push(`M${f(cx + a * t)} ${f(cy - b + b * t)} L${f(cx - a * (1 - t))} ${f(cy + b * t)}`);
  }
  return out;
})();

/* Inner tray lines of the flat slab (lower left). */
const SLAB = { a: 58, b: 30 };
const slabLines: string[] = (() => {
  const { a, b } = SLAB;
  const f = (v: number) => +v.toFixed(1);
  const out: string[] = [];
  for (let i = 1; i <= 4; i++) {
    const t = i / 5;
    out.push(`M${f(-a * t)} ${f(-b + b * t)} L${f(a * (1 - t))} ${f(b * t)}`);
    out.push(`M${f(a * t)} ${f(-b + b * t)} L${f(-a * (1 - t))} ${f(b * t)}`);
  }
  return out;
})();

/* Main line chart points. */
const CHART_POINTS: [number, number][] = [
  [996, 192],
  [1030, 148],
  [1054, 156],
  [1077, 113],
  [1105, 125],
  [1133, 79],
  [1172, 98],
  [1207, 47],
];
const CHART_LINE = CHART_POINTS.map(([x, y], i) => `${i === 0 ? 'M' : 'L'}${x} ${y}`).join(' ');
const CHART_AREA = `M1030 148 L1054 156 L1077 113 L1105 125 L1133 79 L1172 98 L1207 47 L1207 186 L1030 186 Z`;
const CHART_DOT_FADE = [0.5, 0.62, 0.76, 0.84, 0.92, 0.96];

/**
 * Sign-in page backdrop only. A thin isometric line drawing in the style of
 * the login banner: box stack, line and bar charts, server box, coin tiles,
 * building columns, network cluster and a central grid floor. Every colour
 * comes from CSS variables set on `.login-shell` (see index.css), so the same
 * drawing works in light and dark mode.
 */
export const LoginBackdrop: React.FC = () => (
  <div className="login-art pointer-events-none absolute inset-0 overflow-hidden" aria-hidden="true">
    <svg className="h-full w-full" viewBox="0 0 1480 672" preserveAspectRatio="xMaxYMid slice" fill="none">
      <defs>
        <linearGradient id="login-chart-fade" gradientUnits="userSpaceOnUse" x1="996" y1="192" x2="1207" y2="47">
          <stop offset="0%" className="login-art-chart-stop-0" />
          <stop offset="100%" className="login-art-chart-stop-1" />
        </linearGradient>
        <linearGradient id="login-chart-area" gradientUnits="userSpaceOnUse" x1="0" y1="45" x2="0" y2="186">
          <stop offset="0%" className="login-art-area-stop-0" />
          <stop offset="55%" className="login-art-area-stop-1" />
          <stop offset="100%" className="login-art-area-stop-2" />
        </linearGradient>
        <linearGradient id="login-area-fade-x" gradientUnits="userSpaceOnUse" x1="1040" y1="0" x2="1138" y2="0">
          <stop offset="0%" stopColor="#ffffff" stopOpacity="0" />
          <stop offset="100%" stopColor="#ffffff" stopOpacity="1" />
        </linearGradient>
        <mask id="login-area-mask">
          <rect x="1000" y="20" width="260" height="190" fill="url(#login-area-fade-x)" />
        </mask>
        <clipPath id="login-slab-clip">
          <path d={roundedDiamond(SLAB.a, SLAB.b, 12)} />
        </clipPath>
      </defs>

      {/* Isometric floor grid */}
      <g className="login-art-grid">
        {gridLines.map((d, i) => (
          <path key={i} className="login-art-grid-line" d={d} />
        ))}
      </g>

      {/* Dashed and solid connectors */}
      <path className="login-art-dash" d="M791 131 L856 108" />
      <path className="login-art-dash" d="M898 108 L1000 172" />
      <path className="login-art-dash" d="M795 245 L860 281" />
      <path className="login-art-dash" d="M1092 292 L1150 268" />
      <path className="login-art-dash" d="M1336 160 L1336 190" />
      <path className="login-art-dash" d="M1364 204 L1392 189" />
      <path className="login-art-dash" d="M818 597 L857 624 L895 601 L928 589" />
      <path className="login-art-dash" d="M1199 575 L1247 598 L1325 566" />
      <path className="login-art-line" d="M668 268 L704 248" />
      <path className="login-art-line" d="M655 305 L790 373" />
      <path className="login-art-line" d="M1305 224 L1040 380" />
      <path className="login-art-line" d="M636 498 L594 471" />
      <path className="login-art-line" d="M636 498 L588 527" />
      <path className="login-art-line" d="M636 498 L693 534" />
      <path className="login-art-line" d="M657 482 L688 463" />

      {/* Box stack on a rounded platform (upper left) */}
      <g transform="translate(739 222)">
        <path className="login-art-plate" d={roundedDiamond(75, 42, 16)} />
      </g>
      <g transform="translate(738 192)">
        <IsoBoxBlock w={53} d={26.5} h={32} />
      </g>
      <g transform="translate(738 160)">
        <IsoBoxBlock w={53} d={26.5} h={32} />
      </g>
      <g transform="translate(738 128)">
        <IsoBoxBlock w={53} d={26.5} h={32} tape />
      </g>

      {/* Left "$" tile */}
      <g transform="translate(640 281)">
        <IsoTile a={29} b={15} t={7} />
      </g>

      {/* Wireframe cube above the stack */}
      <g transform="translate(877 104)">
        <IsoCube w={21} h={22} />
      </g>

      {/* Rising trend chart panel with arrow, standing on the floor grid (right of the form).
          The matrix leans the base line along the grid edge (slope 0.56); bars stay vertical. */}
      <g transform="matrix(1 0.56 0 1 1344 340)">
        <path className="login-art-line" d="M0 -78 L0 0 L96 0" />
        <path className="login-art-bar" d="M10 0 L22 0 L22 -14 L10 -14 Z" />
        <path className="login-art-bar" d="M30 0 L42 0 L42 -32 L30 -32 Z" />
        <path className="login-art-bar" d="M50 0 L62 0 L62 -48 L50 -48 Z" />
        <path className="login-art-bar" d="M70 0 L86 0 L86 -72 L70 -72 Z" />
        <path className="login-art-line" d="M7 -15 L37 -54.7 L51 -58 L84 -119" />
        <path className="login-art-line" d="M84 -119 L80.7 -105.2 M84 -119 L72.9 -106.3" />
      </g>

      {/* Main line chart with leading glow and a trailing shadow */}
      <path
        className="login-art-chart-area"
        d={CHART_AREA}
        fill="url(#login-chart-area)"
        mask="url(#login-area-mask)"
      />
      <path className="login-art-chart-line" d={CHART_LINE} />
      {CHART_POINTS.slice(1, -1).map(([x, y], i) => (
        <circle key={i} className="login-art-dot" cx={x} cy={y} r={5.2} opacity={CHART_DOT_FADE[i]} />
      ))}
      <circle className="login-art-halo" cx="1207" cy="47" r="13" />
      <circle className="login-art-dot" cx="1207" cy="47" r="6.5" />

      {/* Server box on a rounded platform (center right) */}
      <g transform="translate(1194 246)">
        <path className="login-art-plate" d={roundedDiamond(64, 37, 14)} />
      </g>
      <g transform="translate(1190 220)">
        <IsoBoxBlock w={40} d={20} h={14} />
      </g>
      <path className="login-art-line" d="M1202 240 L1217 232.5" opacity="0.85" strokeWidth={3} />
      <g transform="translate(1190 198)">
        <IsoBoxBlock w={46} d={23} h={24} />
      </g>

      {/* Coin tile with cube, ring node and side cube (upper right) */}
      <g transform="translate(1336 142)">
        <IsoCube w={16} h={16} />
      </g>
      <g transform="translate(1332 208)">
        <IsoTile a={30} b={15} t={7} italic />
      </g>
      <circle className="login-art-dot-ring" cx="1402" cy="187" r="9" />
      <g transform="translate(1379 235)">
        <IsoCube w={17} h={18} />
      </g>

      {/* Flat grid slab (lower left) */}
      <g transform="translate(760 566)">
        <path className="login-art-box-side" d={roundedDiamond(80, 42, 16)} transform="translate(0 8)" />
        <path className="login-art-box" d={roundedDiamond(80, 42, 16)} />
        <path className="login-art-window" d={roundedDiamond(SLAB.a, SLAB.b, 12)} />
        <g clipPath="url(#login-slab-clip)">
          {slabLines.map((d, i) => (
            <path key={i} className="login-art-window" d={d} />
          ))}
        </g>
      </g>

      {/* Network cluster (lower left): cube, "$" tile and ring nodes */}
      <g transform="translate(636 498)">
        <IsoCube w={23} h={22} />
      </g>
      <g transform="translate(715 453)">
        <IsoTile a={29} b={15} t={7} />
      </g>
      <circle className="login-art-dot-ring" cx="588" cy="466" r="8" />
      <circle className="login-art-dot-ring" cx="582" cy="532" r="8" />
      <circle className="login-art-dot-ring" cx="700" cy="538" r="8" />

      {/* Glow dots on the bottom dashed path */}
      <circle className="login-art-halo" cx="928" cy="589" r="10" />
      <circle className="login-art-dot" cx="928" cy="589" r="4" />
      <circle className="login-art-halo" cx="1199" cy="575" r="10" />
      <circle className="login-art-dot" cx="1199" cy="575" r="4" />

      {/* Isometric building columns (lower right) */}
      <g transform="translate(1319 543)">
        <IsoColumn w={11} h={36} />
      </g>
      <g transform="translate(1342 512)">
        <IsoColumn w={11} h={48} />
      </g>
      <g transform="translate(1365 526)">
        <IsoColumn w={11} h={26} />
      </g>
      <g transform="translate(1388 480)">
        <IsoColumn w={12} h={52} />
      </g>

      {/* Solid cubes */}
      <g transform="translate(662 360)">
        <IsoCube w={15} h={17} solid />
      </g>
      <g transform="translate(1079 235)">
        <IsoCube w={17} h={17} solid />
      </g>
      <g transform="translate(1268 112)">
        <IsoCube w={15} h={15} solid />
      </g>
      <g transform="translate(1262 337)">
        <IsoCube w={16} h={17} solid />
      </g>
    </svg>
  </div>
);
