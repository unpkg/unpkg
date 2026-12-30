import { applyShield, isCacheableResponse } from "unpkg-worker";

import type { Env } from "./env.ts";
import { handleRequest } from "./request-handler.tsx";

// @ts-expect-error - `caches.default` is missing in @cloudflare/workers-types
const cache = caches.default as Cache;

export default {
  async fetch(request, env, context) {
    try {
      // Shield before the cache lookup (same KV ruleset as www): blocked
      // package source is not served in the viewer, pins rewrite to the
      // clean version. Fail-open on feed/KV errors; a global block
      // matches hostless requests.
      let shield = await applyShield(request, env, context);
      if (shield.blockResponse) return shield.blockResponse;
      request = shield.request as typeof request;

      let response = await cache.match(request);

      if (!response) {
        response = await handleRequest(request, env, context);

        if (
          request.method === "GET" &&
          response.status === 200 &&
          response.headers.has("Cache-Control") &&
          isCacheableResponse(response)
        ) {
          context.waitUntil(cache.put(request, response.clone()).catch(() => {}));
        }
      }

      if (shield.shielded) {
        // Substitute bytes must not be stored by the browser under the
        // pinned-from URL; the edge entry stays under the rewritten URL.
        response = new Response(response.body, response);
        response.headers.set("Cache-Control", "no-store");
      }

      if (request.method === "HEAD") {
        return new Response(null, response);
      }

      return response;
    } catch (error) {
      console.error(error);

      return new Response("Internal Server Error", { status: 500 });
    }
  },
} satisfies ExportedHandler<Env>;
