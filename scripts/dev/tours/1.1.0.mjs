// Release tour for visual-omp 1.1.0 (omp 19.9.1 compatibility, model presets,
// 10-category context breakdown, media/3D previews, usage credits, thinking headlines,
// left-aligned ShellView, unified BtwCard asides, and changed-default cards):
// 1. omp 19.9.1 compatibility, commands, model presets, 10-category context breakdown, compaction boundaries, and default TSP prompts
// 2. generate_media, eval/read inline media and 3D mesh previews, Outputs, and PermissionsSection version gating
// 3. Thinking headlines, left-aligned ShellView, unified BtwCard asides, ask-in-dock exclusion, changed-default cards, usage credits, and v1.1.0 release notes

const text = value => value ? [{ type: "text", text: value }] : [];

const compatSetup = [
  "git init -q",
  "git checkout -q -b main",
  "printf '# omp 19.9.1 compatibility checks\\n\\nCovers version ceiling 19.9.1, /dose, /text-tools, /extended-context, /reload, model presets, 10-category context breakdown, and live compaction boundary marks.\\n' > README.md",
  "git add README.md",
  "git -c user.name=Tour -c user.email=tour@example.invalid commit -q -m 'Initial commit'",
].join(" && ");

const mediaSetup = [
  "git init -q",
  "git checkout -q -b main",
  "mkdir -p assets",
  "printf 'v 0 0 0\\nv 1 0 0\\nv 0 1 0\\nv 0 0 1\\nf 1 2 3\\nf 1 2 4\\nf 2 3 4\\nf 1 3 4\\n' > assets/tetra.obj",
  "printf 'solid tri\\n  facet normal 0 0 1\\n    outer loop\\n      vertex 0 0 0\\n      vertex 1 0 0\\n      vertex 0 1 0\\n    endloop\\n  endfacet\\nendsolid tri\\n' > assets/triangle.stl",
  "printf '# Media and 3D preview checks\\n\\nLocal tetra.obj and triangle.stl fixtures exercise lazy MeshPreview, eval mediaPaths, read mediaPath, and Outputs.\\n' > README.md",
  "git add README.md assets/tetra.obj assets/triangle.stl",
  "git -c user.name=Tour -c user.email=tour@example.invalid commit -q -m 'Add sample 3D mesh fixtures'",
].join(" && ");

const recordedMediaTools = [
  {
    name: "generate_media",
    args: {
      op: "image",
      subject: "Architectural glass prism on a slate desk",
      aspect_ratio: "16:9",
      style: "minimal studio render",
    },
    result: {
      content: text("Generated media preview fixture"),
      details: {
        provider: "stencil",
        model: "stencil/fal/flux-pro",
        revisedPrompt: "Minimal architectural glass prism casting subtle aqua refraction on matte slate.",
        imagePaths: [],
      },
    },
  },
  {
    name: "read",
    args: { path: "assets/tetra.obj" },
    result: {
      content: text("Read 3D mesh file assets/tetra.obj"),
      details: {
        resolvedPath: "assets/tetra.obj",
        mediaPath: "assets/tetra.obj",
      },
    },
  },
  {
    name: "eval",
    args: { language: "python", code: "print('assets/triangle.stl')" },
    result: {
      content: text("Produced mesh asset assets/triangle.stl"),
      details: {
        mediaPaths: ["assets/triangle.stl"],
      },
    },
  },
];

const uiUsageSetup = [
  "git init -q",
  "git checkout -q -b main",
  "printf '# UI parity and usage checks\\n\\nCovers thinking headlines, left-aligned ShellView, unified BtwCard asides, ask-in-dock exclusion, changed-default cards, purchased credits, Stencil media tier, StepFun labels, and Devin qualifiers.\\n' > README.md",
  "git add README.md",
  "git -c user.name=Tour -c user.email=tour@example.invalid commit -q -m 'Initial commit'",
].join(" && ");

