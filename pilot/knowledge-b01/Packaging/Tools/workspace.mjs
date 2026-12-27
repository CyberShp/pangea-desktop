// build/desktop/src/main/pangea-product.ts
import { execFile } from "node:child_process";
import { randomUUID as randomUUID2 } from "node:crypto";
import { constants, copyFile, lstat as lstat2, mkdir, readFile as readFile2, readdir as readdir2, rename as rename2, rm, writeFile } from "node:fs/promises";
import { delimiter, dirname as dirname2, join as join3, resolve as resolve2, sep } from "node:path";
import { promisify } from "node:util";

// build/desktop/src/main/state/portable-layout.ts
import { basename, dirname, join, resolve } from "node:path";
var VERSION_ID = /^v[0-9a-f]{12}$/;
function portableInstallRoot(programRoot) {
  const versions = dirname(programRoot);
  return basename(versions).toLowerCase() === "versions" && VERSION_ID.test(basename(programRoot).toLowerCase()) ? dirname(versions) : programRoot;
}

// build/desktop/src/main/state/retired-skill.ts
import { createHash, randomUUID } from "node:crypto";
import { lstat, readdir, readFile, rename, rmdir, unlink } from "node:fs/promises";
import { join as join2 } from "node:path";
var original = /* @__PURE__ */ new Set([
  "1f8534f081e0811ce6e9b573a90d1cfe053da994dbe1a614a568de7515d42960",
  "a385b2bb01a7316dedb55f9c47ce593f4bf2c6f3569e105e75ff69b3d758d39f"
]);
var examples = "English Test Records and Test Cases";
var directories = ["", examples, `${examples}/references`];
var files = [`${examples}/references/calibration-examples.md`, "LICENSE", "SKILL.md", "UPSTREAM.md"];
async function isOriginal(root) {
  const hash = createHash("sha256");
  for (const dir of directories) {
    const path = join2(root, dir);
    if (!(await lstat(path)).isDirectory()) return false;
    for (const entry of await readdir(path, { withFileTypes: true })) {
      const name = dir ? `${dir}/${entry.name}` : entry.name;
      if (entry.isDirectory() ? !directories.includes(name) : !entry.isFile() || !files.includes(name)) return false;
    }
  }
  for (const file of files) {
    const path = join2(root, file);
    const info = await lstat(path);
    if (!info.isFile() || info.size > 24 * 1024) return false;
    hash.update(file).update("\0").update(await readFile(path)).update("\0");
  }
  return original.has(hash.digest("hex"));
}
async function retireBundledCodeSkill(launchRoot) {
  const agents = join2(launchRoot, ".agents");
  const skills = join2(agents, "skills");
  const source = join2(skills, "private-house-code");
  try {
    if (!(await lstat(agents)).isDirectory() || !(await lstat(skills)).isDirectory()) return;
    if (!await isOriginal(source)) return;
    const retired = join2(agents, `.retired-${randomUUID()}`);
    await rename(source, retired);
    if (!await isOriginal(retired).catch(() => false)) {
      await rename(retired, source);
      return;
    }
    for (const file of files) await unlink(join2(retired, file));
    for (const dir of [...directories].reverse()) await rmdir(join2(retired, dir));
  } catch (error) {
    if (error.code !== "ENOENT") {
      console.warn("[desktop] \u65E7\u7248\u7F16\u7801\u6280\u80FD\u6E05\u7406\u672A\u5B8C\u6210", error);
    }
  }
}

