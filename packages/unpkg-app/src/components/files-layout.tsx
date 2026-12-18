import { type VNode, Fragment } from "preact";

import { useHrefs } from "../hooks.ts";
import { GitHubIcon } from "./icons.tsx";

export function FilesLayout({ children }: { children: VNode | VNode[] }): VNode {
  let hrefs = useHrefs();

  return (
    <Fragment>
      <header class="border-b border-hairline dark:border-dark-border bg-paper-alt dark:bg-dark-chrome text-ink dark:text-dark-foreground">
        <div class="p-4 mx-auto flex justify-between items-center lg:max-w-screen-xl lg:px-8">
          <h1 class="text-2xl font-bold inline-block">
            <a href={hrefs.home()}>UNPKG</a>
          </h1>
          <div class="flex items-center gap-3">
            <a
              href="https://github.com/unpkg"
              title="UNPKG on GitHub"
              aria-label="UNPKG on GitHub"
              class="inline-flex items-center p-1.5 rounded-md hover:bg-hairline dark:hover:bg-dark-panel focus-visible:outline focus-visible:outline-2 focus-visible:outline-accent dark:focus-visible:outline-dark-link"
            >
              <GitHubIcon class="w-6 h-6" />
            </a>
            <button
              type="button"
              id="theme-toggle"
              aria-label="Toggle dark mode"
              title="Toggle dark mode"
              class="p-1.5 rounded-md hover:bg-hairline dark:hover:bg-dark-panel focus-visible:outline focus-visible:outline-2 focus-visible:outline-accent dark:focus-visible:outline-dark-link cursor-pointer"
            >
              <svg class="theme-icon-moon w-5 h-5" aria-hidden="true" fill="none" viewBox="0 0 24 24" stroke="currentColor" stroke-width="1.8">
                <path stroke-linecap="round" stroke-linejoin="round" d="M21 12.8A9 9 0 1 1 11.2 3a7 7 0 0 0 9.8 9.8Z" />
              </svg>
              <svg class="theme-icon-sun w-5 h-5" aria-hidden="true" fill="none" viewBox="0 0 24 24" stroke="currentColor" stroke-width="1.8">
                <path stroke-linecap="round" stroke-linejoin="round" d="M12 3v2.2M12 18.8V21M3 12h2.2M18.8 12H21M5.6 5.6l1.6 1.6M16.8 16.8l1.6 1.6M18.4 5.6l-1.6 1.6M7.2 16.8l-1.6 1.6M12 15.5a3.5 3.5 0 1 0 0-7 3.5 3.5 0 0 0 0 7Z" />
              </svg>
            </button>
          </div>
        </div>
      </header>

      <main class="px-4 pb-24 mx-auto lg:max-w-screen-xl lg:px-8 lg:pb-44">{children}</main>
    </Fragment>
  );
}
