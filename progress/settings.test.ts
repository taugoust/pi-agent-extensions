import assert from "node:assert/strict";
import {
  access,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test as bunTest } from "bun:test";
function test(
  name: string,
  body: (ctx: { onTestFinished(fn: () => Promise<void>): void }) => unknown,
) {
  bunTest(name, async () => {
    const cleanup: (() => Promise<void>)[] = [];
    try {
      await body({ onTestFinished: (fn) => cleanup.push(fn) });
    } finally {
      for (const fn of cleanup.reverse()) await fn();
    }
  });
}
import {
  DEFAULT_PROGRESS_SETTINGS,
  loadProgressSettings,
  MAX_PROGRESS_SETTINGS_BYTES,
  normalizeProgressSettings,
  saveProgressSettings,
} from "./settings.js";

async function temporaryDirectory(t: { onTestFinished(callback: () => Promise<void>): void }) {
  const directory = await mkdtemp(join(tmpdir(), "pi-progress-settings-"));
  t.onTestFinished(() => rm(directory, { recursive: true, force: true }));
  return directory;
}

test("normalizes partial flat Progress settings and rejects invalid values", () => {
  assert.deepEqual(normalizeProgressSettings({}), DEFAULT_PROGRESS_SETTINGS);
  assert.deepEqual(normalizeProgressSettings({ future: true }), DEFAULT_PROGRESS_SETTINGS);
  const settings = {
    enabled: false,
    displayMode: "collapsed",
    showCompleted: false,
    maxVisibleItems: 7,
    showProgress: false,
  };
  assert.deepEqual(normalizeProgressSettings(settings), settings);
  for (const displayMode of ["adaptive", "expanded", "collapsed"]) {
    assert.equal(normalizeProgressSettings({ displayMode })?.displayMode, displayMode);
  }
  for (const maxVisibleItems of [null, 1, 50]) {
    assert.equal(normalizeProgressSettings({ maxVisibleItems })?.maxVisibleItems, maxVisibleItems);
  }

  for (const value of [
    null,
    [],
    { enabled: "yes" },
    { displayMode: "compact" },
    { showCompleted: 1 },
    { showProgress: null },
    { maxVisibleItems: 0 },
    { maxVisibleItems: 51 },
    { maxVisibleItems: 1.5 },
  ]) {
    assert.equal(normalizeProgressSettings(value), undefined);
  }
});

test("retains nested canonical settings with field-level top-level precedence", () => {
  const nested = { enabled: false, displayMode: "expanded", maxVisibleItems: 7, future: true };
  assert.deepEqual(normalizeProgressSettings({ widget: nested }), {
    ...DEFAULT_PROGRESS_SETTINGS,
    enabled: false,
    displayMode: "expanded",
    maxVisibleItems: 7,
  });
  assert.deepEqual(
    normalizeProgressSettings({ widget: nested, enabled: true, maxVisibleItems: null }),
    {
      ...DEFAULT_PROGRESS_SETTINGS,
      displayMode: "expanded",
    },
  );
  assert.equal(
    normalizeProgressSettings({ widget: { enabled: "invalid" }, enabled: true })?.enabled,
    true,
  );
  for (const widget of [null, true, [], { enabled: "yes" }, { displayMode: "compact" }]) {
    assert.equal(normalizeProgressSettings({ widget }), undefined);
  }
  assert.equal(
    normalizeProgressSettings({ widget: { enabled: false }, enabled: "invalid" }),
    undefined,
  );
});

test("loads flat canonical settings without changing either settings file", async (t) => {
  const directory = await temporaryDirectory(t);
  const canonical = join(directory, "pi-progress.json");
  const legacy = join(directory, "pi-todo.json");
  const canonicalSource = '{"showProgress":false,"future":true}\n';
  const legacySource = '{"widget":{"enabled":false}}\n';
  await writeFile(canonical, canonicalSource, "utf8");
  await writeFile(legacy, legacySource, "utf8");

  assert.deepEqual(await loadProgressSettings(canonical), {
    kind: "loaded",
    path: canonical,
    settings: { ...DEFAULT_PROGRESS_SETTINGS, showProgress: false },
  });
  assert.equal(await readFile(canonical, "utf8"), canonicalSource);
  assert.equal(await readFile(legacy, "utf8"), legacySource);
});

