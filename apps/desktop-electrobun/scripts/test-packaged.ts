import assert from "node:assert/strict";
import ts from "typescript";
import { createDesktopBridge } from "../../desktop/src/shared/createDesktopBridge";
import { mkdtemp, mkdir, cp, rm, readFile, writeFile } from "node:fs/promises";
import { randomBytes } from "node:crypto";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const bundle = resolve(process.argv[2] || "out/Loom Electrobun Chrome.app");
const root = await mkdtemp(join(tmpdir(), "loom-electrobun-test-"));
const data = join(root, "profile");
const movies = join(root, "Movies"),
  photos = join(root, "Photos");
const clip = join(movies, "Loom Fixture (2025).mp4");
const subtitle = clip.replace(".mp4", ".en.srt");
const installed = join(root, "Loom Electrobun Chrome.app");
const mac = join(installed, "Contents/MacOS");
const assets = join(installed, "Contents/Resources/app/loom/resources");
let launcher: ReturnType<typeof Bun.spawn> | undefined;
let hostPid: number | undefined;
let view: Bun.WebView | undefined;
let verified = 0;
const report = (name: string) => {
  console.log("PASS " + name);
  verified++;
};
async function until<T>(poll: () => Promise<T>, accept: (value: T) => boolean, limit = 12000) {
  const end = Date.now() + limit;
  while (Date.now() < end) {
    const value = await poll();
    if (accept(value)) return value;
    await Bun.sleep(100);
  }
  const screen =
    view &&
    (await view
      .evaluate("({hash:location.hash,text:document.body?.innerText.slice(0,650)})")
      .catch(() => null));
  throw new Error("Timed out waiting for " + accept.toString() + " on " + JSON.stringify(screen));
}
// The packaged app returns heterogeneous values over the browser bridge.
// oxlint-disable-next-line typescript/no-explicit-any
function evaluate<T = any>(script: string) {
  return view!.evaluate(script) as Promise<T>;
}
function call(fn: string, ...args: unknown[]) {
  return evaluate("window.desktopApi." + fn + "(..." + JSON.stringify(args) + ")");
}
function methodNames(object: Record<string, unknown>, prefix = ""): string[] {
  return Object.entries(object).flatMap(([name, value]) => {
    const path = prefix + name;
    if (typeof value === "function") return [path];
    return value && typeof value === "object" ? methodNames(value as Record<string, unknown>, path + ".") : [];
  }).sort();
}

async function checkContract(registered: string[]) {
  const contract = new URL("../../desktop/src/shared/ipcContract.ts", import.meta.url);
  const source = ts.createSourceFile(contract.pathname, await readFile(contract, "utf8"), ts.ScriptTarget.Latest);
  const commands = source.statements.find((node): node is ts.InterfaceDeclaration =>
    ts.isInterfaceDeclaration(node) && node.name.text === "IpcContract");
  assert.ok(commands);
  const expected = commands.members.map(member => {
    assert.ok(member.name && ts.isStringLiteral(member.name));
    return member.name.text;
  }).sort();
  assert.deepEqual(registered, expected);
  const unexpectedCall = () => { throw new Error("Inspecting the bridge must not invoke it"); };
  const methods = methodNames(createDesktopBridge({ invoke: unexpectedCall, on: unexpectedCall, removeListener: unexpectedCall }));
  const exposed = await evaluate<string[]>("(" + methodNames.toString() + ")(window.desktopApi)");
  assert.deepEqual(exposed, methods);
  report(expected.length + " registered commands and " + methods.length + " exposed renderer methods match the shared desktop contract");
}