export default {
  version: "1.1.0",
  updateFixture: { ompUpdate: false },
  models: [
    { id: "second", name: "Second fixture", reasoning: false },
  ],
  chats: [
    {
      id: "omp-1990-compat-presets",
      title: "01 omp 19.9.1 commands, presets, and context",
      pane: "files",
      setup: compatSetup,
      files: ["README.md"],
      prompts: [[
        "fixture notes",
        "Verify visual-omp 1.1.0 compatibility with omp 19.9.1, model presets, the 10-category context breakdown, and live compaction boundaries.",
        "",
        "1. Open **Settings > About** to confirm `v1.1.0`, `omp 19.9.1`, and the `19.4.0` minimum floor.",
        "2. Type `/` in the composer to verify `/text-tools` (`[on|off|reset|status]`, added in 19.8.12), `/dose` (added in 19.8.13), and updated 19.8.15 descriptions for `/extended-context` and `/reload` (97 active builtins out of 101 catalog entries).",
        "3. Open the composer model picker with saved presets configured in omp to check the Presets section spacing, active preset indicator, switching via `/modelpreset switch <name>`, and clearing via `/modelpreset clear`.",
        "4. Open the context ring popover to inspect omp 19.9.0's 10-category `ContextCategoryBreakdown` (`system-prompt` through `tool-output`), `freeTokens`, `autoCompactBufferTokens`, and `thresholdTokens`, while legacy 6-category payloads still classify `systemTools` under tools. Check live compaction threshold and speculation tick marks and their `aria-describedby` summary on the composer meter.",
        "5. Owner check for default omp TSP prompts: paste more than `paste.autoFileThreshold` (2,000 lines) to inspect omp's default attachment menu (`Attach as local file`), and run a model without confirmed native tool calls to inspect omp's `text-tool-call-consent` prompt. Neither uses a custom app wrapper.",
      ].join("\n")],
    },
    {
      id: "media-3d-permissions",
      title: "02 Media previews, 3D meshes, and permissions",
      pane: "outputs",
      setup: mediaSetup,
      files: ["README.md", "assets/tetra.obj", "assets/triangle.stl"],
      recordedTools: recordedMediaTools,
      prompts: [[
        "fixture notes",
        "Verify generate_media rendering, inline 3D/audio/video previews, bounded preview-protocol rules, and PermissionsSection version gating.",
        "",
        "1. Inspect the recorded `generate_media` card (also registered for legacy `generate_image`) showing provider, model, revised prompt, and generic fallback for non-image `op` values.",
        "2. Inspect the recorded `read` (`details.mediaPath`) and `eval` (`details.mediaPaths`) cards to confirm lazy-loaded `MeshPreview` handles `assets/tetra.obj` and `assets/triangle.stl` with WebGL2/Canvas2D fallback, single active context on expand, reduced-motion respect, and clean `UnsupportedMeshCard` wrapping at narrow widths.",
        "3. Confirm audio and video results use native `<audio controls preload=\"metadata\">` and `<video controls preload=\"metadata\">` via scoped `vomp-preview:` grants, while `eval` audio and 3D paths stay in `relatedPaths` for Outputs rather than Live Preview stage adapters.",
        "4. Open **Settings > Permissions** to verify the common media row displays `media` (`Create media`) on `omp >= 19.9.0` (or when version is unknown) and `generate_image` on `omp < 19.9.0`, while keeping saved rules for either tool name editable.",
        "5. Confirm `preview-protocol.ts` applies the 32 MiB cap and inner-extension `.gz` allowlist, keeps preview document `connect-src 'none'`, and adds `vomp-preview:` only to renderer `connect-src`.",
      ].join("\n")],
    },
    {
      id: "ui-parity-usage-notes",
      title: "03 Thinking headlines, ShellView, asides, and usage",
      pane: "files",
      setup: uiUsageSetup,
      files: ["README.md"],
      prompts: [[
        "fixture notes",
        "Verify visual-omp 1.1.0 transcript polish, ShellView alignment, TSP card updates, usage reporting, and release notes.",
        "",
        "1. Confirm OpenAI headline-only reasoning summaries merge consecutive headline blocks into one flowing paragraph, highlight the trailing headline while streaming, and keep full disclosures and non-headline thoughts unchanged (`ThinkingBlock.test.tsx`).",
        "2. Confirm `ShellView` aligns rows to the left with trailing timing/exit metadata, `‹ ... ›` variable annotations, dimmed effect glyphs while another step runs, right-side status markers (`▶`, `×`, `◀`), and container-query wrapping below `480px` (`ShellView.test.ts`).",
        "3. Verify unified `BtwCard` mid-turn asides classify by header accent badge first, parse multi-turn threads, and dispatch `btw-expand`/`btw-fold` or legacy `aside-toggle`; verify `omp.ask.card` and `omp.swipe-deck` stay excluded from `unclaimedDockPanels`; verify `omp.setup.changed-default*` cards scope `Enter`, `Space`, and `Escape` strictly to changed-default cards without altering generic clickable containers; and verify `omp.mcp.line` and `omp.mcp.auth-link` are recognized (`btwAsides.test.ts`, `NodeView.test.ts`, `view-state.test.ts`).",
        "4. Open **Usage & limits** to verify Codex purchased credits appear separately from saved resets (warning when paying, error when blocked by a cap), Stencil 30-day `tier: \"media\"` budgets appear in Usage while staying excluded from chat status-bar binding, StepFun provider names (`StepFun`, `StepFun (China)`, `Step Plan`, `Step Plan (China)`), Devin `ACU` and `Spend (USD)` qualifiers, and suppression of redundant default `<email>'s Organization` details (`parse.test.ts`, `planUsage.test.ts`, `PlanLimits.test.tsx`, `PlanUsageStatus.test.tsx`).",
        "5. Open **Settings > About > Read release notes** to confirm `v1.1.0` renders the overview, Highlights, and Detailed changes (`releaseHighlights.test.ts`, `release-notes.test.mjs`).",
      ].join("\n")],
    },
  ],
};
