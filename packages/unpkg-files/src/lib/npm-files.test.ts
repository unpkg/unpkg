import { expect, describe, it, beforeAll, afterAll } from "bun:test";
import { gzipSync } from "node:zlib";

import type { PackageFile } from "unpkg-worker";

import { packageTarballs } from "../../test/fixtures.ts";
import { getFile, listFiles, withPackageFileDirectory } from "./npm-files.ts";

const publicNpmRegistry = "https://registry.npmjs.org";

// Builds a tarball with an extended-header variant that tar parsers
// have handled inconsistently, embedding extra header blocks inside
// the visible dist/index.js. The listing must match what standard
// tools (GNU tar / node-tar / Python tarfile) see: only package.json
// and the 3,072-byte visible dist/index.js. Harmless console.log
// markers.
function buildExtendedHeaderTarball(): Buffer {
  let hdr = (name: string, size: number, type = "0"): Buffer => {
    let b = Buffer.alloc(512);
    b.write(name, 0);
    b.write("0000644\0", 100);
    b.write("0000000\0", 108);
    b.write("0000000\0", 116);
    b.write(size.toString(8).padStart(11, "0") + "\0", 124);
    b.write("00000000000\0", 136);
    b.write("        ", 148);
    b[156] = type.charCodeAt(0);
    b.write("ustar\0", 257, "binary");
    b.write("00", 263);
    let sum = 0;
    for (let x of b) sum += x;
    b.write(sum.toString(8).padStart(6, "0") + "\0 ", 148);
    return b;
  };
  let pad = (d: Buffer) => Buffer.concat([d, Buffer.alloc((512 - (d.length % 512)) % 512)]);
  let entry = (name: string, data: Buffer) => Buffer.concat([hdr(name, data.length), pad(data)]);

  let off = 130;
  let visible = "console.log('VISIBLE: what npm, node-tar and GNU tar see');";
  let hidden = Buffer.from("console.log('HIDDEN: embedded marker; this must not serve!');\n");
  let prefix = Buffer.from(visible + " ".repeat(off - 2 - visible.length) + "/*");
  let closer = Buffer.concat([Buffer.from("\n*/\n"), Buffer.alloc(508, 0x20)]);
  let inner = Buffer.concat([
    prefix,
    entry("package/dist/index.js", hidden),
    hdr("pax", 0, "x"),
    hdr("package/LICENSE", 512 - off),
    Buffer.alloc(512 - off, 0x20),
    closer,
  ]);
  let pjText = JSON.stringify(
    { name: "unpkg-poc", version: "1.0.0", description: "tar parser test fixture", main: "dist/index.js" },
    null,
    2
  );
  let pj = Buffer.from(pjText + "\n" + " ".repeat(512 + off - Buffer.byteLength(pjText) - 1));
  let tar = Buffer.concat([
    hdr("pax", 0, "x"),
    entry("package/package.json", pj),
    hdr("package/dist/index.js", inner.length),
    inner,
    Buffer.alloc(1024),
  ]);
  return gzipSync(tar);
}

const extendedHeaderTgz = buildExtendedHeaderTarball();

// Tarball whose entries try to escape the package directory. Only
// package.json and dist/index.js are legitimate; the rest must never
// be listed, served, or written outside the extraction directory.
function buildTraversalTarball(): Buffer {
  let hdr = (name: string, size: number): Buffer => {
    let b = Buffer.alloc(512);
    b.write(name, 0);
    b.write("0000644\0", 100);
    b.write("0000000\0", 108);
    b.write("0000000\0", 116);
    b.write(size.toString(8).padStart(11, "0") + "\0", 124);
    b.write("00000000000\0", 136);
    b.write("        ", 148);
    b[156] = "0".charCodeAt(0);
    b.write("ustar\0", 257, "binary");
    b.write("00", 263);
    let sum = 0;
    for (let x of b) sum += x;
    b.write(sum.toString(8).padStart(6, "0") + "\0 ", 148);
    return b;
  };
  let pad = (d: Buffer) => Buffer.concat([d, Buffer.alloc((512 - (d.length % 512)) % 512)]);
  let entry = (name: string, text: string) => {
    let data = Buffer.from(text);
    return Buffer.concat([hdr(name, data.length), pad(data)]);
  };
  let tar = Buffer.concat([
    entry("package/package.json", JSON.stringify({ name: "unpkg-traversal", version: "1.0.0" })),
    entry("package/dist/index.js", "console.log('legit');"),
    entry("package/../../escape.txt", "escaped"),
    entry("package/dist/../../../escape2.txt", "escaped"),
    entry("../escape3.txt", "escaped"),
    Buffer.alloc(1024),
  ]);
  return gzipSync(tar);
}

const traversalTgz = buildTraversalTarball();

