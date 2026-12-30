import { blockedPackageVersionForPathname, buildGlobalBlockResponse, isCacheableResponse } from "unpkg-worker";

import type { Env } from "./env.ts";
import { handleRequest } from "./request-handler.tsx";

export default {
  async fetch(request, env, context) {
    try {
      // Global package-version block: exact name@version only, all
      // referers, before any cache lookup so entries cached before
      // the block existed stay unreachable. Bare/tag/range paths do
      // not match here; they redirect to an exact-version URL, where
      // this check applies.
      let blockedPackageVersion = blockedPackageVersionForPathname(new URL(request.url).pathname);
      if (blockedPackageVersion) {
        return buildGlobalBlockResponse(blockedPackageVersion, request.method);
      }

      // Read per request (as unpkg-www does) rather than at module load,
      // so tests can seed caches.default before dispatching.
      // @ts-expect-error - `caches.default` is missing in @cloudflare/workers-types
      let cache = caches.default as Cache;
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
