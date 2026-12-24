// Release tour for visual-omp 1.0.7 (TSP stream verb filtering and bounded in-place recovery):
// 1. TspStream early verb filtering, 16 MiB chunk cap, overflow tombstones, stale chunk eviction and embedded ESC recovery
// 2. HostTspController bounded in-place semantic screen refresh via surface-less error events and preserved JSON/schema latching

const text = value => value ? [{ type: "text", text: value }] : [];

const tspStreamSetup = [
  "git init -q",
  "git checkout -q -b main",
  "mkdir -p src",
  "printf '# TSP stream recovery checks\\n\\nSkips ignored image blobs before buffering and refreshes the semantic screen in place after transient stream errors.\\n' > README.md",
  "printf 'export const MAX_TSP_CHUNKED_BYTES = 4 * 1024 * 1024;\\n' > src/tsp-stream.ts",
  "git add README.md src/tsp-stream.ts",
  "git -c user.name=Tour -c user.email=tour@example.invalid commit -q -m 'Initial commit'",
  "printf 'export const MAX_TSP_CHUNKED_BYTES = 16 * 1024 * 1024;\\nexport const TSP_ACCEPTED_VERBS = [\"q\", \"o\", \"f\", \"x\"] as const;\\n' > src/tsp-stream.ts",
].join(" && ");

const recordedTspTools = [
  {
    name: "edit",
    args: { path: "src/tsp-stream.ts" },
    result: {
      content: text("Updated src/tsp-stream.ts with 16 MiB chunk cap and accepted verb list"),
      details: {
        path: "src/tsp-stream.ts",
        diff: [
          "@@ -1 +1,2 @@",
          "-export const MAX_TSP_CHUNKED_BYTES = 4 * 1024 * 1024;",
          "+export const MAX_TSP_CHUNKED_BYTES = 16 * 1024 * 1024;",
          "+export const TSP_ACCEPTED_VERBS = [\"q\", \"o\", \"f\", \"x\"] as const;",
        ].join("\n"),
      },
    },
  },
];

export default {
  version: "1.0.7",
  updateFixture: { ompUpdate: false },
  models: [
    { id: "second", name: "Second fixture", reasoning: false },
  ],
  chats: [
    {
      id: "tsp-stream-recovery",
      title: "01 TSP stream filtering and in-place recovery",
      pane: "diff",
      setup: tspStreamSetup,
      files: ["README.md", "src/tsp-stream.ts"],
      recordedTools: recordedTspTools,
      prompts: [[
        "fixture notes",
        "Verify visual-omp 1.0.7 skips ignored TSP image blobs before buffering and recovers from transient stream errors in place.",
        "",
        "1. Open **Settings > About** to confirm `v1.0.7`, `omp 19.8.11`, and the `19.4.0` minimum floor.",
        "2. Review `src/main/omp/tsp/stream.test.ts`: `TspStream` skips disallowed verbs (`b`, `s`, `t`, unknown) as soon as `<verb>;` arrives when configured with `acceptVerbs: TSP_ACCEPTED_VERB_SET`, raises `MAX_TSP_CHUNKED_BYTES` to 16 MiB, tombstones overflowing or evicted chunk streams (`MAX_TSP_DISCARDED_CHUNKS = 64`), evicts idle incomplete chunks after 30 seconds (`DEFAULT_TSP_CHUNK_TIMEOUT_MS`) with `resetChunks()` on fresh `hello` epochs, and recovers framing on embedded `ESC` truncation under Windows ConPTY.",
        "3. Review `src/main/omp/tsp/session.test.ts` and `src/main/omp/host.test.ts`: `TspSession.reportTransportError` sends `{ ev: \"error\", msg }` without a target id, `HostTspController` runs bounded in-place recovery (up to 2 attempts in 15 seconds with a 5-second unref'd deadline timer and `suppressOpErrors`) before latching `tspFailed`, and malformed JSON or schema errors still latch `tspFailed` immediately.",
        "4. Open **Settings > About > Read release notes** to confirm `v1.0.7` renders the overview, Highlights and Detailed changes (`releaseHighlights.test.ts`, `release-notes.test.mjs`).",
      ].join("\n")],
    },
  ],
};
