# Nobuild Apps

You don't need a bundler to use npm packages in the browser. With import maps, the browser itself resolves your dependencies from UNPKG.

Source page: https://unpkg.com/guides/nobuild-apps

## Import maps do the bundler's job

An import map tells the browser where bare imports like `preact` should load from. Point them at UNPKG to load npm packages directly from an HTML file:

```html
<script type="importmap">
  {
    "imports": {
      "preact": "https://unpkg.com/preact@10.25.4/dist/preact.module.js",
      "preact/hooks": "https://unpkg.com/preact@10.25.4/hooks/dist/hooks.module.js",
      "htm": "https://unpkg.com/htm@3.1.1/dist/htm.module.js"
    }
  }
</script>
<script type="module">
  import { h, render } from "preact";
  // your app here
</script>
```

## Version specifiers in the map

Pin exact versions in the import map for immutable caching. Use semver ranges if you want automatic updates, at the cost of a redirect and taking new releases as they publish. See [cache performance](https://unpkg.com/guides/cache-performance.md) for more on version pinning.

For packages not published as browser modules, use [esm.unpkg.com](https://unpkg.com/guides/browser-modules.md).