test("loads nested canonical settings read-only", async (t) => {
  const directory = await temporaryDirectory(t);
  const canonical = join(directory, "pi-progress.json");
  const source = '{"widget":{"displayMode":"expanded","maxVisibleItems":null},"future":true}\n';
  await writeFile(canonical, source, "utf8");
  assert.deepEqual(await loadProgressSettings(canonical), {
    kind: "loaded",
    path: canonical,
    settings: { ...DEFAULT_PROGRESS_SETTINGS, displayMode: "expanded" },
  });
  assert.equal(await readFile(canonical, "utf8"), source);
});

test(
  "ignores valid and invalid pi-todo.json files when canonical settings are " + "absent",
  async (t) => {
    const directory = await temporaryDirectory(t);
    const canonical = join(directory, "pi-progress.json");
    const legacy = join(directory, "pi-todo.json");
    for (const source of ['{"widget":{"enabled":false}}', "{invalid"]) {
      await writeFile(legacy, source, "utf8");
      assert.deepEqual(await loadProgressSettings(canonical), {
        kind: "missing",
        path: canonical,
        settings: { ...DEFAULT_PROGRESS_SETTINGS },
      });
      assert.equal(await readFile(legacy, "utf8"), source);
      await assert.rejects(access(canonical));
      assert.deepEqual(await readdir(directory), ["pi-todo.json"]);
    }
  },
);

test("an invalid canonical file reports its error without reading pi-todo.json", async (t) => {
  const directory = await temporaryDirectory(t);
  const canonical = join(directory, "pi-progress.json");
  const legacy = join(directory, "pi-todo.json");
  await writeFile(canonical, "{invalid", "utf8");
  await writeFile(legacy, '{"widget":{"enabled":false}}', "utf8");

  const result = await loadProgressSettings(canonical);
  assert.equal(result.kind, "invalid");
  assert.equal(result.path, canonical);
  assert.deepEqual(result.settings, DEFAULT_PROGRESS_SETTINGS);
  assert.match(result.kind === "invalid" ? result.issue : "", /invalid JSON/u);
  assert.equal(await readFile(canonical, "utf8"), "{invalid");
  assert.equal(await readFile(legacy, "utf8"), '{"widget":{"enabled":false}}');
});

test("missing settings are side-effect free", async (t) => {
  const directory = await temporaryDirectory(t);
  const parent = join(directory, "missing-parent");
  const canonical = join(parent, "pi-progress.json");
  assert.deepEqual(await loadProgressSettings(canonical), {
    kind: "missing",
    path: canonical,
    settings: { ...DEFAULT_PROGRESS_SETTINGS },
  });
  await assert.rejects(access(parent));
  assert.deepEqual(await readdir(directory), []);
});

test("loads canonical UTF-8 BOM settings without rewriting bytes", async (t) => {
  const directory = await temporaryDirectory(t);
  const canonical = join(directory, "pi-progress.json");
  const document = Buffer.concat([
    Buffer.from([0xef, 0xbb, 0xbf]),
    Buffer.from('{"showProgress":false}', "utf8"),
  ]);
  await writeFile(canonical, document);
  assert.deepEqual(await loadProgressSettings(canonical), {
    kind: "loaded",
    path: canonical,
    settings: { ...DEFAULT_PROGRESS_SETTINGS, showProgress: false },
  });
  assert.deepEqual(await readFile(canonical), document);
});

test(
  "rejects malformed, invalid, oversized, non-regular, symlink, and non-UTF-8 canonical " + "files",
  async (t) => {
    const directory = await temporaryDirectory(t);
    const canonical = join(directory, "pi-progress.json");

    const cases: Array<{ source: string | Buffer; pattern: RegExp }> = [
      { source: "{invalid", pattern: /invalid JSON/u },
      { source: '{"maxVisibleItems":0}', pattern: /shape or values/u },
      { source: "x".repeat(MAX_PROGRESS_SETTINGS_BYTES + 1), pattern: /exceeds/u },
      { source: Buffer.from([0xc3, 0x28]), pattern: /UTF-8/u },
    ];
    for (const fixture of cases) {
      await writeFile(canonical, fixture.source);
      const before = await readFile(canonical);
      const result = await loadProgressSettings(canonical);
      assert.equal(result.kind, "invalid");
      assert.match(result.kind === "invalid" ? result.issue : "", fixture.pattern);
      assert.deepEqual(await readFile(canonical), before);
    }

    const directoryPath = join(directory, "settings-directory");
    await mkdir(directoryPath);
    let result = await loadProgressSettings(directoryPath);
    assert.equal(result.kind, "invalid");
    assert.match(result.kind === "invalid" ? result.issue : "", /regular file/u);

    const target = join(directory, "target.json");
    const link = join(directory, "link.json");
    await writeFile(target, "{}", "utf8");
    await symlink(target, link);
    result = await loadProgressSettings(link);
    assert.equal(result.kind, "invalid");
    assert.match(result.kind === "invalid" ? result.issue : "", /symbolic links/u);
  },
);