describe("npm files", () => {
  let globalFetch: typeof fetch | undefined;

  function fileResponse(file: string): Response {
    return new Response(Bun.file(file));
  }

  beforeAll(() => {
    globalFetch = globalThis.fetch;

    // Does not implement Bun's non-spec fetch.preconnect API - https://bun.sh/docs/api/fetch#preconnect-to-a-host
    // @ts-expect-error
    globalThis.fetch = async (input: RequestInfo | URL) => {
      let url = input instanceof Request ? input.url : input;

      switch (url.toString()) {
        case "https://registry.npmjs.org/@ffmpeg/core/-/core-0.12.6.tgz":
          return fileResponse(packageTarballs["@ffmpeg/core"]["0.12.6"]);
        case "https://registry.npmjs.org/lodash/-/lodash-4.17.21.tgz":
          return fileResponse(packageTarballs.lodash["4.17.21"]);
        case "https://registry.npmjs.org/preact/-/preact-10.26.4.tgz":
          return fileResponse(packageTarballs.preact["10.26.4"]);
        case "https://registry.npmjs.org/react/-/react-18.2.0.tgz":
          return fileResponse(packageTarballs.react["18.2.0"]);
        case "https://registry.npmjs.org/unpkg-poc/-/unpkg-poc-1.0.0.tgz":
          return new Response(new Uint8Array(extendedHeaderTgz));
        case "https://registry.npmjs.org/unpkg-traversal/-/unpkg-traversal-1.0.0.tgz":
          return new Response(new Uint8Array(traversalTgz));
        default:
          throw new Error(`Unexpected URL: ${url}`);
      }
    };
  });

  afterAll(() => {
    if (globalFetch) {
      globalThis.fetch = globalFetch;
    }
  });

  describe("getFile", () => {
    it("fetches a file from @ffmpeg/core-0.12.6.tgz", async () => {
      let file = (await getFile(
        publicNpmRegistry,
        "@ffmpeg/core",
        "0.12.6",
        "/dist/umd/ffmpeg-core.js"
      )) as PackageFile;
      expect(file).not.toBeNull();
      expect(file.path).toBe("/dist/umd/ffmpeg-core.js");
      expect(file.size).toBe(114673);
      expect(file.type).toBe("text/javascript");
      expect(file.integrity).toMatch(/^sha256-[A-Za-z0-9+/=]{43}=$/);
    });

    it("fetches a single file from lodash-4.17.21.tgz (1054 files)", async () => {
      let file = (await getFile(
        publicNpmRegistry,
        "lodash",
        "4.17.21",
        "/lodash.js"
      )) as PackageFile;
      expect(file).not.toBeNull();
      expect(file.path).toBe("/lodash.js");
      expect(file.type).toBe("text/javascript");
      expect(file.integrity).toMatch(/^sha256-[A-Za-z0-9+/=]{43}=$/);
    });
  });

  describe("getFile and listFiles consistency", () => {
    it("produces identical integrity and size via buffered and streaming modes", async () => {
      let file = (await getFile(publicNpmRegistry, "react", "18.2.0", "/package.json")) as PackageFile;
      let files = await listFiles(publicNpmRegistry, "react", "18.2.0", "/package.json");
      expect(files.length).toBe(1);
      expect(files[0].integrity).toBe(file.integrity);
      expect(files[0].size).toBe(file.size);
    });
  });

  describe("listFiles", () => {
    it("lists files in @ffmpeg/core-0.12.6.tgz", async () => {
      let files = await listFiles(publicNpmRegistry, "@ffmpeg/core", "0.12.6");
      expect(files.length).toBe(5);
    });

    it("lists files in lodash-4.17.21.tgz", async () => {
      let files = await listFiles(publicNpmRegistry, "lodash", "4.17.21");
      expect(files.length).toBe(1054);
    });

    it("lists files in preact-10.26.4.tgz", async () => {
      let files = await listFiles(publicNpmRegistry, "preact", "10.26.4");
      expect(files.length).toBe(134);
    });

    it("lists files in react-18.2.0.tgz", async () => {
      let files = await listFiles(publicNpmRegistry, "react", "18.2.0");
      expect(files.length).toBe(20);
    });
  });

  describe("extended-header parser consistency regression", () => {
    it("serves the visible dist/index.js, not the hidden embedded one", async () => {
      let file = (await getFile(publicNpmRegistry, "unpkg-poc", "1.0.0", "/dist/index.js")) as PackageFile;
      expect(file).not.toBeNull();
      expect(file.path).toBe("/dist/index.js");
      expect(file.size).toBe(3072);
      expect(new TextDecoder().decode(file.body)).toContain("VISIBLE");
      expect(new TextDecoder().decode(file.body)).not.toStartWith("console.log('HIDDEN");
    });

    it("does not list or serve the phantom LICENSE file", async () => {
      let files = await listFiles(publicNpmRegistry, "unpkg-poc", "1.0.0");
      expect(files.map((f) => f.path)).toEqual(["/package.json", "/dist/index.js"]);
      expect(await getFile(publicNpmRegistry, "unpkg-poc", "1.0.0", "/LICENSE")).toBeNull();
    });
  });

  describe("entry path validation", () => {
    it("does not list entries that escape the package directory", async () => {
      let files = await listFiles(publicNpmRegistry, "unpkg-traversal", "1.0.0");
      expect(files.map((f) => f.path).sort()).toEqual(["/dist/index.js", "/package.json"]);
    });

    it("still serves legitimate files from the same tarball", async () => {
      let file = await getFile(publicNpmRegistry, "unpkg-traversal", "1.0.0", "/dist/index.js");
      expect(file).not.toBeNull();
      expect(new TextDecoder().decode(file!.body)).toContain("legit");
    });

    it("does not write outside the extraction directory", async () => {
      let { readdir } = await import("node:fs/promises");
      let path = await import("node:path");
      let os = await import("node:os");
      let before = new Set(await readdir(os.tmpdir()));
      await withPackageFileDirectory(publicNpmRegistry, "unpkg-traversal", "1.0.0", async (dir) => {
        let inside = await readdir(dir, { recursive: true });
        expect(inside.sort()).toEqual(["dist", path.join("dist", "index.js"), "package.json"]);
      });
      let after = await readdir(os.tmpdir());
      expect(after.filter((name) => name.startsWith("escape") && !before.has(name))).toEqual([]);
    });
  });
});