async function launch() {
  const info = join(data, "test-window.json");
  await rm(info, { force: true });
  launcher = Bun.spawn([join(mac, "launcher")], {
    cwd: root,
    env: {
      ...process.env,
      LOOM_ELECTROBUN_DATA: data,
      LOOMTV_DATA_DIR: data,
      LOOM_ELECTROBUN_BACKGROUND_TEST: "1",
      LOOMTV_UNIFIED_DESKTOP: "",
    },
    stdout: Bun.file(join(root, "app.log")),
    stderr: "inherit",
  });
  const state = await until(
    async () => {
      if (launcher!.exitCode !== null)
        throw new Error("The app exited before opening its hidden window.");
      try {
        return JSON.parse(await readFile(info, "utf8"));
      } catch {
        return null;
      }
    },
    (value) => !!value,
    30000,
  );
  assert.equal(state.hidden, true);
  hostPid = state.pid;
  view = new Bun.WebView({ backend: "webkit", headless: true, width: 1280, height: 800 });
  await view.navigate(state.url);
  await until(
    () => evaluate("typeof window.desktopApi"),
    (type) => type === "object",
  );
  return new URL(state.url);
}
async function stop() {
  view?.close();
  view = undefined;
  if (hostPid) {
    try {
      process.kill(hostPid, "SIGTERM");
    } catch {}
    hostPid = undefined;
  }
  if (launcher) {
    const proc = launcher;
    if (!(await Promise.race([proc.exited.then(() => true), Bun.sleep(4500).then(() => false)])))
      proc.kill();
    await proc.exited;
    launcher = undefined;
  }
}
try {
  for (const dir of [data, movies, photos]) await mkdir(dir);
  const copy = Bun.spawnSync(["/usr/bin/ditto", bundle, installed]);
  if (copy.exitCode) throw new Error(copy.stderr.toString());
  const encoded = Bun.spawnSync([
    join(assets, "ffmpeg/mac/ffmpeg"),
    "-v",
    "error",
    "-f",
    "lavfi",
    "-i",
    "color=c=blue:s=320x180:r=12",
    "-t",
    "24",
    "-c:v",
    "libx264",
    "-pix_fmt",
    "yuv420p",
    "-movflags",
    "+faststart",
    clip,
  ]);
  assert.equal(encoded.exitCode, 0, encoded.stderr.toString());
  await writeFile(subtitle, "1\n00:00:01,000 --> 00:00:12,000\nLoom subtitle test\n");
  await cp(join(assets, "icon.png"), join(photos, "sample.png"));
  const url = await launch();
  const firstScreen = await until(
    () => evaluate("document.body.innerText"),
    (text) => text.trim().length > 20 && !text.startsWith("Preparing your library"),
    25000,
  );
  console.log("First screen:", firstScreen.slice(0, 160).replaceAll("\n", " "));
  assert.match(
    firstScreen,
    /Set up Loom|Who.s watching|Choose (your|a) profile|Start fresh|Setup|Welcome|Loom|library/i,
  );
  const native = await until(
    async () => {
      try {
        return JSON.parse(await readFile(join(data, "native-render.json"), "utf8"));
      } catch {
        return null;
      }
    },
    (value) => !!value,
    30000,
  );
  assert.equal(native.render.title, "LoomTV");
  assert.ok(native.render.buttons > 0);
  await checkContract(native.commands);
  report("The packaged native window renders the React interface from outside the checkout");
  const token = new URLSearchParams(url.hash.slice(1)).get("_loom")!;
  for (const [origin, auth] of [
    [url.origin, ""],
    ["https://example.invalid", token],
  ]) {
    const res = await fetch(url.origin + "/_loom/invoke", {
      method: "POST",
      headers: {
        Origin: origin,
        Authorization: "Bearer " + auth,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ channel: "profiles:list", args: [] }),
    });
    assert.equal(res.status, 403);
  }
  report("Requests missing the window credential or sent from a different origin are rejected");
  const owner = (await call("listProfiles"))[0];
  await call("selectProfile", owner.id);
  assert.equal((await call("getActiveProfileState")).profileId, owner.id);
  await call("saveSettings", { metadataOfflineMode: true });
  assert.equal((await call("getSettings")).metadataOfflineMode, true);
  report("Owner selection and offline settings");
  const unified = await until(
    () => call("getUnifiedDesktopServerState"),
    (state) => state.ready || !!state.error,
    25000,
  );
  assert.equal(unified.ready, true, unified.error);
  const password = randomBytes(24).toString("hex");
  const configured = await call("configureUnifiedDesktopOwner", {
    name: "Owner",
    password,
  });
  assert.equal(configured.ownerConfigured, true);
  report("Local administration server starts and accepts onboarding credentials");
  const server = new URL(unified.appUrl);
  assert.equal(server.hostname, "127.0.0.1");
  assert.equal(server.protocol, "https:");
  const { certificatePem } = JSON.parse(await readFile(join(data, "lan-tls-identity.json"), "utf8"));
  const request = (route: string, options?: RequestInit) => fetch(new URL("/api/v1/" + route, server), {
    ...options, tls: { ca: certificatePem, serverName: "localhost", rejectUnauthorized: true }, redirect: "error",
    signal: AbortSignal.timeout(10000),
  });
  const discovery = await request("discovery");
  assert.equal(discovery.headers.get("x-loomtv-api-version"), "1");
  assert.equal(discovery.status, 200);
  assert.equal((await request("auth/me")).status, 401);
  const login = await request("auth/session", {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ password }),
  });
  assert.equal(login.status, 200);
  const { data: session } = await login.json();
  assert.ok(session.adminToken);
  const headers = { Authorization: "Bearer " + session.adminToken };
  const me = await request("auth/me", { headers });
  assert.equal(me.status, 200);
  assert.equal((await me.json()).data.user.type, "owner");
  const profiles = await request("profiles", { headers });
  assert.equal(profiles.status, 200);
  assert.ok((await profiles.json()).data.profiles.length);
  const logout = await request("auth/session", { method: "DELETE", headers });
  assert.ok(logout.ok);
  assert.equal((await request("auth/me", { headers })).status, 401);
  report("Packaged HTTP API discovery, owner sign-in, profile listing and session revocation");

  const created = await call("createProfile", { name: "Fixture viewer" });
  const viewer = created.find((profile: {name: string; id: string}) => profile.name === "Fixture viewer");
  assert.ok(viewer);
  const updated = await call("updateProfile", viewer.id, { name: "Renamed viewer" });
  assert.equal(updated.find((profile: {name: string; id: string}) => profile.id === viewer.id).name, "Renamed viewer");
  const remaining = await call("deleteProfile", viewer.id);
  assert.ok(!remaining.some((profile: {name: string; id: string}) => profile.id === viewer.id));
  await call("saveProfilePreferences", { autoplayNextEnabled: false }, owner.id);
  assert.equal((await call("getProfilePreferences")).autoplayNextEnabled, false);
  report("Profile creation, editing, deletion and per-profile preferences");

  await call("addLibraryFolderPath", "movies", movies);
  await call("scanLibrary", { force: true });
  const index = await call("getLibraryIndexIfChanged");
  assert.equal(index.movies.length, 1);
  const item = await call("getLibraryItem", index.movies[0].id);
  assert.equal(item.id ?? item.item.id, index.movies[0].id);
  assert.equal((await call("getLibraryIndexIfChanged", index.fingerprint)).unchanged, true);
  report("Native scanner, movie details and unchanged-catalog refresh");
  const movieId = index.movies[0].id;
  await call("setProfileListEntry", movieId, "watchlist", true, owner.id);
  assert.ok((await call("getProfileLists", "watchlist")).some((entry: {mediaId: string}) => entry.mediaId === movieId));
  await call("setProfileListEntry", movieId, "watchlist", false, owner.id);
  assert.equal((await call("getProfileLists", "watchlist")).length, 0);
  assert.ok(Array.isArray(await call("listMediaRenames")));
  assert.ok(Array.isArray(await call("libraryCleanupHistory")));
  assert.ok(Array.isArray(await call("listIptvSources")));
  assert.equal((await call("listStremioPlugins")).ok, true);
  assert.deepEqual(await call("getCustomArtwork", movieId), {});
  report("Watchlist writes and reads, organizer history, IPTV sources and installed add-ons");
  const probe = await call("media.probe", clip);
  assert.equal(probe.data.videoCodec, "h264");
  const stream = await call("getStreamUrl", clip);
  const range = await fetch(stream.url, { headers: { Range: "bytes=0-23" } });
  assert.equal(range.status, 206);
  assert.equal((await range.arrayBuffer()).byteLength, 24);
  report("Packaged FFprobe recognizes H.264 and seeking requests return the correct byte range");
  const collection = await call("photos.add", photos);
  await call("photos.scan", collection.id);
  const photo = await until(
    () => call("photos.browse", { rootId: collection.id, folder: null }),
    (page) => page.entries.length > 0,
  );
  const imageUrl = await call("photos.read", photo.entries[0].id);
  assert.notEqual(new URL(imageUrl).origin, url.origin);
  const image = await evaluate(
    "fetch(" +
      JSON.stringify(imageUrl) +
      ").then(async r=>({status:r.status,bytes:(await r.arrayBuffer()).byteLength,type:r.headers.get('content-type')}))",
  );
  assert.equal(image.status, 200);
  assert.ok(image.bytes > 100);
  assert.match(image.type, /^image\//);
  report("Photo scanning and authenticated image decoding in WebKit");
  const comics = join(root, "Comics");
  await mkdir(comics);
  const archive = Bun.spawnSync(["/usr/bin/zip", "-q", join(comics, "Fixture.cbz"), "sample.png"], { cwd: photos });
  assert.equal(archive.exitCode, 0, archive.stderr.toString());
  const comicRoot = await call("mediaLibraries.add", "comics", comics);
  await call("mediaLibraries.scan", "comics", comicRoot.id);
  const comicPage = await until(() => call("mediaLibraries.browse", "comics", { rootId: comicRoot.id }), page => page.total === 1);
  const comicId = comicPage.items[0].id;
  const publication = await call("mediaLibraries.publication", "comics", comicId);
  assert.equal(publication.entries[0].name, "sample.png");
  const pageSize = await evaluate("fetch(" + JSON.stringify(publication.entries[0].url) + ").then(async r=>r.ok ? (await r.arrayBuffer()).byteLength : 0)");
  assert.equal(pageSize, (await readFile(join(photos, "sample.png"))).byteLength);
  await call("mediaLibraries.progress", "comics", comicId, 1, true);
  assert.equal((await call("mediaLibraries.browse", "comics", {rootId: comicRoot.id})).items[0].completed, true);
  await call("mediaLibraries.remove", "comics", comicRoot.id);
  assert.equal((await call("mediaLibraries.roots", "comics")).length, 0);
  report("Comic archive scan, page streaming, reading progress and library removal");
  for (const engine of ["libvlc", "mpv"]) {
    assert.equal((await call(engine + ".availability")).available, true);
    await evaluate("window.loomTestState=null");
    await evaluate(
      "window.desktopApi." +
        engine +
        ".onState(s=>window.loomTestState={...window.loomTestState,...s,tracks:s.tracks??window.loomTestState?.tracks}) && true",
    );
    const started = await call(engine + ".start", clip, {
      muted: true,
      subtitleFiles: [{ path: subtitle, source: "sidecar" }],
    });
    assert.equal(started.ok, true, started.error);
    try {
      const state = () => evaluate("window.loomTestState");
      await until(state, (s) => s?.status === "ready" && s.duration > 20);
      await call(engine + ".command", started.sessionId, { type: "seek", position: 8 });
      await until(state, (s) => s?.position >= 7);
      await call(engine + ".command", started.sessionId, { type: "set-paused", paused: true });
      await until(state, (s) => s?.paused === true);
      const tracks = await until(state, (s) =>
        s?.tracks?.some((track: {type: string; id: number; selected?: boolean}) => track.type === "subtitle" && track.id >= 0),
      );
      const sub = tracks.tracks.find((track: {type: string; id: number; selected?: boolean}) => track.type === "subtitle" && track.id >= 0);
      await call(engine + ".command", started.sessionId, {
        type: "set-subtitle-track",
        trackId: sub.id,
      });
      await until(state, (s) =>
        s?.tracks?.some(
          (track: {type: string; id: number; selected?: boolean}) => track.type === "subtitle" && track.id === sub.id && track.selected,
        ),
      );
    } finally {
      await call(engine + ".stop", started.sessionId);
    }
    report(
      engine +
        " opens, seeks, pauses, selects a sidecar subtitle and stops in the hidden native window",
    );
  }
  await call("saveProgress", clip, 7, 24, owner.id);
  await stop();
  await launch();
  await call("selectProfile", owner.id);
  assert.equal((await call("getSettings")).metadataOfflineMode, true);
  assert.equal((await call("getLibraryIndex")).movies[0].id, index.movies[0].id);
  assert.equal((await call("getProgress", clip)).position, 7);
  report("Cold restart preserves the movie, settings and watch position");
  await evaluate(
    "location.hash=" + JSON.stringify("/movie/" + encodeURIComponent(index.movies[0].id)),
  );
  await until(
    () => evaluate("document.body.innerText"),
    (text) => text.includes("Loom Fixture"),
    20000,
  );
  await evaluate("location.hash='/settings'");
  await until(
    () => evaluate("document.body.innerText"),
    (text) =>
      text.includes("LIBRARY HEALTH") &&
      text.includes("Add folder") &&
      text.includes("Devices and network"),
    20000,
  );
  report("WebKit renders the scanned movie detail and settings screens");
  console.log(verified + " packaged workflow groups passed.");
} finally {
  await stop();
  Bun.WebView.closeAll();
  await rm(root, { recursive: true, force: true });
}