test("ignores symlinked pi-todo.json without creating canonical settings", async (t) => {
  const directory = await temporaryDirectory(t);
  const canonical = join(directory, "pi-progress.json");
  const target = join(directory, "target.json");
  const legacy = join(directory, "pi-todo.json");
  await writeFile(target, '{"widget":{"enabled":false}}', "utf8");
  await symlink(target, legacy);

  assert.deepEqual(await loadProgressSettings(canonical), {
    kind: "missing",
    path: canonical,
    settings: { ...DEFAULT_PROGRESS_SETTINGS },
  });
  await assert.rejects(access(canonical));
});

async function isolatedDefaults(t: { onTestFinished(callback: () => Promise<void>): void }) {
  const directory = await temporaryDirectory(t);
  const previous = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = directory;
  t.onTestFinished(async () => {
    if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previous;
  });
  await mkdir(join(directory, "defaults"));
  return {
    directory,
    defaults: join(directory, "defaults", "progress.json"),
    canonical: join(directory, "pi-progress.json"),
  };
}

test("normalization is pure and independent of even malformed declarative defaults", async (t) => {
  const paths = await isolatedDefaults(t);
  const input = Object.freeze({
    widget: Object.freeze({ enabled: false, maxVisibleItems: 3 }),
    showCompleted: false,
  });
  const expected = {
    ...DEFAULT_PROGRESS_SETTINGS,
    enabled: false,
    maxVisibleItems: 3,
    showCompleted: false,
  };
  await writeFile(paths.defaults, "{malformed");
  assert.deepEqual(normalizeProgressSettings(input), expected);
  await writeFile(paths.defaults, '{"displayMode":"expanded","showProgress":false}');
  assert.deepEqual(normalizeProgressSettings(input), expected);
  assert.deepEqual(input, { widget: { enabled: false, maxVisibleItems: 3 }, showCompleted: false });
  await assert.rejects(access(paths.canonical));
});

test(
  "effective loading applies builtins then declarative defaults then explicit nested and flat " +
    "preferences",
  async (t) => {
    const paths = await isolatedDefaults(t);
    const declarative =
      '{"enabled":false,"displayMode":"expanded","showCompleted":false,"maxVisibleItems":8}';
    await writeFile(paths.defaults, declarative);
    assert.deepEqual(await loadProgressSettings(), {
      kind: "missing",
      path: paths.canonical,
      settings: {
        enabled: false,
        displayMode: "expanded",
        showCompleted: false,
        maxVisibleItems: 8,
        showProgress: true,
      },
    });
    await assert.rejects(access(paths.canonical));
    const preferences =
      '{"widget":{"enabled":true,"displayMode":"collapsed","maxVisibleItems":2},' +
      '"maxVisibleItems":5}';
    await writeFile(paths.canonical, preferences);
    const result = await loadProgressSettings();
    assert.equal(result.kind, "loaded");
    assert.deepEqual(result.settings, {
      enabled: true,
      displayMode: "collapsed",
      showCompleted: false,
      maxVisibleItems: 5,
      showProgress: true,
    });
    assert.equal(await readFile(paths.defaults, "utf8"), declarative);
    assert.equal(await readFile(paths.canonical, "utf8"), preferences);
  },
);