// build/desktop/src/main/pangea-product.ts
var execFileAsync = promisify(execFile);
var DATA_DIRECTORIES = ["repositories", "inbox", "coverage", "assets", "runs", ".pangea"];
var MEANINGFUL_DATA_DIRECTORIES = ["repositories", "inbox", "coverage", "assets", "runs", "methodologies", ".pangea"];
var OPENCODE_RUNTIME_DIRECTORIES = ["agents", "commands", "plugins", "skills"];
var OPENCODE_DEPENDENCY_SEEDS = ["package.json", "package-lock.json"];
var PANGEA_DESKTOP_MARKER = "desktop-initialized.json";
function pangeaProductPaths(resourcesPath) {
  return {
    runtimeRoot: join3(resourcesPath, "pangea-runtime"),
    pythonExecutable: join3(resourcesPath, "pangea-python", "python.exe"),
    manifestPath: join3(resourcesPath, "pangea-manifest.json")
  };
}
async function assertPortableTaskIndex(dshHome) {
  const path = join3(dshHome, "dsh-pangea-companion", "tasks-v1.json");
  try {
    const index = JSON.parse(await readFile2(path, "utf8"));
    if (index?.version !== 1 || !index.tasks || typeof index.tasks !== "object" || Array.isArray(index.tasks)) {
      throw new Error("\u4EFB\u52A1\u7D22\u5F15\u683C\u5F0F\u9519\u8BEF\u3002");
    }
  } catch (error) {
    if (error.code !== "ENOENT") throw new Error(`\u65E0\u6CD5\u8BFB\u53D6\u539F\u4EFB\u52A1\u7D22\u5F15\uFF1A${path}`, { cause: error });
  }
}
async function hasRegularFile(path) {
  try {
    if (!(await lstat2(path)).isFile()) throw new Error(`\u5DE5\u4F5C\u533A\u6587\u4EF6\u7C7B\u578B\u4E0D\u5339\u914D\uFF1A${path}`);
    return true;
  } catch (error) {
    if (error.code === "ENOENT") return false;
    throw error;
  }
}
async function existingFile(path) {
  return await hasRegularFile(path) ? readFile2(path) : void 0;
}
async function syncRuntimeContracts(runtimeRoot, launchRoot, trial) {
  const sourceFile = (path) => join3(runtimeRoot, path);
  const targetFile = (path) => join3(launchRoot, path);
  const ensureFolder = async (path) => {
    const target = targetFile(path);
    await mkdir(target, { recursive: true });
    if (!(await lstat2(target)).isDirectory()) throw new Error(`\u5DE5\u4F5C\u533A\u5305\u542B\u672A\u77E5\u76EE\u5F55\u94FE\u63A5\uFF1A${target}`);
  };
  const syncFile = async (path) => {
    const target = targetFile(path);
    const next = await readFile2(sourceFile(path));
    const existing = await existingFile(target);
    if (existing?.equals(next)) return;
    if (existing) {
      const prior = trial && await existingFile(join3(trial.previousRoot, "resources", "pangea-runtime", path));
      if (!trial || prior?.equals(next)) {
        console.warn(`[desktop] \u4FDD\u7559\u672C\u5730\u4FEE\u6539\u7684\u5DE5\u4F5C\u533A\u6587\u4EF6\uFF1A${target}`);
        return;
      }
      if (!prior?.equals(existing)) {
        throw new Error(`\u5DE5\u4F5C\u533A\u6587\u4EF6\u7684\u672C\u5730\u4FEE\u6539\u4E0E\u65B0\u7248\u6A21\u677F\u51B2\u7A81\uFF0C\u5DF2\u4FDD\u7559\u539F\u6587\u4EF6\uFF1A${target}\u3002\u8BF7\u5C06\u8BE5\u6587\u4EF6\u79FB\u81F3\u5DE5\u4F5C\u533A\u5916\u5907\u4EFD\u540E\u91CD\u8BD5\u3002`);
      }
    }
    const temporary = join3(dirname2(target), `.${randomUUID2()}.tmp`);
    try {
      await writeFile(temporary, next, { flag: "wx" });
      const latest = await existingFile(target);
      if (latest ? !existing?.equals(latest) : existing !== void 0) throw new Error(`\u5DE5\u4F5C\u533A\u6587\u4EF6\u5728\u5347\u7EA7\u671F\u95F4\u53D1\u751F\u53D8\u5316\uFF1A${target}`);
      await rename2(temporary, target);
    } finally {
      await rm(temporary, { force: true });
    }
  };
  const syncDirectory = async (path) => {
    await ensureFolder(path);
    for (const entry of await readdir2(sourceFile(path), { withFileTypes: true })) {
      const child = join3(path, entry.name);
      if (entry.isDirectory()) await syncDirectory(child);
      else if (entry.isFile()) await syncFile(child);
      else throw new Error(`\u5DE5\u4F5C\u533A\u6A21\u677F\u5305\u542B\u65E0\u6548\u6587\u4EF6\uFF1A${child}`);
    }
  };
  await ensureFolder(".agents");
  await syncDirectory(join3(".agents", "pangea"));
  await ensureFolder("docs");
  await syncFile(join3("docs", "source-first-cli-worker.md"));
  await ensureFolder(".opencode");
  for (const name of OPENCODE_RUNTIME_DIRECTORIES) await syncDirectory(join3(".opencode", name));
  for (const name of OPENCODE_DEPENDENCY_SEEDS) {
    const path = join3(".opencode", name);
    const target = targetFile(path);
    if (await hasRegularFile(target) || trial) continue;
    try {
      await copyFile(sourceFile(path), target, constants.COPYFILE_EXCL);
    } catch (error) {
      if (error.code !== "EEXIST" || !await hasRegularFile(target)) throw error;
    }
  }
}
async function ensurePangeaWorkspace(launchRoot, runtimeRoot, options = {}) {
  const agentsSource = join3(runtimeRoot, ".agents");
  const openCodeSource = join3(runtimeRoot, ".opencode");
  await readFile2(join3(agentsSource, "pangea", "dsh.md"), "utf8");
  await readFile2(join3(openCodeSource, "plugins", "pangea.ts"), "utf8");
  const dataRoot = join3(launchRoot, "pangea-data");
  const versionRoot = dirname2(dirname2(runtimeRoot));
  if (options.trial || portableInstallRoot(versionRoot) !== versionRoot) {
    if (!(await lstat2(dataRoot)).isDirectory()) throw new Error(`\u539F\u5DE5\u4F5C\u533A\u6570\u636E\u76EE\u5F55\u65E0\u6548\uFF1A${dataRoot}`);
    await readdir2(dataRoot);
  }
  await syncRuntimeContracts(runtimeRoot, launchRoot, options.trial);
  if (options.trial) return dataRoot;
  await retireBundledCodeSkill(launchRoot);
  const hadExistingData = await hasMeaningfulPangeaData(dataRoot);
  if (options.pythonExecutable) {
    await (options.runInitData ?? runPackagedInitData)({
      pythonExecutable: options.pythonExecutable,
      launchRoot,
      runtimeRoot
    });
  }
  await Promise.all(DATA_DIRECTORIES.map((name) => mkdir(join3(dataRoot, name), { recursive: true })));
  await adoptOrRefreshInitializedWorkspace(dataRoot, hadExistingData, options.desktopVersion);
  return dataRoot;
}
async function runPackagedInitData(input) {
  await execFileAsync(
    input.pythonExecutable,
    ["-B", "-m", "pangea_agent.cli.main", "init-data"],
    {
      cwd: input.launchRoot,
      windowsHide: true,
      env: {
        ...process.env,
        PANGEA_RUNTIME_ROOT: input.runtimeRoot,
        PANGEA_WORKSPACE_ROOT: input.launchRoot,
        PANGEA_DATA_ROOT: join3(input.launchRoot, "pangea-data"),
        ...productEnvironmentPaths(input.runtimeRoot, process.env)
      }
    }
  );
}
async function directoryHasEntries(path) {
  try {
    return (await readdir2(path)).length > 0;
  } catch (error) {
    if (error.code === "ENOENT") return false;
    throw error;
  }
}
async function hasMeaningfulPangeaData(dataRoot) {
  for (const name of MEANINGFUL_DATA_DIRECTORIES) {
    if (await directoryHasEntries(join3(dataRoot, name))) return true;
  }
  return false;
}
async function readDesktopMarker(path) {
  try {
    const value = JSON.parse(await readFile2(path, "utf8"));
    return value && typeof value === "object" && !Array.isArray(value) ? value : void 0;
  } catch (error) {
    if (error.code === "ENOENT") return void 0;
    return void 0;
  }
}
async function writeDesktopMarker(dataRoot, value) {
  const markerDirectory = join3(dataRoot, ".pangea");
  await mkdir(markerDirectory, { recursive: true });
  const markerPath = join3(markerDirectory, PANGEA_DESKTOP_MARKER);
  const temporaryPath = join3(markerDirectory, `.${PANGEA_DESKTOP_MARKER}.${randomUUID2()}.tmp`);
  await writeFile(temporaryPath, `${JSON.stringify(value, null, 2)}
`, "utf8");
  try {
    await rename2(temporaryPath, markerPath);
  } catch (error) {
    await rm(temporaryPath, { force: true }).catch(() => {
    });
    throw error;
  }
}
async function adoptOrRefreshInitializedWorkspace(dataRoot, hadExistingData, desktopVersion) {
  const markerPath = join3(dataRoot, ".pangea", PANGEA_DESKTOP_MARKER);
  const current = await readDesktopMarker(markerPath);
  if (!current && !hadExistingData) return;
  const now = (/* @__PURE__ */ new Date()).toISOString();
  await writeDesktopMarker(dataRoot, {
    schema_version: 1,
    ...current,
    initialized_at: typeof current?.initialized_at === "string" ? current.initialized_at : now,
    adopted_existing_data: current ? current.adopted_existing_data === true : true,
    desktop_version: desktopVersion ?? current?.desktop_version ?? null,
    last_started_at: now
  });
}
function productEnvironmentPaths(runtimeRoot, inherited) {
  const install = portableInstallRoot(dirname2(dirname2(runtimeRoot)));
  const nodePath = "app/node_modules/node/bin/node.exe";
  const matches = (path, relative) => {
    const full = resolve2(path);
    const suffix = join3("resources", relative);
    const root = suffix.split(sep).reduce((parent) => dirname2(parent), full);
    const key = (value) => process.platform === "win32" ? value.toLowerCase() : value;
    return key(full) === key(join3(root, suffix)) && key(portableInstallRoot(root)) === key(resolve2(install));
  };
  const pythonPaths = (inherited.PYTHONPATH || void 0)?.split(delimiter).filter((path) => !path || !matches(path, join3("pangea-runtime", "src"))) ?? [];
  return {
    PYTHONDONTWRITEBYTECODE: "1",
    PANGEA_LOCAL_SKILLS_ROOT: inherited.PANGEA_LOCAL_SKILLS_ROOT || join3(install, "local-skills"),
    PANGEA_NODE: inherited.PANGEA_NODE && !matches(inherited.PANGEA_NODE, nodePath) ? inherited.PANGEA_NODE : join3(dirname2(runtimeRoot), nodePath),
    PYTHONPATH: [join3(runtimeRoot, "src"), ...pythonPaths].join(delimiter)
  };
}
function pangeaEnvironment(paths, launchRoot, dataRoot, inherited = process.env, desktopVersion) {
  return {
    PANGEA_RUNTIME_ROOT: paths.runtimeRoot,
    ...productEnvironmentPaths(paths.runtimeRoot, inherited),
    PANGEA_PYTHON: paths.pythonExecutable,
    PANGEA_WORKSPACE_ROOT: launchRoot,
    PANGEA_DATA_ROOT: dataRoot,
    PANGEA_DESKTOP_VERSION: desktopVersion ?? inherited.PANGEA_DESKTOP_VERSION
  };
}
export {
  PANGEA_DESKTOP_MARKER,
  adoptOrRefreshInitializedWorkspace,
  assertPortableTaskIndex,
  ensurePangeaWorkspace,
  hasMeaningfulPangeaData,
  pangeaEnvironment,
  pangeaProductPaths
};
