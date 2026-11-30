// Synthetic recorded tool cards built in omp 19.3.0 and 19.4.0 result formats, alongside existing 18.19/19.1 cards.
// No GitLab or GitHub request runs during tour preparation or inspection.
const text = value => value ? [{ type: "text", text: value }] : [];

const recordedDeckHtml = [
  "<form>",
  '<booldeck yes="Ship" no="Hold">',
  '<card name="cache"><p>Keep the SQLite cache?</p></card>',
  '<card name="canary"><p>Enable canary builds?</p></card>',
  '<card name="telemetry"><p>Send anonymous crash samples?</p></card>',
  "</booldeck>",
  "</form>",
].join("\n");

const ghJob = (id, name, status, conclusion, durationSeconds, steps) => ({
  id,
  name,
  status,
  ...(conclusion ? { conclusion } : {}),
  durationSeconds,
  ...(steps ? { steps } : {}),
});
const ghStep = (number, name, status, conclusion, durationSeconds) => ({
  number,
  name,
  status,
  ...(conclusion ? { conclusion } : {}),
  ...(durationSeconds === undefined ? {} : { durationSeconds }),
});

export default [
  {
    name: "gitlab",
    args: { op: "pipeline_watch", pipeline: "904", repo: "decoy-dev/visual-omp" },
    result: {
      content: text("Pipeline #904 failed: job verify: types failed; job test: nightly-fuzz failed (allowed to fail)."),
      details: {
        watch: {
          state: "done",
          repo: "decoy-dev/visual-omp",
          pipelineId: 904,
          ref: "main",
          headSha: "0123456789abcdef0123456789abcdef01234567",
          status: "failed",
          jobs: [
            { id: 901, name: "eslint", stage: "lint", status: "success", durationSeconds: 14 },
            { id: 902, name: "unit-mac", stage: "test", status: "success", durationSeconds: 42 },
            { id: 903, name: "nightly-fuzz", stage: "test", status: "failed", allowFailure: true, durationSeconds: 19 },
            { id: 904, name: "staging", stage: "deploy", status: "pending" },
            { id: 905, name: "verify-types", stage: "verify", status: "failed", durationSeconds: 11 },
          ],
          failedLogs: [
            {
              jobName: "verify-types",
              stage: "verify",
              jobId: 9041,
              available: true,
              tail: "src/shared/tsp.ts(12,4): error TS2322: Type mismatch in tour fixture",
            },
            {
              jobName: "deploy-smoke",
              stage: "deploy",
              jobId: 9042,
              available: false,
            },
          ],
        },
      },
    },
  },
  {
    name: "gitlab",
    args: { op: "mr_checkout", mr: "42", repo: "decoy-dev/visual-omp" },
    result: {
      content: text("Checked out !42 in ~/worktrees/mr-42 (reused existing worktree)."),
      details: {
        repo: "decoy-dev/visual-omp",
        branch: "feat/omp-19-4",
        pipelineId: 904,
        checkouts: [
          { mrIid: 42, branch: "feat/omp-19-4", worktreePath: "/Users/tour/worktrees/mr-42", reused: true },
        ],
      },
    },
  },
  {
    name: "gitlab",
    args: { op: "search_code", query: "isEditorSuggestion", repo: "decoy-dev/visual-omp" },
    result: {
      content: text("- `src/shared/tsp/view-state.ts`: `export function isEditorSuggestion(node: TspNode): boolean`"),
      details: { repo: "decoy-dev/visual-omp" },
    },
  },
  {
    name: "ask",
    args: { html: recordedDeckHtml },
    result: {
      content: text("Recorded booldeck answers: Keep the SQLite cache? = Ship; Enable canary builds? = Hold; Send anonymous crash samples? = (skipped)."),
      details: {
        answers: [
          { name: "cache", question: "Keep the SQLite cache?", answer: "Ship" },
          { name: "canary", question: "Enable canary builds?", answer: "Hold" },
          { name: "telemetry", question: "Send anonymous crash samples?", answer: "" },
        ],
      },
    },
  },
  {
    name: "github",
    args: { op: "run_watch", repo: "decoy-dev/visual-omp", run: "4242" },
    result: {
      content: text("Run #4242 passed unit checks and failed lint at step #2 Check formatting."),
      details: {
        watch: {
          mode: "run",
          state: "completed",
          repo: "decoy-dev/visual-omp",
          run: {
            id: 4242,
            workflowName: "CI",
            status: "completed",
            conclusion: "failure",
            branch: "main",
            jobs: [
              ghJob(1, "test", "completed", "success", 94, [
                ghStep(1, "Set up job", "completed", "success", 2),
                ghStep(2, "Run tests", "completed", "success", 58),
              ]),
              ghJob(2, "lint", "completed", "failure", 12, [
                ghStep(1, "Set up job", "completed", "success", 2),
                ghStep(2, "Check formatting", "completed", "failure", 10),
              ]),
            ],
          },
        },
      },
    },
  },
  {
    name: "bash",
    args: { i: "Searching the source: nested tool regression check", command: "grep --pattern isEditorSuggestion --path src/shared/tsp/view-state.ts" },
    result: {
      content: text("src/shared/tsp/view-state.ts: export function isEditorSuggestion(node: TspNode): boolean"),
      details: {
        exitCode: 0,
        toolCommands: [
          {
            tool: "grep",
            mode: "execute",
            exitCode: 0,
            args: { pattern: "isEditorSuggestion", path: "src/shared/tsp/view-state.ts" },
            inner: { matchCount: 1, fileCount: 1, scopePath: "src/shared/tsp/view-state.ts" },
          },
        ],
      },
    },
  },
];