test(
  "saving writes only explicit preferences, never resolved declarative or builtin " + "fields",
  async (t) => {
    const paths = await isolatedDefaults(t);
    const declarative = '{"enabled":false,"displayMode":"expanded","maxVisibleItems":8}';
    await writeFile(paths.defaults, declarative);
    const effective = await saveProgressSettings({ showCompleted: false });
    assert.deepEqual(effective, {
      enabled: false,
      displayMode: "expanded",
      maxVisibleItems: 8,
      showCompleted: false,
      showProgress: true,
    });
    assert.deepEqual(JSON.parse(await readFile(paths.canonical, "utf8")), { showCompleted: false });
    assert.equal(await readFile(paths.defaults, "utf8"), declarative);
    assert.deepEqual((await readdir(paths.directory)).sort(), ["defaults", "pi-progress.json"]);
    // Existing explicit/unknown fields survive; inherited fields still do not leak.
    await writeFile(paths.canonical, '{"widget":{"enabled":true},"future":{"preserve":1}}');
    await saveProgressSettings({ showCompleted: false });
    assert.deepEqual(JSON.parse(await readFile(paths.canonical, "utf8")), {
      widget: { enabled: true },
      future: { preserve: 1 },
      showCompleted: false,
    });
  },
);

test(
  "changed declarative defaults continue affecting only unoverridden fields after a " + "save",
  async (t) => {
    const paths = await isolatedDefaults(t);
    await writeFile(
      paths.defaults,
      '{"displayMode":"expanded","enabled":false,"maxVisibleItems":8}',
    );
    await saveProgressSettings({ displayMode: "collapsed" });
    const preferences = await readFile(paths.canonical, "utf8");
    await writeFile(
      paths.defaults,
      '{"displayMode":"adaptive","enabled":true,"maxVisibleItems":2,"showProgress":false}',
    );
    assert.deepEqual((await loadProgressSettings()).settings, {
      enabled: true,
      displayMode: "collapsed",
      maxVisibleItems: 2,
      showCompleted: true,
      showProgress: false,
    });
    assert.equal(await readFile(paths.canonical, "utf8"), preferences);
  },
);

test(
  "malformed declarative JSON or values fail closed without changing preferences or " + "defaults",
  async (t) => {
    const paths = await isolatedDefaults(t);
    const preferences = '{"showCompleted":false}';
    for (const declarative of ["{", "[]", '{"displayMode":"invalid"}', '{"enabled":"yes"}']) {
      await writeFile(paths.defaults, declarative);
      await writeFile(paths.canonical, preferences);
      await assert.rejects(loadProgressSettings());
      await assert.rejects(saveProgressSettings({ showProgress: false }));
      assert.equal(await readFile(paths.canonical, "utf8"), preferences);
      assert.equal(await readFile(paths.defaults, "utf8"), declarative);
      assert.deepEqual((await readdir(paths.directory)).sort(), ["defaults", "pi-progress.json"]);
    }
    await rm(paths.canonical);
    await writeFile(paths.defaults, "{");
    await assert.rejects(loadProgressSettings());
    await assert.rejects(saveProgressSettings({ enabled: false }));
    await assert.rejects(access(paths.canonical));
  },
);

test(
  "malformed preferences report invalid and refuse saves without materializing effective " +
    "defaults",
  async (t) => {
    const paths = await isolatedDefaults(t);
    const declarative = '{"enabled":false,"maxVisibleItems":4}';
    await writeFile(paths.defaults, declarative);
    for (const preferences of ["{", "null", '{"showCompleted":"yes"}']) {
      await writeFile(paths.canonical, preferences);
      const result = await loadProgressSettings();
      assert.equal(result.kind, "invalid");
      assert.deepEqual(result.settings, {
        ...DEFAULT_PROGRESS_SETTINGS,
        enabled: false,
        maxVisibleItems: 4,
      });
      await assert.rejects(
        saveProgressSettings({ showCompleted: true }),
        /Cannot save invalid settings/,
      );
      assert.equal(await readFile(paths.canonical, "utf8"), preferences);
      assert.equal(await readFile(paths.defaults, "utf8"), declarative);
      assert.deepEqual((await readdir(paths.directory)).sort(), ["defaults", "pi-progress.json"]);
    }
  },
);

test("honors cancellation before canonical reads", async (t) => {
  const directory = await temporaryDirectory(t);
  const canonical = join(directory, "pi-progress.json");
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(loadProgressSettings(canonical, controller.signal), /abort/iu);
  assert.deepEqual(await readdir(directory), []);
});
