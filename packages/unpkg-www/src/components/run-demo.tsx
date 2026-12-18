import { type VNode } from "preact";
import { useRef, useState } from "preact/hooks";

// Keep in sync with the first example in the Inline Scripts section of home.tsx.
const confettiDemoSource = `import confetti from "canvas-confetti";

confetti({ particleCount: 80, spread: 70 });`;

export function RunDemo({ runUrl }: { runUrl: string }): VNode {
  let [state, setState] = useState<"idle" | "running" | "error">("idle");
  // Warm runs finish in a few milliseconds; only show the running state when a
  // run is actually slow, so the label doesn't flicker on every click.
  let [slowRun, setSlowRun] = useState(false);
  let containerRef = useRef<HTMLDivElement>(null);

  async function runExample() {
    let container = containerRef.current;
    if (state === "running" || container == null) {
      return;
    }

    setState("running");
    // Show the running state only when a run is genuinely slow, and once shown
    // keep it up for a minimum time — otherwise runs near the threshold (every
    // click does a real /transform round trip) blink the label.
    let slowRunShownAt = 0;
    let slowRunTimer = setTimeout(() => {
      slowRunShownAt = Date.now();
      setSlowRun(true);
    }, 300);

    try {
      // Recreate the example's inline script tag and hand it to the real /run
      // helper, so this button exercises the exact pipeline the docs describe.
      container.replaceChildren();
      let script = document.createElement("script");
      script.type = "text/ts";
      script.setAttribute("data-filename", "/confetti-demo.ts");
      script.textContent = confettiDemoSource;
      container.append(script);

      let runner = (await import(runUrl)) as { default: (root?: ParentNode) => Promise<void> };
      // Importing /run for the first time runs any pending inline scripts on its
      // own; later clicks run the freshly inserted script explicitly.
      await runner.default(container);
      setState("idle");
    } catch (error) {
      console.error(error);
      setState("error");
    } finally {
      clearTimeout(slowRunTimer);
      if (slowRunShownAt === 0) {
        setSlowRun(false);
      } else {
        let remaining = Math.max(0, 500 - (Date.now() - slowRunShownAt));
        setTimeout(() => setSlowRun(false), remaining);
      }
    }
  }

  return (
    <div class="mt-3 flex items-center gap-4">
      <button
        type="button"
        class={`px-4 py-2 text-sm font-semibold border border-hairline-strong dark:border-dark-border-strong bg-paper-alt dark:bg-dark-panel text-ink dark:text-dark-foreground ${
          slowRun
            ? "opacity-50 cursor-default"
            : "hover:bg-hairline dark:hover:bg-dark-hover cursor-pointer"
        }`}
        disabled={state === "running"}
        onClick={runExample}
      >
        {/* Reserve the wider label's width so the swap never resizes the button. */}
        <span class="grid">
          <span class="col-start-1 row-start-1 invisible" aria-hidden="true">
            Run this example
          </span>
          <span class="col-start-1 row-start-1">{slowRun ? "Running…" : "Run this example"}</span>
        </span>
      </button>
      {state === "error" && (
        <span class="text-sm text-rose-600 dark:text-rose-400">The example failed to run — see the console.</span>
      )}
      <div ref={containerRef} hidden />
    </div>
  );
}
